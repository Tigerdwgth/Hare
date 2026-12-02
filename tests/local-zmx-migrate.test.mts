import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { createIsolatedTmux, migrationEnv, relayAccounts } from './helpers/legacy.mts';
import type { BrowserSocket, MigrationMachine, MigrationRelay } from './helpers/legacy.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';

const probe = createIsolatedTmux('hlm-');
probe?.kill();
const skip = !probe ? 'tmux unavailable' : zmxSkipReason();
const { createMachine, createRelay, run, CLI, FIXTURE } = migrationEnv();
const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-local-')));
const machineId = 'workbox';
let machine: MigrationMachine;
let zmx: IsolatedZmx;
let relay: MigrationRelay;
let alice: BrowserSocket;
let bob: BrowserSocket;
let launch: string;

async function until<T>(predicate: () => T, description: string): Promise<NonNullable<T>> {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timeout waiting for ${description}\n${machine.daemonLog().slice(-2000)}`);
}

function visible(browser: BrowserSocket, id: string) {
  const list = browser.msgs.findLast(m => m.type === 'active_sessions' && m.machineId === machineId);
  return list?.sessions?.filter(row => row.sessionId === id) ?? [];
}

function tmux(...args: string[]) {
  const result = machine.tmux.tmux(args, { env: machine.env() });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function agentPid(name: string) {
  const shell = tmux('display-message', '-p', '-t', '=' + name + ':', '#{pane_pid}');
  const pid = Number(execFileSync('ps', ['-p', shell, '-o', 'tpgid='], { encoding: 'utf8' }).trim());
  assert.ok(pid > 0 && String(pid) !== shell, 'line-agent has its own foreground group');
  return pid;
}

interface Plan {
  name: string;
  kind: string;
  status: string;
  code?: string;
  reason?: string;
  sources?: string[];
  conversationId?: string;
}

async function migrate(args: string[], expectedExit = 0): Promise<Plan[]> {
  const result = await run(process.execPath, [CLI, 'sessions', 'migrate-to-zmx', ...args], { env: machine.env() });
  assert.equal(result.status, expectedExit, result.stderr + result.stdout);
  return JSON.parse(result.stdout).sessions;
}

function row(plans: Plan[], name: string) {
  const matching = plans.filter(p => p.name === name);
  assert.equal(matching.length, 1, JSON.stringify(plans));
  return matching[0];
}

function ledger() {
  return JSON.parse(fs.readFileSync(path.join(machine.hare, 'agent-bindings.json'), 'utf8'));
}

function hookSince(browser: BrowserSocket, start: number, name: string, event: string) {
  return browser.msgs.slice(start).find(m => m.type === 'hook_event' && m.tmuxSession === name && m.hookEvent === event);
}

async function conversation(name: string, owner: BrowserSocket) {
  const dir = fs.mkdtempSync(path.join(machine.work, 'conversation-'));
  const opened = owner.msgs.length;
  machine.session(name, { cwd: dir, typed: 'claude' });
  const id = name.slice(3);
  // The idle list can arrive before the startup Stop. Consume that Stop before
  // typing so only the saved turn can satisfy the next wait.
  const conv = await until(() => hookSince(owner, opened, name, 'Stop')?.sessionId, name + ' startup Stop');
  const secret = randomUUID().replaceAll('-', '');
  const prompt = `暗号是 ${secret}`;
  const start = owner.msgs.length;
  machine.type(name, prompt);
  await until(() => machine.agentLog().some(log => log.prompt === prompt), name + ' saved prompt');
  await until(() => hookSince(owner, start, name, 'Stop')?.sessionId === conv
    && visible(owner, id).some(s => s.phase === 'idle' && s.conversationId === conv), name + ' finished turn');
  return { conv, secret, dir };
}

before(async () => {
  if (skip) return;
  process.env.DB_PATH = path.join(data, 'users.db');
  process.env.JWT_SECRET = 'migration-e2e-secret';
  const { auth, owners, machineTokens } = relayAccounts();
  await auth.createUser('alice', 'alice-pass');
  await auth.createUser('bob', 'bob-pass');
  await owners.init();
  await machineTokens.init();
  const { machineToken } = machineTokens.redeemInvite(machineTokens.createInvite({ machineId }).code);
  machineTokens.setDefaultOwner(machineId, 'alice');
  owners.setOwner(machineId, 'dialog', 'bob');
  relay = createRelay({ dataDir: data });
  await relay.start();
  zmx = createIsolatedZmx('hlz-')!;
  const bin = path.join(data, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(zmx.real, path.join(bin, 'zmx'));
  machine = createMachine({
    name: machineId, root: path.join(data, 'machine'), relay, token: machineToken,
    extraEnv: { HARE_ZMX_DIR: zmx.dir, HARE_ZMX_GUARD: '1', LINE_AGENT_COMPOSER: '1', ZMX_DIR: undefined,
      ZMX_SESSION: undefined, ZMX_SESSION_PREFIX: undefined, SHELL: '/bin/sh', BASH_ENV: undefined, ENV: undefined },
    extraPath: [bin],
  })!;
  // A real script entry point gives ps the client name, just as a Node-installed agent would.
  // Keep line-agent.js in its repository directory for its relative imports.
  const entry = path.join(machine.agbin, 'claude');
  const client = path.join(bin, 'claude');
  fs.symlinkSync(FIXTURE, client);
  launch = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(client)} "$@"\n`;
  fs.writeFileSync(entry, launch);
  fs.writeFileSync(path.join(machine.home, '.profile'), `export PATH=${JSON.stringify(machine.env().PATH)}\n`);
  const shell = await run('/bin/sh', ['-lc', 'command -v claude'], { env: machine.env() });
  assert.equal(shell.stdout.trim(), entry);
  await machine.startTmux();
  alice = await relay.browser('alice', 'alice-pass');
  bob = await relay.browser('bob', 'bob-pass');
  await machine.startDaemon();
  await until(() => visible(alice, 'keep').length, 'machine registration');
});

after(async () => {
  bob?.close();
  alice?.close();
  await machine?.cleanup();
  zmx?.kill();
  await relay?.kill('SIGTERM');
  fs.rmSync(data, { recursive: true, force: true });
});

test('local migrate-to-zmx resumes the saved conversation, preserves its owner and is idempotent', { skip }, async () => {
  const name = 'cc-dialog';
  const { conv, secret, dir } = await conversation(name, bob);
  assert.equal(visible(alice, 'dialog')[0].owner, 'bob');
  const previousPid = agentPid(name);
  const planned = row(await migrate(['--dry-run']), name);
  assert.deepEqual([planned.kind, planned.status, planned.conversationId], ['agent', 'planned', conv], JSON.stringify(planned));
  assert.ok(planned.sources?.length);
  assert.deepEqual(zmx.names(), []);
  assert.ok(machine.sessions().includes(name));
  assert.equal(ledger().sessions[name].conversationId, conv);

  const result = await migrate(['--session', name]);
  assert.equal(result.length, 1);
  assert.equal(row(result, name).status, 'migrated');
  await until(() => visible(bob, 'dialog').some(s => s.backend === 'zmx' && s.conversationId === conv), 'Bob sees resumed conversation');
  assert.equal(visible(bob, 'dialog').length, 1);
  assert.equal(visible(alice, 'dialog')[0].owner, 'bob');
  assert.ok(!machine.sessions().includes(name));
  assert.throws(() => process.kill(previousPid, 0), { code: 'ESRCH' });
  assert.equal(ledger().sessions[name], undefined);
  assert.equal(ledger().zmxSessions[name].conversationId, conv);
  assert.equal(ledger().zmxSessions[name].tmuxPane, 'zmx:' + name);
  assert.ok(machine.agentLog().some(e => e.resumedFrom && e.cwd === dir && e.historyTurns === 1));
  zmx.type(name, '暗号是什么');
  await until(() => machine.agentLog().some(e => e.answer === `暗号是 ${secret}`), 'new agent answers from old history');

  const rerun = row(await migrate(['--session', name]), name);
  assert.deepEqual([rerun.status, rerun.code], ['skipped', 'already_zmx']);
  assert.equal(machine.agentLog().filter(e => e.resumedFrom).length, 1);

  // An old resurrect layout can bring back a same-name shell. The relay
  // must continue to show its owner the terminal with the verified agent.
  machine.session(name);
  try {
    const located = await run(process.execPath, ['-e',
      'process.stdout.write(require("./lib/terminal/index.mts").locate("dialog").backend)'], { env: machine.env() });
    assert.equal(located.status, 0, located.stderr);
    assert.equal(located.stdout, 'zmx');
  } finally {
    tmux('kill-session', '-t', '=' + name);
  }
});

for (const agent of ['codex', 'opencode']) {
  test(`local migrate-to-zmx verifies ${agent} from saved turns rendered without a startup hook`, { skip }, async t => {
    const bin = path.join(data, 'bin', agent);
    const shim = path.join(machine.agbin, agent);
    fs.symlinkSync(FIXTURE, bin);
    const original = fs.readFileSync(shim, 'utf8');
    if (agent === 'opencode' && !original.includes('export|import|session')) return t.skip('OpenCode data CLI unavailable');
    t.after(() => fs.writeFileSync(shim, original));
    // Keep the real OpenCode import/export commands in the machine fixture.
    const entry = original.replace(/^LINE_AGENT_AS=.*$/m,
      `LINE_AGENT_AS=${agent} LINE_AGENT_REPLAY_HISTORY=1 exec ${JSON.stringify(process.execPath)} ${JSON.stringify(bin)} "$@"`);
    assert.notEqual(entry, original);
    fs.writeFileSync(shim, entry);
    const name = 'cc-' + agent;
    const dir = fs.mkdtempSync(path.join(machine.work, 'saved-'));
    const secret = agent === 'opencode' ? 'WV28K' : randomUUID().replaceAll('-', '');
    let launch = agent;
    if (agent === 'opencode') {
      const fixture = path.join(import.meta.dirname, 'fixtures', 'migration', 'opencode-export.json');
      const imported = await run(shim, ['import', fixture], { env: machine.env() });
      assert.equal(imported.status, 0, imported.stderr);
      launch += ' --session ' + JSON.parse(fs.readFileSync(fixture, 'utf8')).info.id;
    }
    machine.session(name, { cwd: dir, typed: launch });
    const prompt = agent === 'opencode' ? '暗号是什么' : '暗号是 ' + secret;
    await until(() => machine.tmux.capture(machine.tmux.paneOf(name)).includes('line-agent 就绪'), agent + ' listening');
    if (agent === 'codex') {
      await until(() => alice.msgs.some(m => m.type === 'hook_event' && m.tmuxSession === name && m.hookEvent === 'Stop'),
        'Codex initial idle event');
    }
    const start = alice.msgs.length;
    machine.type(name, prompt);
    await until(() => alice.msgs.slice(start).some(m => m.type === 'hook_event' && m.tmuxSession === name && m.hookEvent === 'Stop'), agent + ' source stopped');
    const conv = ledger().sessions[name].conversationId;
    // The last Hare hook still says idle. A new native turn is already on disk.
    let finishTurn: () => void;
    if (agent === 'codex') {
      const store = path.join(machine.home, '.codex', 'sessions');
      const rollout = fs.readdirSync(store, { recursive: true, encoding: 'utf8' }).find(f => f.endsWith('-' + conv + '.jsonl'));
      assert.ok(rollout);
      const turn = randomUUID();
      const append = (type: string) => fs.appendFileSync(path.join(store, rollout),
        JSON.stringify({ type: 'event_msg', payload: { type, turn_id: turn }, timestamp: new Date().toISOString() }) + '\n');
      append('task_started');
      finishTurn = () => append('turn_aborted');
    } else {
      const db = new DatabaseSync(path.join(machine.home, '.local/share/opencode/opencode.db'));
      const assistant = db.prepare("SELECT id,data FROM message WHERE session_id=? AND json_extract(data,'$.role')='assistant' ORDER BY id DESC LIMIT 1").get(conv)!;
      const update = db.prepare('UPDATE message SET data=? WHERE id=?');
      const message = JSON.parse(String(assistant.data));
      delete message.time.completed;
      delete message.finish;
      update.run(JSON.stringify(message), assistant.id);
      finishTurn = () => { update.run(assistant.data, assistant.id); db.close(); };
    }
    try {
      const busy = row(await migrate(['--dry-run', '--session', name]), name);
      assert.deepEqual([busy.status, busy.code], ['skipped', 'HARE_MIGRATION_BUSY'], JSON.stringify(busy));
    } finally { finishTurn(); }
    const plan = row(await migrate(['--dry-run', '--session', name]), name);
    assert.equal(plan.status, 'planned', JSON.stringify(plan));
    assert.ok(plan.sources?.includes(agent + ' session record'));
    const result = row(await migrate(['--session', name]), name);
    assert.equal(result.status, 'migrated', JSON.stringify(result));
    assert.ok(!machine.sessions().includes(name));
    assert.equal(ledger().zmxSessions[name].conversationId, conv);
    const count = machine.agentLog().length;
    zmx.type(name, '暗号是什么');
    await until(() => machine.agentLog().slice(count).some(e => e.answer === '暗号是 ' + secret), agent + ' answers from saved turns');
  });
}

test('local migrate-to-zmx skips running agents, foreground services and multi-pane layouts', { skip }, async () => {
  const { conv, dir } = await conversation('cc-busy', alice);
  const start = alice.msgs.length;
  await machine.hook('cc-busy', 'UserPromptSubmit', conv, { hare_agent: 'claude', cwd: dir, prompt: 'working' });
  await until(() => hookSince(alice, start, 'cc-busy', 'UserPromptSubmit')?.sessionId === conv
    && visible(alice, 'busy')[0]?.phase === 'running', 'busy agent');
  machine.session('cc-service', { command: 'exec sleep 600' });
  machine.session('cc-layout');
  tmux('split-window', '-d', '-t', '=cc-layout:');
  const sourcePids = tmux('list-panes', '-a', '-F', '#{session_name}:#{pane_pid}');
  const plans = await migrate(['--dry-run']);
  for (const [name, code] of [
    ['cc-busy', 'HARE_MIGRATION_BUSY'], ['cc-service', 'HARE_MIGRATION_PROCESS'], ['cc-layout', 'HARE_MIGRATION_LAYOUT'],
  ]) {
    assert.equal(row(plans, name).code, code);
    assert.equal(row(await migrate(['--session', name]), name).status, 'skipped');
    assert.ok(!zmx.names().includes(name));
  }
  assert.equal(tmux('list-panes', '-a', '-F', '#{session_name}:#{pane_pid}'), sourcePids);
});

test('local migrate-to-zmx rolls back a live replacement that started an empty conversation', { skip }, async () => {
  const name = 'cc-rollback';
  const { conv, secret } = await conversation(name, alice);
  const pane = machine.tmux.paneOf(name);
  const original = tmux('display-message', '-p', '-t', pane, '#{pane_pid}:#{pane_tty}');
  const previousPid = agentPid(name);
  const entry = path.join(machine.agbin, 'claude');
  // This launcher really starts another line-agent, but discards --resume and its ID.
  // Keep the foreground process alive so an implementation that checks only liveness will fail.
  const fresh = path.join(data, 'fresh', 'claude');
  fs.mkdirSync(path.dirname(fresh));
  fs.symlinkSync(FIXTURE, fresh);
  fs.writeFileSync(entry, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fresh)}\n`, { mode: 0o755 });
  try {
    const failed = row(await migrate(['--session', name], 1), name);
    assert.equal(failed.status, 'failed');
    assert.ok(failed.code);
  } finally {
    fs.writeFileSync(entry, launch);
  }
  assert.equal(tmux('display-message', '-p', '-t', pane, '#{pane_pid}:#{pane_tty}'), original);
  assert.equal(agentPid(name), previousPid);
  assert.ok(!zmx.names().includes(name));
  assert.equal(ledger().zmxSessions[name], undefined);
  assert.equal(ledger().sessions[name].conversationId, conv);
  machine.type(name, '暗号是什么');
  await until(() => machine.agentLog().some(e => e.answer === `暗号是 ${secret}`), 'old process still has original conversation');
});

test('local migrate-to-zmx preserves shell working directory and session environment', { skip }, async () => {
  const name = 'cc-shell';
  const dir = fs.mkdtempSync(path.join(machine.work, 'shell-'));
  const value = 'two words = one value';
  tmux('new-session', '-d', '-s', name, '-c', dir, '-e', 'PROJECT_SETTING=' + value);
  const planned = row(await migrate(['--dry-run', '--session', name]), name);
  assert.deepEqual([planned.kind, planned.status], ['shell', 'planned']);
  assert.equal(row(await migrate(['--session', name]), name).status, 'migrated');
  zmx.type(name, 'printf "%s\\n" "$PWD" "$PROJECT_SETTING" > ./state');
  const saved = path.join(dir, 'state');
  await until(() => fs.existsSync(saved) && fs.statSync(saved).size, 'shell writes cwd and environment');
  assert.equal(fs.readFileSync(saved, 'utf8'), `${dir}\n${value}\n`);
  assert.ok(!machine.sessions().includes(name));
});

test('local migrate-to-zmx rolls back when tmux accepts the close but keeps the source', { skip }, async t => {
  const name = 'workbox-kept';
  const pane = machine.session(name, { command: 'exec /bin/bash --noprofile --norc -i' });
  // tmux expands user-configured command aliases inside if-shell.
  tmux('set-option', '-s', 'command-alias[200]', 'kill-session=has-session');
  t.after(() => tmux('set-option', '-su', 'command-alias[200]'));
  const result = row(await migrate(['--session', name], 1), name);
  assert.deepEqual([result.status, result.code], ['failed', 'tmux_source_still_present']);
  assert.equal(machine.tmux.paneOf(name), pane);
  assert.ok(!zmx.names().includes(name));
  assert.ok(!fs.existsSync(path.join(machine.hare, 'tmux-zmx-migration.json')));
});

test('Claude suggestion survives cutover checks while a draft entered at close keeps its source', { skip }, async () => {
  const name = 'cc-workbox';
  const { conv } = await conversation(name, alice);
  const pane = machine.tmux.paneOf(name);
  const tty = tmux('display-message', '-p', '-t', pane, '#{pane_tty}');
  tmux('resize-window', '-t', pane, '-x', '240', '-y', '24');
  const suggestion = fs.readFileSync(new URL('./fixtures/migration/claude-suggestion-monitor.ansi', import.meta.url), 'utf8');
  const compacting = fs.readFileSync(new URL('./fixtures/migration/claude-compacting.ansi', import.meta.url), 'utf8');
  // A transcript can mention the same shortcut as the footer.
  const idle = 'esc to interrupt\n\n' + suggestion;
  const replay = (screen: string) => fs.writeFileSync(tty, '\x1b[2J\x1b[H' + screen.replaceAll('\n', '\r\n') + '\x1b[4;3H');
  replay(idle);
  const plan = row(await migrate(['--dry-run', '--session', name]), name);
  assert.equal(plan.status, 'planned', JSON.stringify(plan));

  // Preserve both a newly typed draft with the cursor back at Home and a turn
  // that started after our last inspection, with the cursor in the same spot.
  const draft = idle.replace('\x1b[2m把结果整理成表格', '把结果整理成表格').replace(' · ← 1 agent · ↓ to manage', '');
  const busy = compacting.replace('\n\n', '\nesc to interrupt\n');
  for (const changed of [draft, busy]) {
    replay(idle);
    tmux('set-option', '-s', 'command-alias[200]', 'if-shell=wait-for -S close-ready ; wait-for allow-close ; if-shell');
    const closing = migrate(['--session', name]);
    try {
      await promisify(execFile)(machine.tmux.real, ['-S', machine.tmux.sock, '-f', '/dev/null', 'wait-for', 'close-ready'],
        { env: machine.env(), timeout: 30_000 });
      replay(changed);
      await until(() => !tmux('capture-pane', '-p', '-t', pane).includes('← 1 agent'), 'source redraw');
    } finally {
      tmux('wait-for', '-S', 'allow-close');
      tmux('set-option', '-su', 'command-alias[200]');
    }
    assert.equal(row(await closing, name).code, 'HARE_MIGRATION_PROMPT_CHANGED');
    assert.equal(machine.tmux.paneOf(name), pane);
    assert.equal(ledger().sessions[name].conversationId, conv);
    assert.ok(!zmx.names().includes(name));
  }

  replay(idle);
  const migrated = row(await migrate(['--session', name]), name);
  assert.equal(migrated.status, 'migrated', JSON.stringify(migrated));
  assert.ok(!machine.sessions().includes(name));
  assert.equal(ledger().zmxSessions[name].conversationId, conv);
});

test('Claude migrates a blank bypass composer with a parked cursor and keeps a draft entered at close', { skip }, async () => {
  const name = 'cc-laptop-a';
  const { conv } = await conversation(name, alice);
  const pane = machine.tmux.paneOf(name);
  const tty = tmux('display-message', '-p', '-t', pane, '#{pane_tty}');
  const blank = fs.readFileSync(new URL('./fixtures/migration/claude-blank-bypass-80.ansi', import.meta.url), 'utf8');
  const replay = (screen: string) => fs.writeFileSync(tty, '\x1b[2J\x1b[H' + screen.replaceAll('\n', '\r\n') + '\x1b[10;1H');
  tmux('resize-window', '-t', pane, '-x', '80', '-y', '24');
  replay(blank);
  const plan = row(await migrate(['--dry-run', '--session', name]), name);
  assert.equal(plan.status, 'planned', JSON.stringify(plan));

  const changed = blank.replace('❯\u00a0', '❯\u00a0draft');
  // capture-pane trims a typed trailing space. Claude removes the native
  // agent shortcut on input, giving the cutover check independent evidence.
  const space = blank.replace('❯\u00a0', '❯\u00a0 ').replace(/(cycle\)).*$/mu, '$1\x1b[39m');
  for (const draft of [changed, space]) {
    replay(blank);
    tmux('set-option', '-s', 'command-alias[200]', 'if-shell=wait-for -S close-ready ; wait-for allow-close ; if-shell');
    const closing = migrate(['--session', name]);
    try {
      await promisify(execFile)(machine.tmux.real, ['-S', machine.tmux.sock, '-f', '/dev/null', 'wait-for', 'close-ready'],
        { env: machine.env(), timeout: 30_000 });
      replay(draft);
      await until(() => {
        const screen = tmux('capture-pane', '-p', '-t', pane);
        return draft === changed ? screen.includes('❯\u00a0draft') : !screen.includes('← 6 agents');
      }, 'draft redraw');
    } finally {
      tmux('wait-for', '-S', 'allow-close');
      tmux('set-option', '-su', 'command-alias[200]');
    }
    assert.equal(row(await closing, name).code, 'HARE_MIGRATION_PROMPT_CHANGED');
    assert.equal(machine.tmux.paneOf(name), pane);
    assert.equal(ledger().sessions[name].conversationId, conv);
    assert.ok(!zmx.names().includes(name));
  }

  replay(blank);
  const result = row(await migrate(['--session', name]), name);
  assert.equal(result.status, 'migrated', JSON.stringify(result));
  assert.ok(!machine.sessions().includes(name));
  assert.equal(ledger().zmxSessions[name].conversationId, conv);
});

test('local migrate-to-zmx preserves a same-name tmux replacement and reports the collision', { skip }, async t => {
  const name = 'workbox-recreated';
  const pane = machine.session(name, { command: 'exec /bin/bash --noprofile --norc -i' });
  tmux('set-hook', '-g', 'session-closed', 'new-session -d -s ' + name);
  t.after(() => tmux('set-hook', '-gu', 'session-closed'));
  const result = row(await migrate(['--session', name], 1), name);
  assert.deepEqual([result.status, result.code], ['failed', 'tmux_source_replaced']);
  assert.ok(machine.sessions().includes(name));
  assert.notEqual(machine.tmux.paneOf(name), pane);
  assert.ok(zmx.names().includes(name));
  assert.ok(!fs.existsSync(path.join(machine.hare, 'tmux-zmx-migration.json')));
});

test('a resumed agent that exits into a different program cannot replace the source', { skip }, async () => {
  const name = 'cc-exited';
  const { conv, secret } = await conversation(name, alice);
  const pid = agentPid(name);
  const entry = path.join(machine.agbin, 'claude');
  const fixture = path.join(data, 'bin', 'claude');
  // Let the real fixture read its transcript and emit SessionStart. The
  // queued Ctrl-C then exits it, while the terminal stays alive in sleep.
  fs.writeFileSync(entry, `#!/bin/sh\nprintf '\\003' | ${JSON.stringify(process.execPath)} ${JSON.stringify(fixture)} "$@"\nexec sleep 600\n`);
  try {
    const failed = row(await migrate(['--session', name], 1), name);
    assert.equal(failed.code, 'zmx_resume_exited');
    assert.equal(agentPid(name), pid);
    assert.equal(ledger().sessions[name].conversationId, conv);
    assert.ok(!zmx.names().includes(name));
    machine.type(name, '暗号是什么');
    await until(() => machine.agentLog().some(e => e.answer === `暗号是 ${secret}`), 'original agent still answers');
  } finally {
    fs.writeFileSync(entry, launch);
  }
});
