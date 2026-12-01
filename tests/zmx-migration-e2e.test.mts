// tests/zmx-migration-e2e.test.mts
// agent 对话跨机迁移在 zmx 后端下的端到端（docs/terminal-backends.md「跨机迁移」）。与 tests/migration-e2e.test.js 同一套真组件
// （tests/helpers/migration-env.js：真 relay 进程、两个真 daemon 子进程、真 `hare agents migrate`、真 git 仓库、
// 替身 agent tests/fixtures/line-agent.js 把对话落在官方位置并按 ID 恢复），区别只在两台机器的 config.json 都是
// terminal.backend = "zmx"，各有一个私有 zmx socket 目录（helpers/isolated-zmx.mts）：
//   源机 zmig-a：agent 跑在 zmx 会话里（先起 shell，再在里面敲命令启动 agent）；
//   目标机 zmig-b：迁过来的对话落在新建的 zmx 会话里。
// 迁过去之后答对暗号 = 目标机接回的是同一段对话。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { EnvPatch, IsolatedZmx } from './helpers/isolated-zmx.mts';
import { createIsolatedTmux, migrationEnv, relayAccounts } from './helpers/legacy.mts';
import type { BrowserSocket, MigrationMachine, MigrationRelay, MigrationView, RelaySession } from './helpers/legacy.mts';

const probe = createIsolatedTmux('hzm-');
probe?.kill();
const skip: string | false = !probe ? '本机没有 tmux' : zmxSkipReason();
const DATA = skip ? '' : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vzmig-')));
const SECRET = 'Q4Z8M';
const { createRelay, createMachine, git, CLI } = migrationEnv();

let relay: MigrationRelay;
let A: MigrationMachine;
let B: MigrationMachine;
let zA: IsolatedZmx;
let zB: IsolatedZmx;
let alice: BrowserSocket;

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
async function until<T>(pred: () => T | Promise<T>, what: string, ms: number = 30000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v as NonNullable<T>;
    await sleep(150);
  }
  throw new Error(`超时：${what}\n${A?.daemonLog().slice(-1500)}\n${B?.daemonLog().slice(-1500)}`);
}

const agentCwd = (): string => path.join(A.work, 'proj', 'src');

function sessionOf(machineId: string, sid: string): RelaySession | null {
  for (const m of [...alice.msgs].reverse()) {
    if (m.type === 'active_sessions' && m.machineId === machineId) return (m.sessions || []).find((s) => s.sessionId === sid) || null;
  }
  return null;
}

/** 一台 zmx 机器：config.json 选 zmx，私有 socket 目录，登录 shell 的 PATH 里替身 agent 排最前。 */
function zmxMachine(name: string, zmx: IsolatedZmx, token: string): MigrationMachine {
  const extraEnv: EnvPatch = {
    HARE_ZMX_DIR: zmx.dir, HARE_ZMX_GUARD: '1', SHELL: '/bin/sh', ENV: undefined, BASH_ENV: undefined,
    ZMX_DIR: undefined, ZMX_SESSION: undefined, ZMX_SESSION_PREFIX: undefined,
  };
  // 这台机器的 PATH 是收紧过的（替身、tmux shim、node、系统目录）：zmx 单独放一个只有它的目录加进去
  const zmxBin = path.join(DATA, `${name}-zmxbin`);
  fs.mkdirSync(zmxBin, { recursive: true });
  fs.symlinkSync(zmx.real, path.join(zmxBin, 'zmx'));
  const machine = createMachine({
    name, root: path.join(DATA, name), relay, token, terminal: { backend: 'zmx' }, extraEnv, extraPath: [zmxBin],
  }) as MigrationMachine;
  // zmx 新建会话起的是**登录** shell：macOS 的 /etc/profile（path_helper）会把系统目录排到替身前面，`claude` 就成了真的。
  // 像用户在自己的 profile 里配 PATH 那样，把替身目录放回最前；并在动手前核对一遍，认错了宁可整份失败。
  fs.writeFileSync(path.join(machine.home, '.profile'), `PATH=${JSON.stringify(machine.agbin)}:"$PATH"\nexport PATH\n`);
  const resolved = spawnSync('/bin/sh', ['-l', '-c', 'command -v claude'], { env: machine.env(), encoding: 'utf8' }).stdout.trim();
  assert.equal(resolved, path.join(machine.agbin, 'claude'), '登录 shell 里的 claude 必须是替身');
  return machine;
}

/** 在 A 的一个 zmx 会话里起替身 agent，告诉它暗号，返回对话 ID。asFirstProcess：agent 就是会话的首进程（不经 shell）。 */
async function startAgentOnA(name: string, { asFirstProcess = false }: { asFirstProcess?: boolean } = {}): Promise<string> {
  const launch = ['claude', '--dangerously-skip-permissions'];
  if (asFirstProcess) {
    zA.start(name, launch, { cwd: agentCwd(), env: A.env(), cols: 200, rows: 50 });
  } else {
    zA.start(name, ['/bin/sh'], { cwd: agentCwd(), env: A.env(), cols: 200, rows: 50 });
    zA.type(name, launch.join(' '));
  }
  const sid = name.replace(/^cc-/, '');
  const entry = await until(() => {
    const s = sessionOf('zmig-a', sid);
    return s?.conversationId && s.phase === 'idle' ? s : null;
  }, `${name} 的对话 ID 上报`);
  const from = alice.msgs.length;
  zA.type(name, `暗号是 ${SECRET}，只回复收到`);
  await until(() => A.agentLog().some((e) => e.prompt === `暗号是 ${SECRET}，只回复收到`), `${name} 收到暗号`);
  await turnDone(name, from);
  return entry.conversationId as string;
}

/**
 * 等 name 这一轮（浏览器消息 from 之后）真的结束，同 tests/migration-e2e.test.js 的 turnDone。
 * 只等 phase === 'idle' 不够：替身先记下 prompt 才报 UserPromptSubmit，那一刻浏览器手里最新的还是这一轮之前的 idle，
 * 立刻返回后马上 migrate，relay 收到的却是 running —— 确认被拒 busy（CI 的 Node 22.18 上出现过）。
 * daemon 消费一个 hook 时先发 active_sessions、再发 hook_event，relay 按序处理再转给浏览器，
 * 所以看到这一轮的 Stop 就说明 relay 已经拿到这一轮结束后的状态；CLI 的迁移请求也走同一个 daemon，排在它后面。
 */
async function turnDone(name: string, from: number): Promise<void> {
  await until(() => alice.msgs.slice(from).some((m) => m.type === 'hook_event' && m.machineId === 'zmig-a'
    && m.hookEvent === 'Stop' && m.tmuxSession === name), `${name} 答完暗号那一轮：Stop 到达`);
  await until(() => sessionOf('zmig-a', name.replace(/^cc-/, ''))?.phase === 'idle', `${name} 答完暗号那一轮：回到 idle`);
}

async function askSecret(machine: MigrationMachine, zmx: IsolatedZmx, name: string): Promise<string> {
  const before = machine.agentLog().length;
  zmx.type(name, '暗号是什么');
  const got = await until(() => machine.agentLog().slice(before).find((e) => e.answer), `${machine.name}/${name} 回答暗号`);
  return got.answer as string;
}

interface MigrateResult {
  code: number | null;
  migration: MigrationView | null;
  out: string;
}

/** 以 A 上 zmx 会话 cc-ctl 的身份跑真 `hare agents migrate`。 */
function migrate(args: string[]): Promise<MigrateResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'agents', 'migrate', ...args, '--json'],
      { env: A.env({ ZMX_SESSION: 'cc-ctl', ZMX_DIR: zA.dir }), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d; });
    child.stderr.on('data', (d: Buffer) => { err += d; });
    child.on('close', (code) => {
      let migration: MigrationView | null = null;
      try { migration = (JSON.parse(out) as { migration?: MigrationView }).migration || null; } catch { /* 非 JSON 输出 */ }
      resolve({ code, migration, out: `${out}\n${err}` });
    });
  });
}

before(async () => {
  if (skip) return;
  // ── users.db（真模块，在 relay 进程启动前建好）──
  process.env.DB_PATH = path.join(DATA, 'users.db');
  process.env.JWT_SECRET = 'migration-e2e-secret';
  const { auth, owners, machineTokens } = relayAccounts();
  await auth.createUser('alice', 'alice-pass');
  await auth.updateProfile('alice', { migration: { allowAgents: true } });
  await owners.init();
  await machineTokens.init();
  const tokens: Record<string, string> = {};
  for (const id of ['zmig-a', 'zmig-b']) {
    tokens[id] = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: id }).code).machineToken;
    machineTokens.setDefaultOwner(id, 'alice');
  }
  relay = createRelay({ dataDir: DATA });
  await relay.start();
  zA = createIsolatedZmx('hma-') as IsolatedZmx;
  zB = createIsolatedZmx('hmb-') as IsolatedZmx;
  A = zmxMachine('zmig-a', zA, tokens['zmig-a'] as string);
  B = zmxMachine('zmig-b', zB, tokens['zmig-b'] as string);

  // 真 git：裸 origin，两台各 clone 一份到不同路径
  const origin = path.join(DATA, 'origin.git');
  git(DATA, ['init', '--bare', '-b', 'main', origin]);
  const seed = path.join(DATA, 'seed');
  git(DATA, ['clone', origin, seed]);
  fs.mkdirSync(path.join(seed, 'src'));
  fs.writeFileSync(path.join(seed, 'src', 'app.txt'), 'v1\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-m', 'init']);
  git(seed, ['push', 'origin', 'HEAD:main']);
  git(A.work, ['clone', origin, path.join(A.work, 'proj')]);
  git(B.work, ['clone', origin, path.join(B.work, 'projB')]);

  await A.startTmux();
  await B.startTmux();
  zA.start('cc-ctl', ['sleep', '1000000'], { cwd: A.home, env: A.env() });
  alice = await relay.browser('alice', 'alice-pass');
  await A.startDaemon();
  await B.startDaemon();
  await until(() => sessionOf('zmig-a', 'ctl')?.backend === 'zmx' && sessionOf('zmig-b', 'keep'), '两台 daemon 连上并上报会话');
  await until(() => [...alice.msgs].reverse().find((m) => m.type === 'machine_list')?.machines
    ?.filter((m) => m.capabilities.includes('migrate/1')).length === 2, '两台都声明 migrate/1');
});

test('automatic placement starts a zmx worker on the requested machine and dispatches into the new terminal', { skip }, async () => {
  const title = 'check automatic placement';
  alice.send(JSON.stringify({ type: 'create_task', requestId: 'zmx-worker', title, assign: 'auto', reviewer: null,
    requirements: { machine: 'zmig-b', cwd: B.work, agent: 'claude' } }));
  await until(() => B.agentLog().some(e => e.prompt?.includes(title) && e.prompt.includes('kind="assign"')), 'zmx worker receives assignment');
  const list = alice.msgs.findLast(m => m.type === 'active_sessions' && m.machineId === 'zmig-b');
  const worker = list?.sessions?.find(s => s.sessionId.startsWith('worker-'));
  assert.equal(worker?.backend, 'zmx');
  assert.equal(worker?.agent, 'claude');
});

after(async () => {
  if (skip) return;
  alice?.close();
  for (const m of [A, B]) await m?.cleanup();   // 按 PID 收 daemon，只 kill 私有 tmux server
  zA?.kill();                                    // 逐个 zmx kill 私有目录里的会话
  zB?.kill();
  await relay?.kill('SIGTERM');
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('zmx → zmx：源机 zmx 会话里的 agent 迁到目标机，落在新建的 zmx 会话里并答对暗号；源会话关掉', { skip }, async () => {
  const conv = await startAgentOnA('cc-zsrc');
  const r = await migrate(['zmig-a/zsrc', '--to', 'zmig-b']);
  assert.equal(r.code, 0, r.out);
  const m = r.migration as MigrationView;
  assert.equal(m.state, 'done');
  assert.equal(m.conversationId, conv);
  assert.deepEqual(m.target, { machineId: 'zmig-b', sessionId: 'zsrc' });

  // 目标机：新会话在 zmx 里（不在 tmux 里），接回的是同一段对话
  assert.ok(zB.names().includes('cc-zsrc'), `目标机的 zmx 会话：${zB.names().join(',')}`);
  assert.ok(!B.sessions().includes('cc-zsrc'), '没有建到 tmux 里');
  const target = await until(() => {
    const s = sessionOf('zmig-b', 'zsrc');
    return s?.conversationId === conv ? s : null;
  }, '目标机的新会话带着原对话 ID');
  assert.equal(target.backend, 'zmx');
  const resumed = B.agentLog().find((e) => e.resumedFrom);
  assert.ok(resumed?.resumedFrom?.endsWith(`${conv}.jsonl`), JSON.stringify(resumed));
  assert.ok(B.agentLog().some((e) => e.prompt?.includes('这个对话刚从 zmig-a:')), '迁移说明作为首轮送进新会话');
  assert.equal(await askSecret(B, zB, 'cc-zsrc'), `暗号是 ${SECRET}`);

  // 源机：会话关掉（zmx kill），列表里没有了
  await until(() => !zA.names().includes('cc-zsrc'), '源机的 zmx 会话被关掉');
  await until(() => !sessionOf('zmig-a', 'zsrc'), '源机列表里没有了');
});

test('目标机 agent 起不来：回滚 —— 目标机新建的 zmx 会话删掉，源机 zmx 会话里按原对话接回 agent', { skip }, async () => {
  const conv = await startAgentOnA('cc-zfail');
  fs.writeFileSync(B.files.failClaude, '1');
  let r: MigrateResult;
  try {
    r = await migrate(['zmig-a/zfail', '--to', 'zmig-b']);
  } finally {
    fs.rmSync(B.files.failClaude, { force: true });
  }
  assert.equal(r.code, 1, r.out);
  const m = r.migration as MigrationView;
  assert.equal(m.state, 'rolled_back', r.out);
  assert.equal(m.error?.step, 'starting');
  // 与 tmux 的迁移端到端同样只断言这两项（rollback 里还有 relay 记的 targetMayRun / sourceNote）
  assert.equal(m.rollback?.targetCleaned, true);
  assert.equal(m.rollback?.sourceRelaunched, true);
  assert.ok(!zB.names().includes('cc-zfail'), '目标机的 zmx 会话删了');
  // 源机：冻结时的提示留在会话的显示里（zmx print），agent 在原会话里接回同一段对话
  assert.match(zA.zmx(['history', 'cc-zfail']).stdout, /\[hare\] 这个对话正在迁移到 zmig-b/);
  await until(() => {
    const s = sessionOf('zmig-a', 'zfail');
    return s?.phase === 'idle' && s.conversationId === conv;
  }, '源机的 agent 接回同一对话');
  assert.equal(await askSecret(A, zA, 'cc-zfail'), `暗号是 ${SECRET}`);
});

test('会话首进程就是 agent 的 zmx 会话：规划阶段明确拒绝（agent 一退会话即消失，无法回滚），agent 原样在跑', { skip }, async () => {
  const conv = await startAgentOnA('cc-zpane', { asFirstProcess: true });
  const r = await migrate(['zmig-a/zpane', '--to', 'zmig-b']);
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /这个 zmx 会话的初始进程就是 agent/);
  assert.ok(zA.names().includes('cc-zpane'), '源会话没被动');
  assert.ok(!zB.names().includes('cc-zpane'));
  assert.equal(sessionOf('zmig-a', 'zpane')?.conversationId, conv);
  assert.equal(await askSecret(A, zA, 'cc-zpane'), `暗号是 ${SECRET}`);
});
