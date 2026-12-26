// tests/unanswered-ps.test.mts
// On a busy machine ps can take so long that it is stopped before it answers. For whoever is waiting for a terminal or an agent that
// means "not known yet": look again until the deadline, never "it is gone" or "it has started", and never give up on everything else.
// Real zmx sessions and the real ps. The ps first in PATH ends itself with SIGKILL, as the time limit does, as often as a test asks for.
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import restore from '../lib/agent-restore.js';
import journal from '../lib/migration/journal.js';
import target from '../lib/migration/apply.js';
import source from '../lib/migration/prepare.js';
import * as zmx from '../lib/terminal/zmx-backend.mts';
import type { PaneProcess } from '../lib/terminal/types.mts';
import { waitForClaudeRestore } from '../lib/terminal/claude-workspace-trust.mts';
import { sleep, until } from './helpers/daemon-rig.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { agentBindings, captureSession } from './helpers/legacy.mts';

const skip = zmxSkipReason();
const iso = skip ? null : createIsolatedZmx('hup-');
const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-ps-')));
const bin = path.join(data, 'bin');
const saved = { PATH: process.env.PATH, HOME: process.env.HOME, HARE_HOME: process.env.HARE_HOME };
const AGENT = path.join(bin, 'codex');

/** The shell has given the terminal to a program that runs on. */
const isAgent = (pane: PaneProcess | null): boolean => !!pane?.foreground && pane.foreground !== pane.pid;

/** ps gives no answer the next few times. */
function silence(times: number): void {
  for (let i = 0; i < times; i++) fs.writeFileSync(path.join(bin, `silent-${i}`), '');
}
const silent = (): number => fs.readdirSync(bin).filter(name => name.startsWith('silent-')).length;

/** An idle shell with its prompt drawn. */
async function shell(name: string): Promise<zmx.ZmxEntry> {
  iso!.start(name, ['/bin/sh', '-i'], { cwd: data, env: { PATH: process.env.PATH, SHELL: '/bin/sh', ENV: undefined } });
  await until(() => iso!.screen(name).trim(), `${name} shows a prompt`);
  return zmx.findByName(name, await zmx.list())!;
}

before(() => {
  fs.mkdirSync(bin);
  if (!iso) return;
  iso.useInProcess();
  const ps = ['/bin/ps', '/usr/bin/ps'].find(file => fs.existsSync(file));
  fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh
case "$*" in *args=*) [ -x '${bin}/on-args' ] && '${bin}/on-args';; esac
for file in '${bin}'/silent-*; do [ -e "$file" ] && rm "$file" && kill -9 $$; done
exec ${ps} "$@"\n`, { mode: 0o755 });
  // The agent: runs until it is told to end, and then ps has nothing to say for a while
  fs.writeFileSync(AGENT, `#!${process.execPath}
const fs = require('node:fs');
process.on('SIGTERM', () => { for (const i of [0, 1]) fs.writeFileSync('${bin}/silent-' + i, ''); process.exit(); });
setInterval(() => { if (fs.existsSync('${data}/leave')) process.exit(); }, 50);\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(data, '.profile'), `PATH='${bin}':"$PATH"\n`);   // a login shell may start with a PATH of its own
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, HOME: data, HARE_HOME: path.join(data, 'hare') });
  delete process.env.CLAUDE_CONFIG_DIR;
});

afterEach(() => {
  for (const name of fs.readdirSync(bin)) if (name.startsWith('silent-')) fs.rmSync(path.join(bin, name), { force: true });
});

after(() => {
  iso?.kill();
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  fs.rmSync(data, { recursive: true, force: true });
});

test('hare agents restore: a ps without an answer in the middle costs no session its agent', { skip }, async () => {
  const ledger = agentBindings().createBindingLedger({ file: path.join(data, 'hare', 'agent-bindings.json') });
  const names = ['one', 'two', 'three'];
  for (const [i, name] of names.entries()) {
    await shell(name);
    ledger.recordHookEvent({ hookEvent: 'Stop', tmuxSession: name, tmuxPane: `zmx:${name}`, agent: 'codex', sessionId: `conversation-${name}`, cwd: data, timestamp: Date.now() + i });
  }
  const { plan } = await restore.restoreAgents({ home: data, log: (line: string) => { if (line.startsWith('已接回')) silence(2); } });
  assert.deepEqual(plan.map((p: { name: string; started?: boolean }) => [p.name, p.started]), names.toReversed().map(name => [name, true]));
});

test('a session that ended has not started its agent', { skip }, async () => {
  const { pid } = await shell('ended');
  iso!.zmx(['kill', 'ended']);
  await until(() => !iso!.names().includes('ended'), 'the session is gone');
  assert.equal(await restore.waitStarted({ pid }), false);
});

test('a shell nobody could look at is not ready, and the reason says why', { skip }, async () => {
  const { real, name, pid } = await shell('unknown');
  silence(50);
  assert.match(await restore.waitUntilReady({ id: zmx.paneIdOf(real), session: name, pid }, 1500) ?? 'ready', /ps failed/);
});

test('Claude waiting for a trust decision is recognised once ps answers', { skip }, async () => {
  const screen = path.join(import.meta.dirname, 'fixtures', 'migration', 'claude-workspace-trust.ansi');
  const client = path.join(data, '@anthropic-ai', 'claude-code', 'cli.js');
  fs.mkdirSync(path.dirname(client), { recursive: true });
  fs.writeFileSync(client, `process.stdout.write(require('node:fs').readFileSync(${JSON.stringify(screen)}, 'utf8')); process.stdin.resume();`);
  iso!.start('trust', [process.execPath, client, '--resume', 'conversation-trust'], { cwd: data });
  await until(() => iso!.screen('trust').includes('Enter to confirm'), 'the dialog');
  const { pid } = zmx.findByName('trust', await zmx.list())!;
  for (const existing of [false, true]) {
    silence(2);
    await assert.rejects(waitForClaudeRestore({ paneId: 'zmx:trust', rootPid: pid, conversationId: 'conversation-trust', existing }),
      { code: 'HARE_CLAUDE_TRUST_REQUIRED' });
  }
});

/** Step 7 and 8 of a migration on this machine. during: what happens while the agent answers the note. */
function startMigrated(id: string, sessionName: string, during: () => Promise<void>): Promise<unknown> {
  journal.update(id, { role: 'target', targetCwd: data, agent: 'codex', conversationId: `conversation-${id}` });
  const waitHook = () => {   // the event that says the note was answered
    let settled = false;
    const promise = during().then(() => { settled = true; });
    return { promise, settled: () => settled, cancel: () => { settled = true; } };
  };
  return target.start({
    migrationId: id, sessionName, sourceMachineId: 'laptop-a', sourceCwd: '/src', targetMachineId: 'workbox', verifyTimeoutMs: 30_000,
  }, { waitHook });
}

test('a moved agent that is answering its note is not given up because ps does not answer', { skip }, async () => {
  await startMigrated('mg-busyps', 'moved', async () => {
    await until(async () => isAgent(await zmx.paneProcess('zmx:moved')), 'the agent runs', 9000);
    silence(3);
    await until(() => !silent(), 'ps was asked and gave no answer');
    await sleep(1200);
  });
});

test('a moved agent whose session ends has failed, without waiting for the end of the verification', { skip }, async () => {
  const at = Date.now();
  await assert.rejects(startMigrated('mg-goneaway', 'vanishes', async () => {
    await sleep(1500);
    iso!.zmx(['kill', 'vanishes']);
    await sleep(25_000);
  }), /会话就结束了/);
  assert.ok(Date.now() - at < 20_000);
});

test('reading what a session shows: never from a blocked directory, and not at all while nobody can say where it is', { skip }, async () => {
  const blocked = path.join(data, '.ssh');
  fs.mkdirSync(blocked);
  for (const [name, cwd] of [['inside', blocked], ['outside', data]] as const) {
    iso!.start(name, ['/bin/sh', '-c', `echo shown-${name}; exec sleep 600`], { cwd });
    await until(() => iso!.screen(name).includes(`shown-${name}`), `${name} shows its line`);
  }
  const read = (sessionId: string) => captureSession({ sessionId, lines: 5, sessionEntries: zmx.list });
  await assert.rejects(read('inside'), { code: 'denied' });
  assert.match((await read('outside')).text, /shown-outside/);
  silence(1);
  await assert.rejects(read('outside'), /ps failed/);
  if (process.platform !== 'darwin') return;
  try {
    for (const [answer, reason] of [['kill -9 $$', /lsof failed/], ['exit 1', /查不出会话所在的目录/]] as const) {
      fs.writeFileSync(path.join(bin, 'lsof'), `#!/bin/sh\n${answer}\n`, { mode: 0o755 });
      await assert.rejects(read('inside'), reason);
    }
  } finally { fs.rmSync(path.join(bin, 'lsof')); }
});

test('freezing the source: the agent has ended, and ps says so only later', { skip }, async () => {
  await shell('source');
  iso!.type('source', 'codex');
  const pane = await until(async () => {
    const seen = await zmx.paneProcess('zmx:source');
    return isAgent(seen) && seen;
  }, 'the agent is in the foreground') as PaneProcess;
  journal.update('mg-freeze1', { role: 'source', paneId: 'zmx:source', agent: 'codex', conversationId: 'c' });
  assert.deepEqual(await source.freeze({ migrationId: 'mg-freeze1', targetMachineId: 'laptop-a' }), { mode: 'child' });
  assert.throws(() => process.kill(-pane.foreground, 0), { code: 'ESRCH' });
  assert.equal(journal.load('mg-freeze1').frozen, true);
});

test('freezing the source: another program came to the foreground just before, nothing is stopped', { skip }, async () => {
  await shell('changing');
  iso!.type('changing', 'codex; sleep 600');
  await until(async () => isAgent(await zmx.paneProcess('zmx:changing')), 'the agent is in the foreground');
  journal.update('mg-change1', { role: 'source', paneId: 'zmx:changing', agent: 'codex', conversationId: 'c' });
  // The agent ends while its command line is being looked up
  fs.writeFileSync(path.join(bin, 'on-args'), `#!/bin/sh\ntouch '${data}/leave'; sleep 1\n`, { mode: 0o755 });
  try {
    await assert.rejects(source.freeze({ migrationId: 'mg-change1', targetMachineId: 'laptop-a' }), /没有结束任何进程/);
  } finally {
    fs.rmSync(path.join(bin, 'on-args'));
    fs.rmSync(path.join(data, 'leave'));
  }
  assert.equal((await zmx.paneProcess('zmx:changing'))?.command, 'sleep');
  assert.equal(journal.load('mg-change1').freezeMode, undefined);
});
