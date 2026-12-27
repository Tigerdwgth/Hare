// tests/agent-titles.test.mts
// lib/agent-titles.mts: which name a session row carries. Real files of the four agents in a temporary HOME, written in the shapes
// measured with Claude Code 2.1.358, Codex 0.179.0, OpenCode 1.19.6 and agy 1.6.4, and the real ledger on disk.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-titles-')));
process.env.HOME = root;
for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'OPENCODE_DB', 'XDG_DATA_HOME']) delete process.env[name];
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { agentBindings } = await import('./helpers/legacy.mts');
const { SessionTitles, cleanTitle } = await import('../lib/agent-titles.mts');
const { processRows } = await import('../lib/terminal/proc.mts');

const AUTO = 'new-claude-1798000000000';
const LONG_AGO = 60_000;
/** The conversation has just been opened, for as long as the test needs. */
const NOT_YET = -LONG_AGO;

// Real terminals as the daemon sees them: a first process, and the processes agents could be in below it.
const running: ChildProcess[] = [];
after(() => { for (const child of running) process.kill(-child.pid!); });
async function terminalProcesses(): Promise<number[]> {
  const shell = spawn('/bin/sh', ['-c', 'for i in 1 2 3; do sleep 600 & printf "$! "; done; wait'], { detached: true, stdio: ['ignore', 'pipe', 'inherit'] });
  running.push(shell);
  let pids = '';
  while (pids.split(' ').length < 4) pids += String((await once(shell.stdout, 'data'))[0]);
  return [shell.pid!, ...pids.trim().split(' ').map(Number)];
}
const POOL = await Promise.all([terminalProcesses(), terminalProcesses(), terminalProcesses()]);

let homes = 0;
let clock = 1000;

/** session: the terminal it runs in, by default the first one used; nth: which process there. */
type Registry = { name?: string; source?: string; conversation: string; session?: string; nth?: number; age?: number; since?: number };

/** One machine: its HOME, its ledger file and the daemon's reader, which restart() rebuilds from disk. */
function machine() {
  const home = path.join(root, `home-${++homes}`);
  const sessions = path.join(home, '.claude', 'sessions');
  fs.mkdirSync(sessions, { recursive: true });
  const file = path.join(home, 'agent-bindings.json');
  const open = () => {
    const ledger = agentBindings().createBindingLedger({ file });
    const titles = new SessionTitles(ledger, { HOME: home });
    titles.setTerminals([...terminals.values()]);
    return { ledger, titles };
  };
  const terminals = new Map<string, { zmxName: string; pid: number; createdMs: number; recoveryId?: string }>();
  /** A rename in Hare changes the name, not the socket. */
  const sockets = new Map<string, string>();
  let daemon = open();
  /** The terminal with this socket name. The daemon finds it before any hook in it. */
  const terminal = (zmxName: string) => {
    if (!terminals.has(zmxName)) {
      terminals.set(zmxName, { zmxName, pid: POOL[terminals.size]![0]!, createdMs: 1000 });
      daemon.titles.setTerminals([...terminals.values()]);
    }
    return terminals.get(zmxName)!;
  };
  const pidOf = ({ session = [...terminals.keys()][0]!, nth = 1 }: Partial<Registry>) => POOL.find(([first]) => first === terminal(session).pid)![nth]!;
  const write = (to: string, text: string) => { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, text); };

  return {
    home, sessions, write,
    get ledger() { return daemon.ledger; },
    get titles() { return daemon.titles; },
    restart() { daemon = open(); },
    pidOf,
    /** The terminal is gone and another one has its name. recoveryId: the daemon recreated it for this conversation. */
    replaceTerminal(zmxName: string, recoveryId?: string) {
      const { pid, createdMs } = terminal(zmxName);
      terminals.set(zmxName, { zmxName, pid, createdMs: createdMs + 1000, recoveryId });
      daemon.titles.setTerminals([...terminals.values()]);
    },
    hook(name: string, sessionId: string, extra: object = {}) {
      const socket = sockets.get(name) ?? name;
      terminal(socket);
      daemon.ledger.recordHookEvent({
        hookEvent: 'SessionStart', tmuxSession: name, tmuxPane: `zmx:${socket}`, agent: 'claude', sessionId, cwd: '/proj', timestamp: ++clock, ...extra,
      });
    },
    /** What a running Claude writes about itself. age: how long ago it started, in ms. */
    claude({ name, source, conversation, session, nth, age = LONG_AGO, since }: Registry, dir = sessions) {
      const pid = pidOf({ session, nth });
      write(path.join(dir, `${pid}.json`), JSON.stringify({
        pid, sessionId: conversation, cwd: '/proj', startedAt: Date.now() - age, ...(since !== undefined && { sessionSince: Date.now() - since }),
        name, nameSource: source, nameSince: Date.now(), status: 'idle',
      }));
    },
    exit(of: Partial<Registry> = {}) { fs.rmSync(path.join(sessions, `${pidOf(of)}.json`)); },
    async row(sessionId: string, workerLaunchId?: string) {
      await daemon.titles.look();
      return daemon.titles.fields({ sessionId, workerLaunchId });
    },
    /** What the row is called, and the name offered in the menu. */
    async shows(sessionId: string, title: string, agentTitle?: string) {
      const row = await this.row(sessionId);
      assert.equal(row.title ?? sessionId, title);
      assert.equal(row.agentTitle, agentTitle ?? (title === sessionId ? undefined : title));
      assert.equal('titleSource' in row, 'title' in row);
    },
    async renameInHare(from: string, to: string) {
      daemon.ledger.rename(from, to);
      sockets.set(to, sockets.get(from) ?? from);
      await daemon.titles.look();
      daemon.titles.renamedInHare(to);
    },
    async choose(sessionId: string, choice: 'hare' | 'agent') {
      await daemon.titles.look();
      daemon.titles.choose({ sessionId }, choice);
    },
  };
}

/** What the ledger keeps for a session, without the terminal it was noted in. */
function noted(m: ReturnType<typeof machine>, name: string): object {
  const { terminal: _, ...state } = m.ledger.get(name)!.titles!;
  return state;
}

/** A hand-named session "work" in which "foo" was typed after Hare had seen the session without a typed name. */
async function showingFoo() {
  const m = machine();
  m.hook('work', 'c1');
  m.claude({ conversation: 'c1', name: 'proj-58', source: 'derived' });
  await m.shows('work', 'work');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  await m.shows('work', 'foo');
  return m;
}

test('an automatic id shows a generated or typed name, never the default one', async () => {
  const m = machine();
  m.hook(AUTO, 'c1');
  assert.deepEqual(await m.row(AUTO), {}, 'no Claude process yet');
  m.claude({ conversation: 'c1', name: 'proj-58', source: 'derived' });
  assert.deepEqual(await m.row(AUTO), {});
  m.claude({ conversation: 'c1', name: 'Fix the login page', source: 'auto' });
  assert.deepEqual(await m.row(AUTO), { agentTitle: 'Fix the login page', title: 'Fix the login page', titleSource: 'auto' });
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  assert.deepEqual(await m.row(AUTO), { agentTitle: 'foo', title: 'foo', titleSource: 'user' });
  m.claude({ conversation: 'c1', name: 'no source given' });
  assert.equal((await m.row(AUTO)).titleSource, 'auto', 'a version without nameSource counts as generated');
});

test('a hand-named session keeps its name over a generated title, and follows the next /rename', async () => {
  const m = machine();
  m.hook('work', 'c1');
  m.claude({ conversation: 'c1', name: 'Fix the login page', source: 'auto' });
  assert.deepEqual(await m.row('work'), { agentTitle: 'Fix the login page' });
  m.claude({ conversation: 'c1', name: 'Fix the login page', source: 'user' });
  assert.deepEqual(await m.row('work'), { agentTitle: 'Fix the login page', title: 'Fix the login page', titleSource: 'user' },
    'typing exactly the generated title is a rename too');
});

test('the typed name found at first sight is only noted, also after an upgrade of Hare', async () => {
  const m = machine();
  m.hook('work', 'c1');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  await m.shows('work', 'work', 'foo');
  m.restart();
  await m.shows('work', 'work', 'foo');
  m.claude({ conversation: 'c1', name: 'bar', source: 'user' });
  await m.shows('work', 'bar');
});

test('the last typed name wins, whether typed in Hare or in the agent', async () => {
  const m = await showingFoo();
  await m.renameInHare('work', 'api');
  await m.shows('api', 'api', 'foo');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  await m.shows('api', 'api', 'foo');
  m.claude({ conversation: 'c1', name: 'baz', source: 'user' });
  await m.shows('api', 'baz');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  await m.shows('api', 'foo');
  m.claude({ conversation: 'c1', name: 'api', source: 'user' });
  assert.deepEqual(await m.row('api'), {}, 'both names are equal: nothing to show and nothing to offer');
});

test('a name typed in the agent just before a rename in Hare counts as known', async () => {
  const m = await showingFoo();
  m.claude({ conversation: 'c1', name: 'late', source: 'user' });
  await m.renameInHare('work', 'api');
  await m.shows('api', 'api', 'late');
});

test('a rename in Hare survives restarts of the agent and of the daemon', async () => {
  const m = await showingFoo();
  await m.renameInHare('work', 'api');
  m.hook('api', 'c1', { hookEvent: 'SessionEnd' });
  m.exit();
  await m.shows('api', 'api');
  m.restart();
  m.hook('api', 'c1');
  m.claude({ conversation: 'c1', name: 'proj-58', source: 'derived', nth: 2, age: NOT_YET });
  await m.shows('api', 'api');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user', nth: 2, age: NOT_YET });
  await m.shows('api', 'api', 'foo');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user', nth: 2 });
  await m.shows('api', 'api', 'foo');
  m.restart();
  await m.shows('api', 'api', 'foo');
  m.claude({ conversation: 'c1', name: 'bar', source: 'user', nth: 2 });
  await m.shows('api', 'bar');
  m.restart();
  await m.shows('api', 'bar');
});

test('a rename in Hare while no agent runs also stands against the old inner name', async () => {
  const m = await showingFoo();
  m.hook('work', 'c1', { hookEvent: 'SessionEnd' });
  m.exit();
  await m.shows('work', 'work');
  await m.renameInHare('work', 'api');
  m.hook('api', 'c1');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  await m.shows('api', 'api', 'foo');
  m.claude({ conversation: 'c1', name: 'bar', source: 'user' });
  await m.shows('api', 'bar');
});

test('/clear keeps the typed name; resuming another conversation is a new start', async () => {
  const m = await showingFoo();
  m.hook('work', 'c2');
  m.claude({ conversation: 'c2', name: 'foo', source: 'user' });
  await m.shows('work', 'foo');
  m.hook('work', 'c3');
  m.claude({ conversation: 'c3', name: 'old plan', source: 'user' });
  await m.shows('work', 'work', 'old plan');
  m.claude({ conversation: 'c3', name: 'new plan', source: 'user' });
  await m.shows('work', 'new plan');
  m.hook('work', 'c4');
  m.claude({ conversation: 'c4', name: 'Generated', source: 'auto' });
  await m.shows('work', 'work', 'Generated');
});

test('/resume shows the new conversation under the old name for a moment: that moment changes nothing', async () => {
  const m = await showingFoo();
  m.hook('work', 'c2');
  m.claude({ conversation: 'c2', name: 'foo', source: 'user', since: NOT_YET });
  await m.shows('work', 'foo');
  m.claude({ conversation: 'c2', name: 'old plan', source: 'user', since: LONG_AGO });
  await m.shows('work', 'work', 'old plan');
});

test('the default name shown while Claude starts is not taken for the baseline', async () => {
  const m = machine();
  m.hook('work', 'c1');
  m.claude({ conversation: 'c1', name: 'proj-58', source: 'derived', age: NOT_YET });
  await m.shows('work', 'work');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user', age: NOT_YET });
  await m.shows('work', 'work', 'foo');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  await m.shows('work', 'work', 'foo');
});

test('a young process settles without its file changing', async () => {
  const m = machine();
  m.hook('work', 'c1');
  m.claude({ conversation: 'c1', name: 'proj-58', source: 'derived', age: 0 });
  await m.shows('work', 'work');
  await new Promise((resolve) => { setTimeout(resolve, 1050); });
  await m.shows('work', 'work');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  await m.shows('work', 'foo');
});

test('a name Claude changed because it was taken is not a typed one, also after --resume reports it as typed', async () => {
  const m = machine();
  m.hook('work', 'c1');
  m.claude({ conversation: 'c1', name: 'proj-58', source: 'derived' });
  await m.shows('work', 'work');
  m.claude({ conversation: 'c1', name: 'foo-harmonic-twilight', source: 'collision' });
  await m.shows('work', 'work', 'foo-harmonic-twilight');
  m.claude({ conversation: 'c1', name: 'foo-harmonic-twilight', source: 'user', nth: 2 });
  m.exit();
  await m.shows('work', 'work', 'foo-harmonic-twilight');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user', nth: 2 });
  await m.shows('work', 'foo');

  m.hook(AUTO, 'c2');
  m.claude({ conversation: 'c2', name: 'bar-quiet-river', source: 'collision', session: AUTO });
  assert.equal((await m.row(AUTO)).title, 'bar-quiet-river');
  assert.equal((await m.row(AUTO)).titleSource, 'auto');
});

test('"do not use the name from the session" stays until it is taken back', async () => {
  const m = machine();
  m.hook(AUTO, 'c1');
  m.claude({ conversation: 'c1', name: 'Fix the login page', source: 'auto' });
  await m.choose(AUTO, 'hare');
  await m.shows(AUTO, AUTO, 'Fix the login page');
  m.restart();
  m.hook(AUTO, 'c2');
  m.claude({ conversation: 'c2', name: 'foo', source: 'user' });
  await m.shows(AUTO, AUTO, 'foo');
  await m.renameInHare(AUTO, 'work');
  m.claude({ conversation: 'c2', name: 'bar', source: 'user' });
  await m.shows('work', 'work', 'bar');
  await m.choose('work', 'agent');
  await m.shows('work', 'bar');
});

test('"use the name from the session" follows it until the next rename in Hare', async () => {
  const m = machine();
  m.hook('work', 'c1');
  m.claude({ conversation: 'c1', name: 'First plan', source: 'auto' });
  await m.choose('work', 'agent');
  await m.shows('work', 'First plan');
  m.restart();
  m.claude({ conversation: 'c1', name: 'Second plan', source: 'auto' });
  assert.deepEqual(await m.row('work'), { agentTitle: 'Second plan', title: 'Second plan', titleSource: 'auto' });
  await m.renameInHare('work', 'api');
  m.claude({ conversation: 'c1', name: 'Third plan', source: 'auto' });
  await m.shows('api', 'api', 'Third plan');
});

test('a choice made before anything was noted holds, and the name seen next is the baseline', async () => {
  const m = machine();
  m.hook('work', 'c1');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user', age: NOT_YET });
  await m.choose('work', 'agent');
  await m.shows('work', 'foo');
  assert.deepEqual(noted(m, 'work'), { conversationId: null, knownName: null, choice: 'agent' });
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  await m.shows('work', 'foo');
  assert.deepEqual(noted(m, 'work'), { conversationId: 'c1', knownName: 'foo', choice: 'agent' });
  await m.choose('nobody', 'agent');
});

test('a worker counts as named by its creator, a dashboard session by its public id', async () => {
  const m = machine();
  m.pidOf({ session: 'w' });
  m.ledger.recordHookEvent({
    tmuxSession: `cc-${AUTO}`, tmuxPane: 'zmx:w', agent: 'claude', sessionId: 'c1', cwd: '/proj', timestamp: ++clock,
    session: { workerLaunchId: 'launch-1' },
  });
  m.claude({ conversation: 'c1', name: 'Generated', source: 'auto' });
  assert.deepEqual(await m.row(AUTO, 'launch-1'), { agentTitle: 'Generated' });

  m.hook('cc-beta', 'c2');
  m.claude({ conversation: 'c2', name: 'beta', source: 'user', session: 'cc-beta' });
  assert.deepEqual(await m.row('beta'), {});
  m.claude({ conversation: 'c2', name: 'foo', source: 'user', session: 'cc-beta' });
  await m.shows('beta', 'foo');
  m.titles.renamedInHare('cc-beta');
  await m.shows('beta', 'beta', 'foo');
});

test('one conversation in two processes of a terminal: the newest counts; key files are never opened', async () => {
  const m = machine();
  m.hook(AUTO, 'c1');
  m.claude({ conversation: 'c1', name: 'older', source: 'user', nth: 1, age: 2 * LONG_AGO });
  m.claude({ conversation: 'c1', name: 'running', source: 'user', nth: 2 });
  // A directory in place of the key: opening it would be reported as an error
  const key = path.join(m.sessions, `${m.pidOf({ nth: 2 })}.0a1b2c.key`);
  fs.mkdirSync(key);
  m.write(path.join(m.sessions, `${m.pidOf({ nth: 3 })}.old.json`), JSON.stringify({ sessionId: 'c1', name: 'wrong', nameSource: 'user', startedAt: Date.now() }));
  const { result, lines } = await logged(() => m.row(AUTO));
  assert.equal(result.title, 'running');
  assert.deepEqual(lines, []);
});

test('one conversation in two terminals: the process of the other one says nothing here', async () => {
  const m = machine();
  m.hook('work', 'c1');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user', session: 'work', age: 2 * LONG_AGO });
  await m.shows('work', 'work', 'foo');
  m.hook('other', 'c1');
  m.claude({ conversation: 'c1', name: 'bar', source: 'user', session: 'other' });
  await m.shows('other', 'other', 'bar');
  assert.deepEqual(await m.row('work'), {}, 'a conversation counts in one terminal at a time');
  await m.renameInHare('other', 'api');
  m.exit({ session: 'other' });
  await m.shows('api', 'api');
  assert.deepEqual(m.ledger.get('api')?.titles?.knownName, 'bar');
});

test('the file a killed Claude left behind says nothing', async () => {
  const m = machine();
  for (const name of ['one', 'two', 'work']) m.hook(name, `c-${name}`);
  const killed = { conversation: 'c-work', session: 'work', nth: 3 };   // no other test uses this process
  m.claude({ ...killed, name: 'left behind', source: 'user', age: 2 * LONG_AGO });
  m.claude({ conversation: 'c-work', name: 'foo', source: 'user', session: 'work' });
  await m.shows('work', 'work', 'foo');
  process.kill(m.pidOf(killed), 'SIGKILL');
  while ((await processRows()).some(row => row.pid === m.pidOf(killed))) await new Promise((resolve) => { setTimeout(resolve, 10); });
  m.exit({ session: 'work' });
  for (const start of [() => {}, () => m.restart()]) {
    start();
    await m.shows('work', 'work');
  }
  assert.equal(m.ledger.get('work')?.titles?.typedWins, undefined);
});

test('a visit of the conversation to another terminal costs neither the typed name nor the menu choice', async () => {
  const m = await showingFoo();
  m.hook('other', 'c1');
  assert.deepEqual(await m.row('work'), {});
  m.hook('work', 'c1');
  await m.shows('work', 'foo');
  await m.choose('work', 'hare');
  m.hook('other', 'c1');
  m.hook('work', 'c2');
  m.claude({ conversation: 'c2', name: 'bar', source: 'user' });
  await m.shows('work', 'work', 'bar');
  m.claude({ conversation: 'c2', name: 'baz', source: 'user' });
  await m.shows('work', 'work', 'baz');
});

test('a new terminal with an old name starts without memory; one the daemon recreated keeps it', async () => {
  const m = await showingFoo();
  m.replaceTerminal('work', 'c1');
  m.restart();
  await m.shows('work', 'foo');
  m.hook('work', 'c2');   // still the recreated terminal
  m.claude({ conversation: 'c2', name: 'foo', source: 'user' });
  await m.shows('work', 'foo');
  await m.choose('work', 'agent');
  m.replaceTerminal('work');
  m.hook('work', 'c3');
  m.claude({ conversation: 'c3', name: 'Generated', source: 'auto' });
  await m.shows('work', 'work', 'Generated');
});

test('a name typed in Hare is not covered by a generated title, even when it looks automatic', async () => {
  const m = machine();
  m.hook(AUTO, 'c1');
  m.claude({ conversation: 'c1', name: 'Generated', source: 'auto' });
  await m.shows(AUTO, 'Generated');
  m.titles.renamedInHare(AUTO);
  await m.shows(AUTO, AUTO, 'Generated');
  await m.renameInHare(AUTO, 'new-claude-mine');
  m.restart();
  m.hook('new-claude-mine', 'c2');
  m.claude({ conversation: 'c2', name: 'Another one', source: 'auto' });
  await m.shows('new-claude-mine', 'new-claude-mine', 'Another one');
  m.claude({ conversation: 'c2', name: 'foo', source: 'user' });
  await m.shows('new-claude-mine', 'foo');
});

test('a rename or a choice while the file still shows the last conversation notes nothing: the real name is the baseline', async () => {
  for (const act of ['rename', 'choose'] as const) {
    const m = act === 'rename' ? await showingFoo() : machine();
    m.hook('work', 'c2');
    m.claude({ conversation: 'c2', name: 'foo', source: 'user', since: NOT_YET });
    if (act === 'rename') await m.renameInHare('work', 'api');
    else await m.choose('work', 'hare');
    const name = act === 'rename' ? 'api' : 'work';
    m.claude({ conversation: 'c2', name: 'old plan', source: 'user' });
    await m.shows(name, name, 'old plan');
    assert.equal(m.ledger.get(name)?.titles?.typedWins, undefined);
  }
});

test('a custom configuration directory is learned from the hook and kept in the ledger', async () => {
  const m = machine();
  const custom = path.join(m.home, 'second-account');
  m.hook(AUTO, 'c1', { transcriptPath: path.join(custom, 'projects', '-proj', 'c1.jsonl') });
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' }, path.join(custom, 'sessions'));
  await m.shows(AUTO, 'foo');
  m.restart();
  m.hook(AUTO, 'c1', { hookEvent: 'Stop' });
  assert.equal(m.ledger.get(AUTO)?.configDir, custom);
  await m.shows(AUTO, 'foo');
});

// ── Files that are being written ─────────────────────────────

/** Run fn and collect what it writes to the daemon's error log. */
async function logged<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try { return { result: await fn(), lines }; } finally { console.error = original; }
}

test('a half-written file keeps the last name, is read again, and its text never reaches the log', async () => {
  const m = machine();
  m.hook(AUTO, 'c1');
  m.hook('other', 'c2');
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  m.claude({ conversation: 'c2', name: 'first', source: 'auto', session: 'other' });
  await m.shows(AUTO, 'foo');
  const file = path.join(m.sessions, `${m.pidOf({})}.json`);
  const half = '{"sessionId":"c1","name":"private words';
  fs.writeFileSync(file, half);
  m.claude({ conversation: 'c2', name: 'second', source: 'auto', session: 'other' });
  const { lines } = await logged(async () => {
    for (let i = 0; i < 3; ++i) await m.shows(AUTO, 'foo');
    await m.shows('other', 'other', 'second');
  });
  assert.deepEqual(lines, [`[agent-titles] ${file}: SyntaxError`]);
  m.claude({ conversation: 'c1', name: 'bar', source: 'user' });
  await m.shows(AUTO, 'bar');
});

test('an unchanged file is not read again', async () => {
  const m = machine();
  const file = path.join(m.sessions, `${m.pidOf({ session: AUTO })}.json`);
  const stamp = new Date(Date.now() - LONG_AGO);
  const put = (name: string) => {
    fs.writeFileSync(file, JSON.stringify({ sessionId: 'c1', name, nameSource: 'user', startedAt: 1 }));
    fs.utimesSync(file, stamp, stamp);
  };
  m.hook(AUTO, 'c1');
  put('one');
  await m.shows(AUTO, 'one');
  put('two');   // same size, same time: a reader that opens the file every time would show it
  await m.shows(AUTO, 'one');
  fs.utimesSync(file, stamp, new Date());
  await m.shows(AUTO, 'two');
});

test('a ledger that cannot be written keeps titles working and is written later', async () => {
  const m = machine();
  m.hook('work', 'c1');
  const tmp = `${path.join(m.home, 'agent-bindings.json')}.${process.pid}.tmp`;
  fs.mkdirSync(tmp);
  m.claude({ conversation: 'c1', name: 'foo', source: 'user' });
  const { lines } = await logged(() => m.shows('work', 'work', 'foo'));
  assert.deepEqual(lines, ['[agent-titles] agent-bindings.json: EISDIR']);
  m.claude({ conversation: 'c1', name: 'bar', source: 'user' });
  await logged(() => m.shows('work', 'bar'));
  fs.rmdirSync(tmp);
  m.ledger.flushSeenAt();
  m.restart();
  await m.shows('work', 'bar');
});

// ── The other three agents ───────────────────────────────────

test('Codex: the last complete line of the index names the conversation, as a generated title', async () => {
  const m = machine();
  const index = path.join(m.home, '.codex', 'session_index.jsonl');
  const line = (id: string, name: string) => `${JSON.stringify({ id, thread_name: name, updated_at: '2026-12-25T00:00:00Z' })}\n`;
  m.hook('work', 't1', { agent: 'codex' });
  m.hook('new-codex-1', 't2', { agent: 'codex' });
  assert.deepEqual(await m.row('new-codex-1'), {}, 'no index yet');
  m.write(index, line('t1', 'Old') + line('t2', '修复登录页') + line('t1', 'New'));
  await m.shows('work', 'work', 'New');
  assert.deepEqual(await m.row('new-codex-1'), { agentTitle: '修复登录页', title: '修复登录页', titleSource: 'auto' });
  const next = line('t2', 'Login page');
  fs.appendFileSync(index, next.slice(0, 20));
  await m.shows('new-codex-1', '修复登录页');
  fs.appendFileSync(index, next.slice(20));
  await m.shows('new-codex-1', 'Login page');
  fs.appendFileSync(index, 'damaged\n' + line('t2', 'After the damage'));
  assert.equal((await logged(() => m.shows('new-codex-1', 'After the damage'))).lines.length, 1);
});

test('OpenCode: titles come from the database, without default titles and child sessions', async () => {
  const m = machine();
  const file = path.join(m.home, '.local', 'share', 'opencode', 'opencode.db');
  const id = 'new-opencode-1';
  m.hook(id, 'ses_1', { agent: 'opencode' });
  assert.deepEqual(await m.row(id), {}, 'no database yet');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT NOT NULL)');
  const insert = db.prepare('INSERT INTO session VALUES (?, ?, ?)');
  insert.run('ses_1', null, 'New session - 2026-12-25T08:00:00.000Z');
  insert.run('ses_2', 'ses_1', 'Explore the code');
  insert.run('ses_3', null, 'Another plan');
  assert.deepEqual(await m.row(id), {});
  db.prepare('UPDATE session SET title = ? WHERE id = ?').run('Login page', 'ses_1');
  assert.deepEqual(await m.row(id), { agentTitle: 'Login page', title: 'Login page', titleSource: 'auto' });
  m.hook('work', 'ses_3', { agent: 'opencode' });
  await m.shows('work', 'work', 'Another plan');   // the database did not change, the conversation is new
  m.hook(id, 'ses_2', { agent: 'opencode' });
  assert.deepEqual(await m.row(id), {});
  db.close();
});

test('OpenCode: a locked database keeps the last title', async () => {
  const m = machine();
  const file = path.join(m.home, '.local', 'share', 'opencode', 'opencode.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT NOT NULL); INSERT INTO session VALUES ('ses_1', NULL, 'Login page')");
  m.hook('new-opencode-1', 'ses_1', { agent: 'opencode' });
  await m.shows('new-opencode-1', 'Login page');
  db.exec("UPDATE session SET title = 'Second'; BEGIN EXCLUSIVE");
  const { lines } = await logged(() => m.shows('new-opencode-1', 'Login page'));
  assert.equal(lines.length, 1);
  db.exec('COMMIT');
  await m.shows('new-opencode-1', 'Second');
  db.close();
});

test('agy: the title is the first field of the annotation, in UTF-8', async () => {
  const m = machine();
  const file = path.join(m.home, '.gemini', 'antigravity-cli', 'annotations', 'a1.pbtxt');
  m.hook('new-agy-1', 'a1', { agent: 'agy' });
  assert.deepEqual(await m.row('new-agy-1'), {});
  m.write(file, 'title:"修复 \\"登录\\" 页"');
  assert.deepEqual(await m.row('new-agy-1'), { agentTitle: '修复 "登录" 页', title: '修复 "登录" 页', titleSource: 'auto' });
  m.write(file, 'title: "Login" last_user_view_time:{seconds:1798095242 nanos:310576000} marked_as_unread:false');
  await m.shows('new-agy-1', 'Login');
  m.write(file, 'marked_as_unread:false');
  assert.deepEqual(await m.row('new-agy-1'), {});
});

test('another agent in the same terminal: the old title goes, the choice stays', async () => {
  const m = await showingFoo();
  await m.choose('work', 'hare');
  m.write(path.join(m.home, '.codex', 'session_index.jsonl'), '{"id":"t1","thread_name":"Codex plan"}\n');
  m.hook('work', 't1', { agent: 'codex' });
  await m.shows('work', 'work', 'Codex plan');
  assert.deepEqual(noted(m, 'work'), { conversationId: 't1', knownName: null, choice: 'hare' });
});

test('a moved session (migratedTo) no longer reports a title', async () => {
  const m = await showingFoo();
  m.ledger.markMigrated('work', { machineId: 'laptop-a', migrationId: 'm1' });
  assert.deepEqual(await m.row('work'), {});
});

// ── Cleaning ─────────────────────────────────────────────────

test('cleanTitle gives one visible line of at most 80 characters', async () => {
  assert.equal(cleanTitle('  a\tb\r\nc\u2028d\u2029e  '), 'a b c d e');
  assert.equal(cleanTitle('\u202egpj.\u200bexe\ufeff \u001b[31mred'), 'gpj.exe [31mred');
  assert.equal(cleanTitle('x\ud800y'), 'xy');
  assert.equal(cleanTitle('\u{1f469}\u200d\u{1f4bb} می\u200cخواهم'), '\u{1f469}\u200d\u{1f4bb} می\u200cخواهم');
  for (const blank of ['\u200b\u0000 \u200d', '\u3164', '\u115f\u1160', '\u2800 \u2800', '\ufe0f', '\u034f', '\u0301', '\uffa0\u180b']) {
    assert.equal(cleanTitle(blank), '', JSON.stringify(blank));
  }
  assert.equal(cleanTitle('a' + '\u0301'.repeat(200) + 'b'), 'a' + '\u0301'.repeat(4) + 'b');
  assert.equal(cleanTitle(('\u3164'.repeat(4) + ' ').repeat(40) + 'hidden'), '');
  for (const kept of ['\u2764\ufe0f\u200d\u{1f525}', 'Việt ệ', 'สวัสดีที่นี่', 'क्षत्रिय', '1\ufe0f\u20e3']) assert.equal(cleanTitle(kept), kept);
  assert.equal(cleanTitle('字'.repeat(50_000)), '字'.repeat(80));
  assert.equal([...cleanTitle('😀'.repeat(200))].length, 80);
  const m = machine();
  m.hook(AUTO, 'c1');
  m.claude({ conversation: 'c1', name: ' \u200b\n', source: 'user' });
  assert.deepEqual(await m.row(AUTO), {});
});
