// tests/zmx-restore.test.mts
// zmx 会话的重启恢复（lib/terminal/zmx-restore.mts，docs/terminal-backends.md「重启恢复」）。
//
// 前半是 planRecovery 的判定表（纯函数，输入就是台账条目、还活着的会话、开机标识）——「标记于上一次开机」这一格
// 没法在测试里真的重启机器，只能在这里按输入覆盖。
// 后半是端到端，全部真组件：真 relay + 真 daemon（helpers/daemon-rig.mts）、私有 zmx socket 目录、Dashboard 建的会话、
// 真 hooks/status.js 记台账。「机器重启」= 停掉 daemon，按 PID 结束（SIGKILL）会话的 zmx 守护进程 / `zmx kill`，再起 daemon。
// 接回对话用的 agent 是 tests/fixtures/line-agent.js，恢复命令模板写成它的绝对路径（config.json 的 agentRestore.commands），
// 不靠 PATH 去找名叫 claude 的程序 —— 登录 shell 会把机器上真的 claude 排在前面。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { EnvPatch, IsolatedZmx } from './helpers/isolated-zmx.mts';
import { createDaemonRig, sleep, until } from './helpers/daemon-rig.mts';
import { stopChild } from './helpers/stop-child.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { planRecovery } from '../lib/terminal/zmx-restore.mts';
import { buildInfo } from '../lib/version-info.mts';
import type { BindingEntry } from '../lib/terminal/zmx-restore.mts';

const MACHINE = 'zmx-restore';
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'line-agent.js');
const skip = zmxSkipReason();
const zmxIso = (skip ? null : createIsolatedZmx('hzr-')) as IsolatedZmx;
let rig: DaemonRig;
let argvLog = '';

// ── planRecovery 的判定表 ─────────────────────────────────

const BOOT = 'boot-now';
const entry = (over: Partial<BindingEntry> = {}): BindingEntry => ({
  agent: 'claude', conversationId: 'conv-1', cwd: '/w', tmuxPane: 'zmx:cc-a', seenAt: 1, ...over,
});

test('planRecovery：会话没了、没被看着结束、上一次开机时标记的 → 建回；这次开机里标记的、人退出的、迁走的、同名已在的 → 不建', () => {
  const plan = planRecovery({
    bindings: {
      'cc-alive': entry({ tmuxPane: 'zmx:cc-alive' }),
      'cc-lost': entry({ tmuxPane: 'zmx:cc-lost', conversationId: 'conv-lost', seenAt: 5 }),
      'cc-lastboot': entry({ tmuxPane: 'zmx:cc-lastboot', conversationId: 'conv-lb', zmxGoneAt: 9, zmxGoneBoot: 'boot-before' }),
      'cc-closed': entry({ tmuxPane: 'zmx:cc-closed', conversationId: 'conv-c', zmxGoneAt: 9, zmxGoneBoot: BOOT }),
      'cc-ended': entry({ tmuxPane: 'zmx:cc-ended', conversationId: 'conv-e', endedAt: 3 }),
      'cc-moved': entry({ tmuxPane: 'zmx:cc-moved', conversationId: 'conv-m', migratedTo: { machineId: 'b', migrationId: 'm1' } }),
      'cc-taken': entry({ tmuxPane: 'zmx:cc-taken', conversationId: 'conv-t' }),
      'cc-bad': entry({ tmuxPane: 'zmx:cc-bad', conversationId: 'has space' }),
      'cc-agy': entry({ tmuxPane: 'zmx:cc-agy', conversationId: 'conv-agy', agent: 'agy' }),
      '改过名': entry({ tmuxPane: 'zmx:cc-orig', conversationId: 'conv-r' }),
    },
    alive: new Set(['cc-alive']),
    bootId: BOOT,
    sessionExists: (name) => name === 'cc-taken',
  });
  const by = Object.fromEntries(plan.map((p) => [p.name, p]));
  assert.equal(plan[0]?.name, 'cc-lost', '新的在前');
  assert.deepEqual(plan.filter((p) => p.action === 'recreate').map((p) => [p.name, p.real]).sort(),
    [['cc-lastboot', 'cc-lastboot'], ['cc-lost', 'cc-lost'], ['改过名', 'cc-orig']], '原 zmx 会话保留 socket 名');
  assert.match(by['cc-alive']?.reason || '', /会话还在/);
  assert.match(by['cc-closed']?.reason || '', /这次开机里结束的/);
  assert.match(by['cc-ended']?.reason || '', /主动退出/);
  assert.match(by['cc-moved']?.reason || '', /已迁移到 b/);
  assert.match(by['cc-taken']?.reason || '', /同名会话/);
  assert.match(by['cc-bad']?.reason || '', /不完整/);
  assert.match(by['cc-agy']?.reason || '', /agy 没有会话结束事件/);
});

// ── 端到端 ────────────────────────────────────────────────

interface ArgvEntry {
  pid: number;
  argv: string[];
  cwd: string;
}

const quote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const agentRestore = { commands: { claude: `${quote(process.execPath)} ${quote(FIXTURE)} --resume {id}` } };
const inZmx = (real: string): EnvPatch => ({ ZMX_SESSION: real, ZMX_DIR: zmxIso.dir });
const zmxHas = (real: string): boolean => zmxIso.names().includes(real);
const resumes = (conv: string): ArgvEntry[] => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean) : [])
  .map((l) => JSON.parse(l) as ArgvEntry).filter((e) => e.argv.includes(conv));
const workdir = (name: string): string => path.join(rig.data, `w-${name}`);
const conversation = (id: string): string => `conv-${process.pid}-${id}`;

function writeTranscript(id: string): string {
  const dir = path.join(rig.home, '.claude', 'projects', 'workbox');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, conversation(id) + '.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'user', sessionId: conversation(id), cwd: workdir(id) }) + '\n');
  return file;
}

/** `zmx list` 给的会话首进程 pid。 */
function rootPid(real: string): number {
  const line = (zmxIso.zmx(['list']).stdout || '').split('\n').find((l) => l.replace(/^(?:→ | {2})/, '').startsWith(`name=${real}\t`)) || '';
  return Number(/\tpid=(\d+)/.exec(line)?.[1]) || 0;
}

/** 像断电 / 被系统杀那样结束会话：按 PID 给会话的 zmx 守护进程（首进程的父进程，核对过它就是 zmx）发 SIGKILL。 */
async function killDaemonOf(real: string): Promise<void> {
  const child = rootPid(real);
  assert.ok(child > 0, `${real} 在 zmx list 里`);
  const ps = (args: string[]): string => (spawnSync('ps', args, { encoding: 'utf8' }).stdout || '').trim();
  const daemonPid = Number(ps(['-o', 'ppid=', '-p', String(child)]));
  assert.equal(path.basename(ps(['-o', 'comm=', '-p', String(daemonPid)])), 'zmx', '要杀的确实是这个会话的 zmx 守护进程');
  process.kill(daemonPid, 'SIGKILL');
  await until(() => !zmxHas(real), `${real} 的守护进程没了`);
  // 守护进程一死 PTY 主端关闭，会话里的 shell 收到 SIGHUP 退出；没退的按 PID 收掉（是本测试起的进程）
  await sleep(300);
  try { process.kill(child, 'SIGKILL'); } catch { /* 已经退出 */ }
}

/** Dashboard 建一个会话，里面的 agent 报一轮 hook，台账记下它。 */
async function dashboardSession(id: string): Promise<void> {
  fs.mkdirSync(workdir(id), { recursive: true });
  rig.toRelay({ type: 'open_terminal', create: true, sessionId: id, cols: 100, rows: 30, command: ['/bin/sh'], cwd: workdir(id) });
  await until(() => rig.sessionOf(id)?.backend === 'zmx', `${id} 建在 zmx 里`);
  const name = `cc-${id}`;
  const input = { session_id: conversation(id), cwd: workdir(id), transcript_path: writeTranscript(id) };
  rig.hookFrom(inZmx(name), { ...input, hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
  rig.hookFrom(inZmx(name), { ...input, hook_event_name: 'Stop' });
  await until(() => rig.bindings()[name]?.conversationId === conversation(id), `台账记下 ${name}`);
}

before(async () => {
  if (skip) return;
  rig = await createDaemonRig({
    machine: MACHINE, prefix: 'vzr-data-', zmx: zmxIso,
    owned: ['rebuilt', 'keep', 'keep2', 'closed', 'closedlate', 'stopped', 'ended', '恢复-测试', 'waiting', 'closedwhilewaiting', 'slow', 'visible', 'good', 'after-bad'],
  });
  argvLog = path.join(rig.data, 'argv.log');
  rig.writeConfig({ agentRestore });
});

after(async () => {
  if (skip) return;
  // 先收 zmx 会话：rig.close() 出错（daemon 停不下来）也不能把本测试的会话留在机器上
  try { await rig?.close(); } finally { zmxIso.kill(); }
});

test('daemon archives an unreadable binding format and registers with the relay', { skip }, async () => {
  const file = path.join(rig.hareHome, 'agent-bindings.json');
  for (const bytes of ['{', '{"version":1,"sessions":[]}', '{"version":3,"sessions":{"work":{}}}']) {
    fs.writeFileSync(file, bytes);
    try {
      await rig.startDaemon();
      const archives = fs.readdirSync(rig.hareHome).filter(name => name.startsWith('agent-bindings.json.bad-'));
      const archive = archives.find(name => fs.readFileSync(path.join(rig.hareHome, name), 'utf8') === bytes);
      assert.ok(archive, 'the original bytes can be recovered');
      assert.ok(rig.logSince().includes(archive), 'startup identifies the archived file');
      await dashboardSession('rebuilt');
      rig.toRelay({ type: 'stop_terminal', sessionId: 'rebuilt' });
      await until(() => !rig.bindings()['cc-rebuilt'], 'the rebuilt binding can be removed');
    } finally {
      await rig.stopDaemon();
    }
  }
});

test('重启恢复：丢了的 zmx 会话按原名、原目录建回并接回 agent 对话；用户关掉的不回来；反复重启不重复建、不重复接', { skip }, async () => {
  const env = { LINE_AGENT_ARGV_LOG: argvLog };
  await rig.startDaemon(env);
  for (const id of ['keep', 'keep2', 'closed', 'closedlate', 'stopped', 'ended']) await dashboardSession(id);
  const report = path.join(workdir('keep'), 'report.md');
  fs.writeFileSync(report, '# Report');
  rig.toRelay({ type: 'show_open', sessionId: 'keep', target: report, requestId: 'remember-report' });
  const opened = await until(() => rig.browser.msgs.find(m => m.requestId === 'remember-report'), '记录文档');
  assert.deepEqual(opened.item?.target, report);
  // 改过名的会话：zmx 名还是 cc-keep2，Hare 会话名换成新名
  rig.toRelay({ type: 'rename_session', sessionId: 'keep2', newName: '恢复 测试' });
  await until(() => rig.bindings()['恢复-测试']?.tmuxPane === 'zmx:cc-keep2', '台账跟到新名');

  // ── daemon 运行中，用户自己结束 / 从 Dashboard 停掉 / agent 被人退出 ──
  assert.equal(zmxIso.zmx(['kill', 'cc-closed']).status, 0);
  rig.toRelay({ type: 'stop_terminal', sessionId: 'stopped' });
  rig.hookFrom(inZmx('cc-ended'), { hook_event_name: 'SessionEnd', session_id: conversation('ended'), cwd: workdir('ended') });
  await until(() => !rig.bindings()['cc-stopped'], 'Dashboard 停掉的：条目当场删除');
  await until(() => rig.bindings()['cc-ended']?.endedAt, '人主动退出的：条目标成结束');
  await until(() => rig.bindings()['cc-closed']?.zmxGoneAt, '用户 zmx kill 的：先打上标记');
  await until(() => !rig.bindings()['cc-closed'], '隔 10 秒仍不在：确认是用户关的，条目删除', 30000);
  // 用户关掉之后、确认之前 daemon 就停了：条目里只有「这次开机里看到它不在了」的标记 —— 重启后同样不能回来
  assert.equal(zmxIso.zmx(['kill', 'cc-closedlate']).status, 0);
  await until(() => rig.bindings()['cc-closedlate']?.zmxGoneAt, 'cc-closedlate 打上标记');
  await rig.stopDaemon();
  assert.ok(rig.bindings()['cc-closedlate']?.zmxGoneAt, '前提：停 daemon 时 cc-closedlate 已标记、未确认');

  // ── 「机器重启」：daemon 停着的时候会话没了 ──
  await killDaemonOf('cc-keep');
  await killDaemonOf('cc-ended');
  assert.equal(zmxIso.zmx(['kill', 'cc-keep2']).status, 0);
  await until(() => !zmxHas('cc-keep2'), 'cc-keep2 结束');

  const file = path.join(rig.hareHome, 'agent-bindings.json');
  const oldLedger = JSON.parse(fs.readFileSync(file, 'utf8'));
  oldLedger.zmxSessions['cc-keep'].cwd = path.join(rig.data, 'missing-dir');
  oldLedger.zmxSessions['恢复-测试'].cwd = path.join(rig.home, '.claude', 'projects');
  fs.writeFileSync(file, JSON.stringify(oldLedger));

  const logFrom = rig.logMark();
  await rig.startDaemon(env);
  await until(() => zmxHas('cc-keep') && zmxHas('cc-keep2'), '丢了的两个会话按原 zmx 名建回来');
  for (const real of ['cc-closed', 'cc-closedlate', 'cc-stopped', 'cc-ended']) assert.equal(zmxHas(real), false, `${real} 不该回来`);
  const keep = await until(() => resumes(conversation('keep'))[0], 'cc-keep 里接回 agent 对话', 30000);
  assert.deepEqual([keep.argv, fs.realpathSync(keep.cwd)], [['--resume', conversation('keep')], workdir('keep')], '原对话、原目录');
  const keep2 = await until(() => resumes(conversation('keep2'))[0], '改过名的会话里接回 agent 对话', 30000);
  assert.deepEqual([keep2.argv, fs.realpathSync(keep2.cwd)], [['--resume', conversation('keep2')], workdir('keep2')]);
  await until(() => rig.sessionOf('keep')?.backend === 'zmx' && rig.sessionOf('恢复-测试')?.backend === 'zmx', '按原名出现在列表里（改过名的是新名）');
  rig.toRelay({ type: 'show_history', sessionId: 'keep', requestId: 'recovered-history' });
  const history = await until(() => rig.browser.msgs.find(m => m.requestId === 'recovered-history'), '恢复后的文档历史');
  assert.deepEqual(history.entries?.map(entry => entry.target), [report]);
  assert.equal(rig.sessionOf('keep2'), undefined, '改名前的名字不会冒出来');
  const log = rig.logSince(logFrom);
  assert.match(log, /已建回 cc-keep（/);
  assert.match(log, /跳过 cc-closedlate.*这次开机里结束的/);
  assert.match(log, /跳过 cc-ended.*主动退出/);
  // 建回来之后，台账条目的窗格 id 对得上、标记被清掉，不会被当成「用户关掉的」摘掉
  await sleep(3000);
  assert.equal(rig.bindings()['cc-keep']?.tmuxPane, 'zmx:cc-keep');
  assert.equal(rig.bindings()['cc-keep']?.zmxGoneAt, undefined);
  assert.equal(rig.bindings()['恢复-测试']?.tmuxPane, 'zmx:cc-keep2');
  assert.equal(rig.bindings()['cc-keep']?.cwd, workdir('keep'));
  assert.equal(rig.bindings()['恢复-测试']?.cwd, workdir('keep2'));

  // ── 再重启两次：不重复建、不重复接 ──
  const sessionsBefore = zmxIso.names().sort();
  for (let i = 0; i < 2; i += 1) {
    await rig.stopDaemon();
    const from = rig.logMark();
    await rig.startDaemon(env);
    await sleep(4000);
    assert.doesNotMatch(rig.logSince(from), /已建回/);
  }
  assert.deepEqual(zmxIso.names().sort(), sessionsBefore, '会话集合不变');
  assert.equal(resumes(conversation('keep')).length, 1, 'agent 对话只接回一次');
  assert.equal(resumes(conversation('keep2')).length, 1);
});

test('daemon skips a Codex conversation held by an independent process until it closes the rollout', { skip }, async t => {
  await rig.stopDaemon();
  const id = randomUUID();
  const name = 'cc-writer';
  const dir = workdir('writer');
  fs.mkdirSync(dir);
  const records = path.join(rig.home, '.codex', 'sessions', '2026', '01', '01');
  fs.mkdirSync(records, { recursive: true });
  const rollout = path.join(records, `rollout-2026-01-01T00-00-00-${id}.jsonl`);
  fs.writeFileSync(rollout, JSON.stringify({ type: 'session_meta', payload: { id, cwd: dir } }) + '\n');
  const file = path.join(rig.hareHome, 'agent-bindings.json');
  const entry = { agent: 'codex', conversationId: id, cwd: rig.home, tmuxPane: 'zmx:' + name };
  fs.writeFileSync(file, JSON.stringify({ version: 2, sessions: {}, zmxSessions: { [name]: entry } }));
  rig.writeConfig({ agentRestore: { commands: { codex: `${quote(process.execPath)} ${quote(FIXTURE)} resume {id}` } } });
  // No terminal, hook or conversation ID in argv. The open rollout is the only evidence.
  const writer = spawn('python3', ['-c', 'import os, sys\nwith open(os.environ["ROLLOUT"], "a"):\n print("ready", flush=True)\n sys.stdin.read()'], {
    env: rig.env({ ROLLOUT: rollout }), stdio: ['pipe', 'pipe', 'inherit'],
  });
  t.after(() => stopChild(writer));
  await once(writer.stdout, 'data');
  const mark = rig.logMark();
  const env = { LINE_AGENT_ARGV_LOG: argvLog };
  await rig.startDaemon(env);
  await until(() => new RegExp(`跳过 ${name}.*进程 ${writer.pid} 打开了它的对话文件`).test(rig.logSince(mark)), 'daemon checked the open rollout');
  assert.equal(zmxHas(name), false);
  assert.deepEqual(resumes(id), []);

  await rig.stopDaemon();
  const exited = once(writer, 'exit');
  writer.stdin.end();
  await exited;
  // A manual zmx session and cc-writer would have the same Dashboard sessionId.
  zmxIso.start('writer', ['sleep', '300']);
  const occupant = rootPid('writer');
  const occupiedMark = rig.logMark();
  await rig.startDaemon(env);
  await until(() => /跳过 cc-writer.*同名会话/.test(rig.logSince(occupiedMark)), 'daemon checked the existing session');
  assert.equal(zmxHas(name), false);
  assert.equal(rootPid('writer'), occupant);
  assert.deepEqual(resumes(id), []);
  await rig.stopDaemon();
  assert.equal(zmxIso.zmx(['kill', 'writer']).status, 0);
  await rig.startDaemon(env);
  const started = await until(() => resumes(id)[0], '释放对话文件后恢复', 15000, () => rig.logSince(mark));
  assert.deepEqual([started.argv, fs.realpathSync(started.cwd)], [['resume', id], dir]);
});

test('daemon registers during a competing restore and recovers the remaining binding after the lock is released', { skip }, async () => {
  await rig.stopDaemon();
  rig.writeConfig({ agentRestore });
  const file = path.join(rig.hareHome, 'agent-bindings.json');
  const sessions: Record<string, BindingEntry> = {};
  for (const id of ['waiting', 'closedwhilewaiting']) {
    fs.mkdirSync(workdir(id));
    writeTranscript(id);
    sessions['cc-' + id] = entry({ tmuxPane: 'zmx:cc-' + id, cwd: workdir(id), conversationId: conversation(id) });
  }
  fs.writeFileSync(file, JSON.stringify({ version: 3, sessions }));
  zmxIso.start('cc-closedwhilewaiting', ['sleep', '300']);
  const lock = new DatabaseSync(path.join(rig.hareHome, 'agent-restore.sqlite'));
  lock.exec('BEGIN IMMEDIATE');
  try {
    await rig.startDaemon({ LINE_AGENT_ARGV_LOG: argvLog });
    await until(() => rig.sessionOf('closedwhilewaiting'), 'relay lists the live session while the restore lock is held');
    assert.equal(zmxHas('cc-waiting'), false);
    rig.toRelay({ type: 'stop_terminal', sessionId: 'closedwhilewaiting' });
    await until(() => !rig.bindings()['cc-closedwhilewaiting'], 'daemon honors a stop while waiting for the lock');
  } finally { lock.close(); }
  await until(() => resumes(conversation('waiting')).length === 1, 'daemon recovers the missing session after the lock is released');
  await until(() => rig.sessionOf('waiting')?.backend === 'zmx', 'the recovered session is published');
  assert.equal(zmxHas('cc-closedwhilewaiting'), false);
  assert.deepEqual(resumes(conversation('closedwhilewaiting')), []);
});

test('daemon registers during recovery, attaches live terminals immediately and defers terminal and worker creation', { skip }, async () => {
  await rig.stopDaemon();
  rig.writeConfig({ agentRestore });
  const id = conversation('slow');
  const root = path.join(rig.data, 'slow-claude');
  const dir = path.join(root, 'projects', 'slow');
  fs.mkdirSync(dir, { recursive: true });
  const fifo = path.join(dir, id + '.jsonl');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const file = path.join(rig.hareHome, 'agent-bindings.json');
  fs.writeFileSync(file, JSON.stringify({ version: 2, sessions: {}, zmxSessions: {
    'cc-slow': entry({ tmuxPane: 'zmx:cc-slow', conversationId: id }),
  } }));
  zmxIso.start('cc-visible', ['/bin/sh', '-c', 'echo already-attached; exec cat']);
  const bin = path.join(rig.data, 'worker-bin');
  fs.mkdirSync(bin);
  // uutils 的 cat（Ubuntu 26.04）按调用名分派，软链接成别的名字会立刻退出
  fs.writeFileSync(path.join(bin, 'opencode'), '#!/bin/sh\nexec /bin/cat\n', { mode: 0o755 });
  const start = rig.browser.msgs.length;
  await rig.startDaemon({ CLAUDE_CONFIG_DIR: root, LINE_AGENT_ARGV_LOG: argvLog, PATH: bin + path.delimiter + process.env.PATH });
  const machine = await until(() => {
    const m = rig.relay.relay.machines.get(MACHINE) as { daemon?: ReturnType<typeof buildInfo>; sessionsKnown: boolean; ws: import('ws').WebSocket } | undefined;
    return m?.daemon && m;
  }, 'relay processed the build registration');
  assert.equal(machine.daemon!.version, buildInfo().version);
  assert.equal(machine.daemon!.commit, buildInfo().commit);
  assert.equal(machine.sessionsKnown, false);
  assert.equal(zmxHas('cc-slow'), false);
  const writer = await until(() => {
    try { return fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENXIO') return undefined;
      throw err;
    }
  }, 'recovery opens the transcript');
  const replies: { type: string; sessionId: string; data: string; browserId?: number; waiting?: boolean }[] = [];
  const received = (data: Buffer) => replies.push(JSON.parse(data.toString()));
  const waitStates = () => replies.filter(m => m.type === 'terminal_launch_wait' && m.sessionId === 'slow')
    .map(({ browserId, waiting }) => [browserId, waiting]);
  machine.ws.on('message', received);
  try {
    machine.ws.send(JSON.stringify({ type: 'pty_open', sessionId: 'vanished', attachOnly: true, command: ['/bin/cat'] }));
    machine.ws.send(JSON.stringify({ type: 'pty_open', sessionId: 'slow', create: true, browserId: 1, command: ['/bin/sh'], cwd: rig.data }));
    machine.ws.send(JSON.stringify({ type: 'launch_worker', sessionId: 'review', launchId: randomUUID(), agent: 'opencode', cwd: rig.data,
      first: { messageId: 'm_1', threadId: 't_1', from: { machineId: 'workbox', sessionId: 'plan' }, text: 'Check the site' } }));
    machine.ws.send(JSON.stringify({ type: 'pty_open', sessionId: 'visible' }));
    await until(() => replies.some(m => m.type === 'pty_data' && m.sessionId === 'visible' &&
      Buffer.from(m.data, 'base64').toString().includes('already-attached')), 'existing terminal attaches while recovery is reading');
    assert.deepEqual(zmxIso.names().filter(n => ['cc-slow', 'cc-review'].includes(n)), [], 'creation must wait for the original binding');
    assert.deepEqual(waitStates(), [[1, true]], 'the launch form waits for recovery');
    fs.writeSync(writer, JSON.stringify({ sessionId: id, cwd: rig.data }) + '\n');
  }
  finally { fs.closeSync(writer); }
  await until(() => rig.sessionOf('slow'), 'relay reports the recovered session');
  const first = await until(() => rig.browser.msgs.slice(start).find(m => m.type === 'active_sessions' && m.machineId === MACHINE), 'browser received the first active report');
  assert.ok(first.sessions?.some(s => s.sessionId === 'slow'));
  assert.ok(first.sessions?.some(s => s.sessionId === 'visible'));
  await until(() => resumes(id).length === 1, 'agent resumes the conversation');
  await until(() => replies.some(m => m.type === 'worker_launched' && m.sessionId === 'review'), 'the queued worker starts');
  await until(() => replies.some(m => m.type === 'pty_data' && m.sessionId === 'slow' && m.data.length), 'the queued open attaches');
  assert.equal(zmxHas('cc-vanished'), false, 'an attach-only request must never create a missing terminal');
  assert.deepEqual(waitStates(), [[1, true], [1, false]], 'resume the launch deadline on dispatch');
  machine.ws.off('message', received);
});

test('relay receives the build registration during a batch of missing recovery records', { skip }, async () => {
  await rig.stopDaemon();
  const zmxSessions = Object.fromEntries(Array.from({ length: 512 }, (_, i) => [
    'cc-missing-' + i, entry({ tmuxPane: 'zmx:cc-missing-' + i, conversationId: 'missing-' + i }),
  ]));
  fs.writeFileSync(path.join(rig.hareHome, 'agent-bindings.json'), JSON.stringify({ version: 2, sessions: {}, zmxSessions }));
  const mark = rig.logMark();
  let atRegistration: string | undefined;
  const observe = (data: Buffer) => {
    const msg = JSON.parse(data.toString());
    if (atRegistration === undefined && msg.type === 'machine_list' &&
        msg.machines.some((m: { machineId: string; daemon?: { version: string } }) => m.machineId === MACHINE && m.daemon?.version === buildInfo().version)) {
      atRegistration = rig.logSince(mark);
    }
  };
  rig.browser.on('message', observe);
  try {
    await rig.startDaemon();
    await until(() => atRegistration !== undefined, 'browser sees the registered build');
    assert.doesNotMatch(atRegistration!, /HARE_RECOVERY_CWD.*cc-missing-511（/);
  } finally { rig.browser.off('message', observe); }
  await until(() => /HARE_RECOVERY_CWD.*cc-missing-511（/.test(rig.logSince(mark)), 'daemon completes the recovery batch');
});

test('单条恢复异常不中断循环、不卡死启动门控且不拖垮 daemon', { skip }, async () => {
  await rig.stopDaemon();
  const goodId = conversation('keep-good');
  const badId = randomUUID();
  fs.mkdirSync(workdir('keep-good'), { recursive: true });
  fs.mkdirSync(workdir('bad-entry'), { recursive: true });
  writeTranscript('keep-good');
  const codexRecords = path.join(rig.home, '.codex', 'sessions', '2026', '01', '02');
  fs.mkdirSync(codexRecords, { recursive: true });
  fs.writeFileSync(
    path.join(codexRecords, `rollout-2026-01-02T00-00-00-${badId}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: badId, cwd: workdir('bad-entry') } }) + '\n',
  );
  const file = path.join(rig.hareHome, 'agent-bindings.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 3,
    sessions: {
      'cc-bad': entry({ agent: 'codex', tmuxPane: 'zmx:cc-bad', cwd: workdir('bad-entry'), conversationId: badId, seenAt: 20 }),
      'cc-good': entry({ agent: 'claude', tmuxPane: 'zmx:cc-good', cwd: workdir('keep-good'), conversationId: goodId, seenAt: 10 }),
    },
  }));
  // 给 codex 配一个缺 {id} 的非法模板使 buildResumeCommand 直接抛错，验证异常被单条隔离
  rig.writeConfig({ agentRestore: { commands: { ...agentRestore.commands, codex: 'echo broken-template-without-placeholder' } } });
  const mark = rig.logMark();
  await rig.startDaemon({ LINE_AGENT_ARGV_LOG: argvLog });
  await until(() => zmxHas('cc-good'), '后续合法会话仍被恢复');
  await until(() => resumes(goodId).length === 1, '后续合法对话成功接回', 15000);
  assert.match(rig.logSince(mark), /恢复 cc-bad 失败/);
  // 启动恢复门控已结束：前端正常新建会话不会卡住
  rig.toRelay({ type: 'open_terminal', create: true, sessionId: 'after-bad', cols: 100, rows: 30, command: ['/bin/sh'], cwd: workdir('keep-good') });
  await until(() => zmxHas('cc-after-bad'), '恢复完成后新建终端不被阻塞');
  assert.equal(zmxIso.zmx(['kill', 'cc-after-bad']).status, 0);
  assert.equal(zmxIso.zmx(['kill', 'cc-good']).status, 0);
});
