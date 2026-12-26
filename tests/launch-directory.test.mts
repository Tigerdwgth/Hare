import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { launchDirectory } from '../lib/launch-directory.mts';
import { DaemonError } from '../lib/daemon-errors.mts';

const require = createRequire(import.meta.url);
const tmp = fs.realpathSync(fs.mkdtempSync('/tmp/hare-cwd-'));
process.env.HOME = path.join(tmp, 'home');
process.env.HARE_HOME = path.join(tmp, 'hare');
process.env.SHELL = '/bin/sh';
fs.mkdirSync(process.env.HOME);
fs.mkdirSync(process.env.HARE_HOME);
const zmxReason = zmxSkipReason();
const zx = createIsolatedZmx('hzc-');
if (zx) zx.useInProcess();
const { PtyManager, buildLoginShellScript } = require('../lib/pty-manager.js');
const terminal = require('../lib/terminal/index.mts');
const denied = path.join(tmp, 'denied');
fs.mkdirSync(denied, { mode: 0o600 });
const file = path.join(tmp, 'file'); fs.writeFileSync(file, 'file');
const missing = path.join(tmp, 'missing');
const cases = [
  [missing, 'launch_directory_missing'],
  [file, 'launch_not_directory'],
  [denied, 'launch_directory_denied'],
];
after(() => {
  fs.chmodSync(denied, 0o700);
  if (zx) zx.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});
const until = async (fn: () => boolean) => {
  const end = Date.now() + 10000;
  while (!fn()) {
    assert.ok(Date.now() < end, 'waiting for real relay/daemon response');
    await new Promise(r => setTimeout(r, 20));
  }
};

test('zmx rejects invalid launch directories through real relay and leave no sessions', async t => {
  const { startRealRelay } = require('./helpers/real-relay.js');
  const { WsClient } = require('../lib/ws-client.js');
  const h = await startRealRelay({ dataDir: tmp, machineId: 'workbox', admin: ['alice', 'demo-pass'] });
  const browser = await h.openAdminBrowser();
  try {
    await t.test('zmx', { skip: zmxReason }, async t => {
      const pm = new PtyManager();
      const client = new WsClient({ url: h.wsUrl, machineToken: h.machineToken, machineId: 'workbox', ptyManager: pm });
      client.connect();
      try {
        await until(() => h.relay.machines.get('workbox')?.sessionsKnown === true);
        for (const [cwd, code] of cases) await t.test(code!, { skip: code === 'launch_directory_denied' && process.getuid!() === 0 ? 'root can enter mode-0600 directories' : false }, async () => {
          const sessionId = `new-zmx-${code}`;
          browser.send(JSON.stringify({ type: 'open_terminal', create: true, machineId: 'workbox', sessionId, cwd, command: ['/bin/sh'] }));
          await until(() => browser.msgs.some((m: { type: string; sessionId: string }) => m.type === 'pty_error' && m.sessionId === sessionId));
          const error = browser.msgs.find((m: { type: string; sessionId: string }) => m.type === 'pty_error' && m.sessionId === sessionId);
          assert.equal(error.action, 'pty_open');
          assert.equal(error.code, code);
          assert.deepEqual(error.params, { path: cwd });
          assert.equal(pm._sessions.size, 0);
          assert.equal((await terminal.listSessions()).length, 0, 'no partial session');
          const shell = await terminal.createShellSession( 'restore', { cwd });
          assert.equal(shell.ok, false, 'migration / restart creation also rejects the directory');
          assert.equal((await terminal.listSessions()).length, 0);
        });
        const made = await pm.create('retry', { cwd: tmp, command: ['/bin/sh'] });
        assert.equal(made.isNew, true);
        assert.deepEqual((await terminal.listSessions()).map((s: { tmuxName: string }) => s.tmuxName), ['cc-retry']);
        await pm.stopSession('retry');
      } finally {
        client.disconnect();
        pm.destroyAll();
        // Version probes may still be writing under the temporary HOME.
        await client._stats.agentsReady;
      }
      await until(() => !h.relay.machines.has('workbox'));
    });
  } finally { browser.terminate(); await h.close(); }
});

test('deleted directory exits the login script without running command or fallback shell', () => {
  const removed = path.join(tmp, 'removed'); fs.mkdirSync(removed);
  launchDirectory(removed); fs.rmdirSync(removed);
  const script = buildLoginShellScript(['/bin/echo', 'COMMAND_RAN'], { cwd: removed, defaultShell: '/bin/echo' });
  const result = spawnSync('/bin/bash', ['-c', script], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, '');
});

test('relative paths resolve against daemon cwd; tilde remains a literal path', () => {
  assert.equal(launchDirectory('.'), process.cwd());
  assert.throws(() => launchDirectory('~/missing'), (error: unknown) => error instanceof DaemonError && error.code === 'launch_directory_missing');
});

test('launch uses the physical parent of a symlink target', () => {
  const parent = path.join(tmp, 'project');
  const child = path.join(parent, 'child');
  fs.mkdirSync(child, { recursive: true });
  const link = path.join(tmp, 'link');
  fs.symlinkSync(child, link);
  assert.equal(launchDirectory(link + '/..'), fs.realpathSync(parent));
});

test('reattach uses a live client directory when the original launch directory is gone', async t => {
  zx!.start('existing', ['/bin/sh'], { cwd: tmp });
  const pm = new PtyManager();
  try {
    assert.equal((await pm.create('existing', { cwd: missing })).isNew, false);
    assert.equal((await pm.create('existing', { cwd: missing })).isNew, false);
  } finally {
    await pm.stopSession('existing');
  }
});
