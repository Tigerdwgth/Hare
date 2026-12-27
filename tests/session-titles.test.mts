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
import { processesIn } from './helpers/zmx-processes.mts';

const skip = zmxSkipReason();
const iso = skip ? null : createIsolatedZmx('hti-');
const AUTO = 'new-claude-1798000000000', AUTO_TOO = 'new-claude-1798000000001';
const MINUTE = 60_000;
let rig: DaemonRig;

type Row = { title?: string; titleSource?: string; agentTitle?: string };

/** What the Claude process in this zmx session keeps about itself. since: how long ago it opened the conversation, in ms. */
async function claude(zmxName: string, conversation: string, name: string, nameSource: string, { since = MINUTE, startedAt = Date.now() - MINUTE } = {}): Promise<string> {
  const dir = path.join(rig.home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const pid = (await processesIn(iso!, zmxName))[1]!;
  const file = path.join(dir, `${pid}.json`);
  fs.writeFileSync(file, JSON.stringify({ pid, sessionId: conversation, startedAt, sessionSince: Date.now() - since, name, nameSource }));
  return file;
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
const registry = async (zmxName: string) => path.join(rig.home, '.claude', 'sessions', `${(await processesIn(iso!, zmxName))[1]}.json`);

/** What the ledger keeps for a session, without the terminal it was noted in. */
function state(name: string): object | undefined {
  const { terminal: _, ...rest } = rig.bindings()[name]?.titles ?? {};
  return Object.keys(rest).length ? rest : undefined;
}

async function hare(session: string, args: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, ...args], { env: rig.env({ ZMX_SESSION: session, ZMX_DIR: iso!.dir }) });
  return stdout;
}

/** A shell with one process in it, which stands for the agent. */
const terminal = (name: string, labels: string[] = []) => iso!.start(name, ['/bin/sh', '-c', 'sleep 600 & wait'], { cwd: rig.home, env: rig.env(), labels });

/** Another terminal with the same name, made while the daemon is not running. */
async function replaceTerminal(name: string, labels?: string[]): Promise<void> {
  await rig.stopDaemon();
  fs.rmSync(await registry(name));
  iso!.zmx(['kill', name]);
  await until(() => !iso!.names().includes(name), `${name} is gone`);
  terminal(name, labels);
  await rig.startDaemon();
}

before(async () => {
  if (!iso) return;
  rig = await createDaemonRig({
    machine: 'workbox', prefix: 'hare-titles-', zmx: iso, owned: [AUTO, AUTO_TOO, 'work', 'beta', 'left', 'right', 'reused'],
    extraEnv: { CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, OPENCODE_DB: undefined, XDG_DATA_HOME: undefined },
  });
  for (const name of [`cc-${AUTO}`, AUTO_TOO, 'work', 'cc-beta', 'left', 'right', 'reused']) terminal(name);
  rig.writeConfig();
  await rig.startDaemon();
  await until(() => [AUTO, AUTO_TOO, 'work', 'beta', 'left', 'right', 'reused'].every(id => rig.sessionOf(id)), 'all sessions reported');
});

after(async () => {
  try { await rig?.close(); } finally { iso?.kill(); }
});

test('a generated title reaches the row of an automatic id only; a name typed later reaches both', { skip }, async () => {
  await claude(`cc-${AUTO}`, 'c-auto', 'Fix the login page', 'auto');
  await claude('work', 'c-work', 'Review the patch', 'auto');
  hook(`cc-${AUTO}`, 'c-auto');
  hook('work', 'c-work');
  await shows(AUTO, { title: 'Fix the login page', titleSource: 'auto', agentTitle: 'Fix the login page' });
  await shows('work', { agentTitle: 'Review the patch' });
  await claude(`cc-${AUTO}`, 'c-auto', '登录页', 'user');
  await claude('work', 'c-work', 'foo', 'user');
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
  assert.deepEqual(state('api'), { conversationId: 'c-work', knownName: 'foo', named: true });

  hook('work', 'c-work', 'SessionEnd');
  fs.rmSync(await registry('work'));
  await shows('api', {});
  await rig.stopDaemon();
  await rig.startDaemon();
  await claude('work', 'c-work', 'foo', 'user');
  hook('work', 'c-work');
  await shows('api', { agentTitle: 'foo' });
  await claude('work', 'c-work', 'bar', 'user');
  await shows('api', typed('bar'));
});

test('the menu choice is stored and can be taken back', { skip }, async () => {
  rig.toRelay({ type: 'set_title_source', sessionId: 'api', source: 'hare', requestId: 'r1' });
  await shows('api', { agentTitle: 'bar' });
  assert.deepEqual(state('api'), { conversationId: 'c-work', knownName: 'bar', named: true, typedWins: true, choice: 'hare' });
  rig.toRelay({ type: 'set_title_source', sessionId: 'api', source: 'agent', requestId: 'r2' });
  await shows('api', typed('bar'));
  assert.equal(rig.browser.msgs.some(m => m.type === 'title_source_error' || m.type === 'pty_error'), false);
});

test('typing the id of a session that shows the inner name brings the id back and renames nothing', { skip }, async () => {
  await claude('cc-beta', 'c-beta', 'default-1a', 'derived');
  hook('cc-beta', 'c-beta');
  await until(() => state('cc-beta'), 'first look at beta');
  await claude('cc-beta', 'c-beta', 'foo', 'user');
  await shows('beta', typed('foo'));
  rig.toRelay({ type: 'rename_session', sessionId: 'beta', newName: 'beta' });
  await shows('beta', { agentTitle: 'foo' });
  assert.doesNotMatch(iso!.zmx(['get', 'cc-beta']).stdout, /hare\.name=/);
  assert.equal(rig.browser.msgs.some(m => m.type === 'rename_error'), false);
});

test('a half-written file changes nothing and its text stays out of the daemon log', { skip }, async () => {
  const mark = rig.logMark();
  const file = await registry(`cc-${AUTO}`);
  fs.writeFileSync(file, '{"sessionId":"c-auto","name":"private words');
  await until(() => rig.logSince(mark).includes(`${path.basename(file)}: SyntaxError`), 'the failed read is logged');
  assert.doesNotMatch(rig.logSince(mark), /private words/);
  await shows(AUTO, typed('登录页'));
});

test('when the agent ends, its name goes', { skip }, async () => {
  hook(`cc-${AUTO}`, 'c-auto', 'SessionEnd');
  await shows(AUTO, {});
});

test('one conversation in two terminals: each keeps its own name and its own memory', { skip }, async () => {
  await claude('left', 'c-two', 'default-1a', 'derived');
  hook('left', 'c-two');
  await until(() => state('left'), 'first look at left');
  await claude('left', 'c-two', 'foo', 'user');
  await shows('left', typed('foo'));

  const newer = await claude('right', 'c-two', 'bar', 'user', { startedAt: Date.now() - MINUTE / 2 });
  hook('right', 'c-two');
  await shows('right', { agentTitle: 'bar' });
  await shows('left', {});
  rig.toRelay({ type: 'rename_session', sessionId: 'right', newName: 'api-2' });
  await shows('api-2', { agentTitle: 'bar' });

  // The process in "right" ends before its SessionEnd is seen: the older one in "left" says nothing about "right"
  fs.rmSync(newer);
  await until(() => rig.sessionOf('api-2')?.agentTitle !== 'bar', 'the name of the ended process is gone');
  await shows('api-2', {});

  hook('left', 'c-two', 'UserPromptSubmit');
  await shows('left', typed('foo'));
});

test('the menu choice outlasts a visit of the conversation to another terminal', { skip }, async () => {
  await claude(AUTO_TOO, 'c-visit', 'Plan the release', 'auto');
  hook(AUTO_TOO, 'c-visit');
  await shows(AUTO_TOO, { title: 'Plan the release', titleSource: 'auto', agentTitle: 'Plan the release' });
  rig.toRelay({ type: 'set_title_source', sessionId: AUTO_TOO, source: 'hare', requestId: 'r3' });
  await shows(AUTO_TOO, { agentTitle: 'Plan the release' });
  hook('left', 'c-visit');
  await shows(AUTO_TOO, {});
  hook(AUTO_TOO, 'c-visit', 'UserPromptSubmit');
  await shows(AUTO_TOO, { agentTitle: 'Plan the release' });
});

test('a name typed in Hare is no automatic one, whatever it looks like', { skip }, async () => {
  await claude(AUTO_TOO, 'c-named', 'Tidy the docs', 'auto');
  hook(AUTO_TOO, 'c-named');
  rig.toRelay({ type: 'set_title_source', sessionId: AUTO_TOO, source: 'agent', requestId: 'r4' });
  await shows(AUTO_TOO, { title: 'Tidy the docs', titleSource: 'auto', agentTitle: 'Tidy the docs' });
  rig.toRelay({ type: 'rename_session', sessionId: AUTO_TOO, newName: AUTO_TOO });
  await shows(AUTO_TOO, { agentTitle: 'Tidy the docs' });
  rig.toRelay({ type: 'rename_session', sessionId: AUTO_TOO, newName: 'new-claude-mine' });
  await shows('new-claude-mine', { agentTitle: 'Tidy the docs' });
  await claude(AUTO_TOO, 'c-named', 'docs', 'user');
  await shows('new-claude-mine', typed('docs'));
});

test('a rename while the agent still shows the name of the last conversation: the real one is only noted', { skip }, async () => {
  await claude('left', 'c-visit', 'foo', 'user');
  hook('left', 'c-visit', 'UserPromptSubmit');
  await until(() => rig.bindings().left?.conversationId === 'c-visit' && !rig.bindings().left?.endedAt, 'the conversation is back');
  rig.toRelay({ type: 'set_title_source', sessionId: 'left', source: 'agent', requestId: 'r5' });
  await shows('left', typed('foo'));
  await claude('left', 'c-plan', 'foo', 'user', { since: -MINUTE });   // opened just now, for as long as the test needs
  hook('left', 'c-plan');
  await until(() => rig.bindings().left?.conversationId === 'c-plan', 'the new conversation');
  rig.toRelay({ type: 'rename_session', sessionId: 'left', newName: 'middle' });
  await shows('middle', { agentTitle: 'foo' });
  await claude('left', 'c-plan', 'old plan', 'user');
  await shows('middle', { agentTitle: 'old plan' });
  await claude('left', 'c-plan', 'new plan', 'user');
  await shows('middle', typed('new plan'));
});

test('a new terminal with the name of a dead one starts without its memory; one recreated after a reboot has it', { skip }, async () => {
  await claude('reused', 'c-old', 'Old work', 'auto');
  hook('reused', 'c-old');
  await shows('reused', { agentTitle: 'Old work' });
  rig.toRelay({ type: 'set_title_source', sessionId: 'reused', source: 'agent', requestId: 'r6' });
  await shows('reused', { title: 'Old work', titleSource: 'auto', agentTitle: 'Old work' });
  await replaceTerminal('reused', ['hare.recovery=c-old']);
  await claude('reused', 'c-old', 'Old work', 'auto');
  await shows('reused', { title: 'Old work', titleSource: 'auto', agentTitle: 'Old work' });
  hook('reused', 'c-old', 'SessionEnd');
  await shows('reused', {});
  await replaceTerminal('reused');
  await claude('reused', 'c-fresh', 'New work', 'auto');
  hook('reused', 'c-fresh');
  await shows('reused', { agentTitle: 'New work' });
});

test('a rename to the present name and a menu choice right after it: the later one counts, however long zmx takes', { skip }, async () => {
  await claude('reused', 'c-fresh', 'New work', 'auto');
  hook('reused', 'c-fresh', 'UserPromptSubmit');
  await shows('reused', { agentTitle: 'New work' });
  await rig.stopDaemon();
  const bin = path.join(rig.data, 'slow');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'zmx'), `#!/bin/sh\n[ "$1" = list ] && sleep 1\nexec '${iso!.real}' "$@"\n`, { mode: 0o755 });
  await rig.startDaemon({ PATH: `${bin}:${process.env.PATH}` });
  await shows('reused', { agentTitle: 'New work' });
  rig.toRelay({ type: 'rename_session', sessionId: 'reused', newName: 'reused' });
  rig.toRelay({ type: 'set_title_source', sessionId: 'reused', source: 'agent', requestId: 'r7' });
  await until(() => rig.bindings().reused?.titles?.named, 'the rename is noted');
  await shows('reused', { title: 'New work', titleSource: 'auto', agentTitle: 'New work' });
});
