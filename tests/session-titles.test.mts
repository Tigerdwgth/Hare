// tests/session-titles.test.mts
// Session titles end to end: a real daemon with its real hook script, a real relay and a browser connection. The agent's side is the
// file a running Claude Code keeps (~/.claude/sessions/<pid>.json), written here in the shape measured with 2.1.358.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { CLI, createDaemonRig, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';

const skip = zmxSkipReason();
const iso = skip ? null : createIsolatedZmx('hti-');
const AUTO = 'new-claude-1798000000000';
let rig: DaemonRig;

type Row = { title?: string; titleSource?: string; agentTitle?: string };

function claude(pid: number, conversation: string, name: string, nameSource: string): void {
  const dir = path.join(rig.home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify({ pid, sessionId: conversation, startedAt: Date.now() - 60_000, name, nameSource }));
}

function hook(session: string, conversation: string, event = 'SessionStart'): void {
  rig.hookFrom({ ZMX_SESSION: session, ZMX_DIR: iso!.dir }, {
    hook_event_name: event, session_id: conversation, transcript_path: path.join(rig.home, '.claude', 'projects', '-proj', `${conversation}.jsonl`),
  });
}

/** Wait until the relay's row for this session has exactly these title fields. */
async function shows(sessionId: string, expected: Row): Promise<void> {
  const fields = () => {
    const { title, titleSource, agentTitle } = rig.sessionOf(sessionId) ?? {};
    return JSON.stringify({ title, titleSource, agentTitle });
  };
  const { title, titleSource, agentTitle } = expected;
  const wanted = JSON.stringify({ title, titleSource, agentTitle });
  await until(() => rig.sessionOf(sessionId) && fields() === wanted, `${sessionId} shows ${wanted}`, 15000, () => `${fields()}\n${rig.logSince().slice(-1500)}`);
}

const typed = (name: string): Row => ({ title: name, titleSource: 'user', agentTitle: name });
const state = (name: string) => (rig.bindings()[name] as { titles?: object } | undefined)?.titles;

async function hare(session: string, args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, ...args], { env: rig.env({ ZMX_SESSION: session, ZMX_DIR: iso!.dir }) });
  return stdout;
}

before(async () => {
  if (!iso) return;
  rig = await createDaemonRig({
    machine: 'workbox', prefix: 'hare-titles-', zmx: iso, owned: [AUTO, 'work', 'beta'],
    extraEnv: { CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, OPENCODE_DB: undefined, XDG_DATA_HOME: undefined },
  });
  for (const name of [`cc-${AUTO}`, 'work', 'cc-beta']) iso.start(name, ['/bin/sleep', '600'], { cwd: rig.home, env: rig.env() });
  rig.writeConfig();
  await rig.startDaemon();
  await until(() => [AUTO, 'work', 'beta'].every(id => rig.sessionOf(id)), 'three sessions reported');
});

after(async () => {
  try { await rig?.close(); } finally { iso?.kill(); }
});

test('a generated title reaches the row of an automatic id only; a name typed later reaches both', { skip }, async () => {
  claude(101, 'c-auto', 'Fix the login page', 'auto');
  claude(102, 'c-work', 'Review the patch', 'auto');
  hook(`cc-${AUTO}`, 'c-auto');
  hook('work', 'c-work');
  await shows(AUTO, { title: 'Fix the login page', titleSource: 'auto', agentTitle: 'Fix the login page' });
  await shows('work', { agentTitle: 'Review the patch' });
  claude(101, 'c-auto', '登录页', 'user');
  claude(102, 'c-work', 'foo', 'user');
  await shows(AUTO, typed('登录页'));
  await shows('work', typed('foo'));
});

test('hare msg ls and whoami print the title beside the address', { skip }, async () => {
  const list = await hare('work', ['msg', 'ls']);
  assert.match(list, /^\* workbox\/work .*「foo」$/m);
  assert.match(list, new RegExp(`^  workbox/${AUTO} .*「登录页」$`, 'm'));
  assert.doesNotMatch(list.split('\n').find(line => line.includes('workbox/beta'))!, /「/);
  assert.match(await hare('work', ['msg', 'whoami']), /^workbox\/work 「foo」（/);
  const { sessions } = JSON.parse(await hare('work', ['msg', 'ls', '--query', '登录', '--json']));
  assert.deepEqual(sessions.map((s: Row & { ref: string }) => [s.ref, s.title]), [[`workbox/${AUTO}`, '登录页']]);
});

test('a rename in Hare wins over the inner name, across a new daemon and a resumed conversation, until another name is typed', { skip }, async () => {
  rig.toRelay({ type: 'rename_session', sessionId: 'work', newName: 'api' });
  await shows('api', { agentTitle: 'foo' });
  assert.deepEqual(state('api'), { conversationId: 'c-work', knownName: 'foo' });

  hook('work', 'c-work', 'SessionEnd');
  fs.rmSync(path.join(rig.home, '.claude', 'sessions', '102.json'));
  await shows('api', {});
  await rig.stopDaemon();
  await rig.startDaemon();
  claude(103, 'c-work', 'foo', 'user');
  hook('work', 'c-work');
  await shows('api', { agentTitle: 'foo' });
  claude(103, 'c-work', 'bar', 'user');
  await shows('api', typed('bar'));
});

test('the menu choice is stored and can be taken back', { skip }, async () => {
  rig.toRelay({ type: 'set_title_source', sessionId: 'api', source: 'hare', requestId: 'r1' });
  await shows('api', { agentTitle: 'bar' });
  assert.deepEqual(state('api'), { conversationId: 'c-work', knownName: 'bar', typedWins: true, choice: 'hare' });
  rig.toRelay({ type: 'set_title_source', sessionId: 'api', source: 'agent', requestId: 'r2' });
  await shows('api', typed('bar'));
  assert.equal(rig.browser.msgs.some(m => m.type === 'title_source_error' || m.type === 'pty_error'), false);
});

test('typing the id of a session that shows the inner name brings the id back and renames nothing', { skip }, async () => {
  claude(104, 'c-beta', 'default-1a', 'derived');
  hook('cc-beta', 'c-beta');
  await until(() => state('cc-beta'), 'first look at beta');
  claude(104, 'c-beta', 'foo', 'user');
  await shows('beta', typed('foo'));
  rig.toRelay({ type: 'rename_session', sessionId: 'beta', newName: 'beta' });
  await shows('beta', { agentTitle: 'foo' });
  assert.doesNotMatch(iso!.zmx(['get', 'cc-beta']).stdout, /hare\.name=/);
  assert.equal(rig.browser.msgs.some(m => m.type === 'rename_error'), false);
});

test('a half-written file changes nothing and its text stays out of the daemon log', { skip }, async () => {
  const mark = rig.logMark();
  fs.writeFileSync(path.join(rig.home, '.claude', 'sessions', '101.json'), '{"sessionId":"c-auto","name":"private words');
  await until(() => rig.logSince(mark).includes('101.json: SyntaxError'), 'the failed read is logged');
  assert.doesNotMatch(rig.logSince(mark), /private words/);
  await shows(AUTO, typed('登录页'));
});

test('when the agent ends, its name goes', { skip }, async () => {
  hook(`cc-${AUTO}`, 'c-auto', 'SessionEnd');
  await shows(AUTO, {});
});
