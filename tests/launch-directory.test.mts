import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import isolated from './helpers/isolated-tmux.js';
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
const iso = isolated.createIsolatedTmux('hare-cwd-t-');
assert.ok(iso, 'real tmux is required');
iso.useInProcess();
const zmxReason = zmxSkipReason();
const zx = createIsolatedZmx('hzc-');
if (zx) zx.useInProcess();
const { PtyManager, buildLoginShellScript } = require('../lib/pty-manager.js');
const terminal = require('../lib/terminal/index.mts');
const settings = require('../lib/terminal/settings.mts');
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
  iso.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
});
const until = async (fn: () => boolean) => {
  const end = Date.now() + 10000;
  while (!fn()) {
    assert.ok(Date.now() < end, 'waiting for real relay/daemon response');
    await new Promise(r => setTimeout(r, 20));
  }
};

test('tmux and zmx reject invalid launch directories through real relay and leave no sessions', async t => {
  const { startRealRelay } = require('./helpers/real-relay.js');
  const { WsClient } = require('../lib/ws-client.js');
  const h = await startRealRelay({ dataDir: tmp, machineId: 'workbox', admin: ['alice', 'demo-pass'] });
  const browser = await h.openAdminBrowser();
  try {
    for (const backend of ['tmux', 'zmx']) await t.test(backend, { skip: backend === 'zmx' ? zmxReason : false }, async t => {
      fs.writeFileSync(path.join(process.env.HARE_HOME!, 'config.json'), JSON.stringify({ terminal: { backend } }));
      settings._resetForTest();
      const pm = new PtyManager();
      const client = new WsClient({ url: h.wsUrl, machineToken: h.machineToken, machineId: 'workbox', ptyManager: pm });
      client.connect();
      try {
        await until(() => h.relay.machines.get('workbox')?.sessionsKnown === true);
        for (const [cwd, code] of cases) await t.test(code!, { skip: code === 'launch_directory_denied' && process.getuid!() === 0 ? 'root can enter mode-0600 directories' : false }, async () => {
          const sessionId = `new-${backend}-${code}`;
          browser.send(JSON.stringify({ type: 'open_terminal', machineId: 'workbox', sessionId, cwd, command: ['/bin/sh'] }));
          await until(() => browser.msgs.some((m: { type: string; sessionId: string }) => m.type === 'pty_error' && m.sessionId === sessionId));
          const error = browser.msgs.find((m: { type: string; sessionId: string }) => m.type === 'pty_error' && m.sessionId === sessionId);
          assert.equal(error.action, 'pty_open');
          assert.equal(error.code, code);
          assert.deepEqual(error.params, { path: cwd });
          assert.equal(pm._sessions.size, 0);
          assert.equal(terminal.listSessions().length, 0, 'no partial tmux or zmx session');
          const shell = await terminal.createShellSessionIn(backend, 'restore', { cwd });
          assert.equal(shell.ok, false, 'migration / restart creation also rejects the directory');
          assert.equal(terminal.listSessions().length, 0);
        });
        const made = pm.create('retry', { cwd: tmp, command: ['/bin/sh'] });
        assert.equal(made.isNew, true);
        assert.equal(terminal.hasSession('cc-retry'), true);
        pm.destroyWithTmux('retry');
      } finally { client.disconnect(); pm.destroyAll(); }
      await until(() => !h.relay.machines.has('workbox'));
    });
  } finally { browser.terminate(); await h.close(); }
});

test('tmux worker readiness survives the worker exiting immediately after exec with a relative TMPDIR', async t => {
  const saved = process.env.TMPDIR;
  const previousCwd = process.cwd();
  fs.mkdirSync(path.join(tmp, 'receipts'));
  process.chdir(tmp);
  process.env.TMPDIR = 'receipts';
  t.after(() => {
    process.chdir(previousCwd);
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
  });
  const cwd = path.join(tmp, 'home');
  const workerName = 'cc-worker-short';
  const started = await terminal.createShellSessionIn('tmux', workerName, {
    cwd, argv: ['/bin/sh', '-c', 'pwd > short-worker-cwd'],
  });
  assert.deepEqual(started, { backend: 'tmux', ok: true });
  await until(() => !terminal.tmux.hasSession(workerName));
  assert.equal(fs.readFileSync(path.join(cwd, 'short-worker-cwd'), 'utf8').trimEnd(), fs.realpathSync(cwd));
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

test('reattach uses a live client directory when the original launch directory is gone', t => {
  const zmxDir = process.env.HARE_ZMX_DIR;
  process.env.HARE_ZMX_DIR = path.join(tmp, 'unused-zmx');
  t.after(() => {
    if (zmxDir) process.env.HARE_ZMX_DIR = zmxDir;
    else delete process.env.HARE_ZMX_DIR;
  });
  fs.writeFileSync(path.join(process.env.HARE_HOME!, 'config.json'), JSON.stringify({ terminal: { backend: 'tmux' } }));
  settings._resetForTest();
  iso!.startIdleSession('existing', tmp);
  const pm = new PtyManager();
  try {
    assert.equal(pm.create('existing', { cwd: missing }).isNew, false);
    assert.equal(pm.create('existing', { cwd: missing }).isNew, false);
  } finally {
    pm.destroyWithTmux('existing');
  }
});

test('tmux session directory follows the selected window and its active pane', () => {
  const selected = path.join(tmp, 'selected-link');
  fs.symlinkSync(tmp, selected);
  iso!.startIdleSession('windows', selected);
  const background = path.join(tmp, 'background');
  fs.mkdirSync(background);
  assert.equal(iso!.tmux(['new-window', '-d', '-t', '=windows:', '-c', background,
    '/bin/sh', '-c', 'unset TMUX; "$1" -S "$2" wait-for -S background-ready; exec sleep 600',
    'sh', iso!.real, iso!.sock]).status, 0);
  assert.equal(iso!.tmux(['wait-for', 'background-ready']).status, 0);
  assert.equal(terminal.tmux.listSessions().find((s: {tmuxName: string}) => s.tmuxName === 'windows').cwd, tmp);
});
