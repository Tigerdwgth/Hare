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
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { EnvPatch, IsolatedZmx } from './helpers/isolated-zmx.mts';
import { createDaemonRig, sleep, until } from './helpers/daemon-rig.mts';
import { stopChild } from './helpers/stop-child.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { createIsolatedTmux, sessionOwners } from './helpers/legacy.mts';
import { planRecovery } from '../lib/terminal/zmx-restore.mts';
import type { BindingEntry } from '../lib/terminal/zmx-restore.mts';

const MACHINE = 'zmx-restore';
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'line-agent.js');
const skip = zmxSkipReason();
const zmxIso = (skip ? null : createIsolatedZmx('hzr-')) as IsolatedZmx;
const tmuxIso = skip ? null : createIsolatedTmux('htr-');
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
      '改过名': entry({ tmuxPane: 'zmx:cc-orig', conversationId: 'conv-r' }),
      'cc-tmux': entry({ tmuxPane: '%3', conversationId: 'conv-x' }),
    },
    alive: new Set(['cc-alive']),
    bootId: BOOT,
    sessionExists: (name) => name === 'cc-taken',
  });
  const by = Object.fromEntries(plan.map((p) => [p.name, p]));
  assert.equal(by['cc-tmux']?.action, 'recreate', '丢失的 tmux 会话也由 daemon 建回');
  assert.equal(plan[0]?.name, 'cc-lost', '新的在前');
  assert.deepEqual(plan.filter((p) => p.action === 'recreate').map((p) => [p.name, p.real]).sort(),
    [['cc-lastboot', 'cc-lastboot'], ['cc-lost', 'cc-lost'], ['cc-tmux', undefined], ['改过名', 'cc-orig']], '原 zmx 会话保留 socket 名，tmux 会话首次分配');
  assert.match(by['cc-alive']?.reason || '', /会话还在/);
  assert.match(by['cc-closed']?.reason || '', /这次开机里结束的/);
  assert.match(by['cc-ended']?.reason || '', /主动退出/);
  assert.match(by['cc-moved']?.reason || '', /已迁移到 b/);
  assert.match(by['cc-taken']?.reason || '', /同名会话/);
  assert.match(by['cc-bad']?.reason || '', /不完整/);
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
  rig.toRelay({ type: 'open_terminal', sessionId: id, cols: 100, rows: 30, command: ['/bin/sh'], cwd: workdir(id) });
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
    machine: MACHINE, prefix: 'vzr-data-', zmx: zmxIso, tmux: tmuxIso,
    owned: ['rebuilt', 'keep', 'keep2', 'closed', 'closedlate', 'stopped', 'ended', '恢复-测试', 'early', 'late', 'mixed', 'occupied'],
  });
  argvLog = path.join(rig.data, 'argv.log');
  rig.writeConfig({ agentRestore });
});

after(async () => {
  if (skip) return;
  // 先收 zmx 会话：rig.close() 出错（daemon 停不下来）也不能把本测试的会话留在机器上
  try { await rig?.close(); } finally { zmxIso.kill(); tmuxIso?.kill(); }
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

test('混合后端重启：tmux 占用原名时不恢复，只有两边都丢失的会话才在 zmx 接回原对话', { skip: skip || !tmuxIso }, async () => {
  const tmux = tmuxIso!;
  await rig.stopDaemon();
  const env = { LINE_AGENT_ARGV_LOG: argvLog };
  await rig.startDaemon(env);
  await dashboardSession('mixed');
  await dashboardSession('occupied');
  for (const id of ['early', 'late']) {
    const name = 'cc-' + id;
    fs.mkdirSync(workdir(id));
    assert.equal(tmux.tmux(['new-session', '-d', '-s', name, '-c', workdir(id), '/bin/sh']).status, 0);
    rig.hookFrom({ TMUX: tmux.tmuxEnvValue(), TMUX_PANE: tmux.paneOf(name) },
      { hook_event_name: 'Stop', session_id: conversation(id), cwd: workdir(id), transcript_path: writeTranscript(id) });
    await until(() => rig.bindings()[name]?.tmuxPane.startsWith('%'), '原 tmux 会话已登记');
  }
  await rig.stopDaemon();
  await rig.startDaemon(env);
  assert.equal(zmxHas('cc-early'), false, '仅重启 daemon 时，原 tmux 会话仍活着');
  await rig.stopDaemon();
  assert.equal(tmux.tmux(['kill-server']).status, 0);
  assert.equal(zmxIso.zmx(['kill', 'cc-mixed']).status, 0);
  assert.equal(zmxIso.zmx(['kill', 'cc-occupied']).status, 0);
  assert.equal(tmux.tmux(['new-session', '-d', '-s', 'cc-early', '/bin/sh']).status, 0);
  assert.equal(tmux.tmux(['new-session', '-d', '-s', 'occupied', '/bin/sh']).status, 0);
  rig.writeConfig({ agentRestore, terminal: { backend: 'tmux' } });
  const from = rig.logMark();
  await rig.startDaemon(env);
  for (const id of ['early', 'occupied']) {
    assert.equal(zmxHas('cc-' + id), false, '原 tmux server 换了或只有 zmx 台账也不能创建同名会话');
    assert.deepEqual(resumes(conversation(id)), []);
    assert.match(rig.logSince(from), new RegExp('跳过 cc-' + id + '.*同名会话'));
    const session = await until(() => rig.sessionOf(id), '面板保留原会话 ' + id);
    assert.equal(session.backend, undefined, 'tmux 会话在 relay 协议里省略 backend');
  }
  assert.equal(tmux.tmux(['new-session', '-d', '-s', 'cc-late', '/bin/sh']).status, 0);
  for (const id of ['late', 'mixed']) {
    const recovered = await until(() => resumes(conversation(id))[0], id + ' 对话接回', 15000, () => rig.logSince());
    assert.deepEqual([recovered.argv, fs.realpathSync(recovered.cwd)], [['--resume', conversation(id)], workdir(id)]);
    rig.toRelay({ type: 'open_terminal', sessionId: id, cols: 80, rows: 24 });
    await until(() => rig.ptyText(id).includes('line-agent'), '原 ID 打开的是恢复的 agent');
    assert.equal(rig.sessionOf(id)?.backend, 'zmx');
    assert.equal(sessionOwners().getOwner(MACHINE, id), 'admin');
    const ledger = JSON.parse(fs.readFileSync(path.join(rig.hareHome, 'agent-bindings.json'), 'utf8'));
    assert.equal(ledger.sessions['cc-' + id], undefined);
    assert.equal(ledger.zmxSessions['cc-' + id].conversationId, conversation(id));
    assert.equal(ledger.zmxSessions['cc-' + id].tmuxPane, 'zmx:cc-' + id);
    assert.equal(rig.relay.relay.machines.get(MACHINE)!.sessions!.filter(s => s.sessionId === id).length, 1);
  }
  for (const id of ['early', 'late']) {
    assert.equal(tmux.tmux(['display-message', '-p', '-t', '=cc-' + id + ':', '#{pane_current_command}']).stdout.trim(), 'sh');
  }
  await rig.stopDaemon();
  const latePid = rootPid('cc-late');
  await rig.startDaemon(env);
  assert.equal(rootPid('cc-late'), latePid, '两边已经同名并存时保留原 zmx 进程');
  assert.equal(resumes(conversation('late')).length, 1);
  assert.equal(tmux.tmux(['has-session', '-t', '=cc-late']).status, 0);
  await rig.stopDaemon();
  assert.equal(tmux.tmux(['kill-session', '-t', '=cc-early']).status, 0);
  await rig.startDaemon(env);
  const first = await until(() => resumes(conversation('early'))[0], '原同名 shell 关闭后可以恢复');
  assert.equal(fs.realpathSync(first.cwd), workdir('early'));
  await rig.stopDaemon();
  // A power cycle also removes the agent process. zmx kill only guarantees that its socket is removed.
  const args = spawnSync('ps', ['-p', String(first.pid), '-o', 'args='], { encoding: 'utf8' }).stdout;
  assert.ok(args.includes(FIXTURE) && args.trimEnd().endsWith('--resume ' + conversation('early')));
  process.kill(first.pid, 'SIGKILL');
  assert.equal(zmxIso.zmx(['kill', 'cc-early']).status, 0);
  await until(() => !zmxHas('cc-early'), '第二次重启时原 zmx 丢失');
  await rig.startDaemon(env);
  await until(() => resumes(conversation('early')).length === 2, '已迁到 zmx 台账的对话再次接回', 15000, () => rig.logSince());
  await until(() => rig.sessionOf('early')?.backend === 'zmx', '第二次重启后 relay 列出恢复的 zmx');
  const oldPane = rig.bindings()['cc-early']!.resurrectPane;
  rig.toRelay({ type: 'rename_session', sessionId: 'early', newName: 'renamed' });
  await until(() => rig.bindings().renamed, 'zmx 改名');
  rig.hookFrom(inZmx('cc-early'), { hook_event_name: 'Stop', session_id: conversation('next'), cwd: workdir('early') });
  await until(() => rig.bindings().renamed?.conversationId === conversation('next'), 'zmx 改名后换了对话');
  assert.equal(oldPane?.session, 'cc-early');
  assert.deepEqual(rig.bindings().renamed!.resurrectPane, oldPane, '原窗格记录继续供 resurrect 过滤旧存档');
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
  assert.match(rig.logSince(mark), new RegExp(`跳过 ${name}.*进程 ${writer.pid} 打开了它的对话文件`));
  assert.equal(zmxHas(name), false);
  assert.deepEqual(resumes(id), []);

  await rig.stopDaemon();
  const exited = once(writer, 'exit');
  writer.stdin.end();
  await exited;
  await rig.startDaemon(env);
  const started = await until(() => resumes(id)[0], '释放对话文件后恢复', 15000, () => rig.logSince(mark));
  assert.deepEqual([started.argv, fs.realpathSync(started.cwd)], [['resume', id], dir]);
});
