// tests/terminal-backends.test.mts
// 终端后端的注册表与分派（lib/terminal/index.mts）、PtyManager 在 zmx 会话上的全套操作、tmux 与 zmx 会话并存。
// 全部是真组件：私有 tmux server（helpers/isolated-tmux.js）+ 私有 zmx socket 目录（helpers/isolated-zmx.mts），
// 会话里跑真 shell / fixtures/raw-input.mts，网页终端那一段用真 node-pty（PtyManager 原样）。
// 机器上没装 zmx 时要 zmx 的用例明确跳过；「选了 zmx 却没装」那一条不需要 zmx，照常跑。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createIsolatedZmx, zmxSkipReason, realZmxPath } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import {
  createIsolatedTmux, ptyManagerModule, mergeActiveSessionMetadata, defaultConfig, captureSession, agentBindings, agentRestore,
} from './helpers/legacy.mts';
import type { IsolatedTmux, PtyManagerLike } from './helpers/legacy.mts';
import * as terminal from '../lib/terminal/index.mts';
import * as settings from '../lib/terminal/settings.mts';
import { zmxSessionOfProcess } from '../lib/terminal/identity.mts';
import { ancestorsOf } from '../lib/terminal/proc.mts';
import type { ListedSession, Pane } from '../lib/terminal/types.mts';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const RAW = path.join(import.meta.dirname, 'fixtures', 'raw-input.mts');
const tmuxOrNull = createIsolatedTmux('hare-tb-');
const skip: string | false = !tmuxOrNull ? '本机没有 tmux' : zmxSkipReason();
// 跳过时是 null：要它们的用例都带 skip，不会碰
const tmuxIso = tmuxOrNull as IsolatedTmux;
const zmxIso = (skip ? null : createIsolatedZmx('hzt-')) as IsolatedZmx;
const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-tb-data-')));
const hareHome = path.join(work, 'hare');
const savedEnv: Record<string, string | undefined> = { HARE_HOME: process.env.HARE_HOME, SHELL: process.env.SHELL };
const managers: PtyManagerLike[] = [];

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
async function until<T>(pred: () => T | Promise<T>, what: string, ms: number = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`超时：${what}`);
    await sleep(50);
  }
}

/** 改 config.json 的 terminal.backend（相当于改完配置重启 daemon：设置在进程里只读一次）。 */
function useBackend(backend: string): void {
  fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({ terminal: { backend } }));
  settings._resetForTest();
}

function newManager(): PtyManagerLike {
  const pm = new (ptyManagerModule().PtyManager)();
  managers.push(pm);
  return pm;
}

/** 某个会话的窗格（断言它存在）。 */
const zmxPane = (name: string): Pane => terminal.zmx.listPanes(name)[0] as Pane;

before(() => {
  fs.mkdirSync(hareHome, { recursive: true });
  process.env.HARE_HOME = hareHome;
  process.env.SHELL = '/bin/sh';   // 会话里的登录 shell：不读用户的 zsh / bash 配置
  if (skip) return;
  tmuxIso.useInProcess();
  zmxIso.useInProcess();
});

after(() => {
  for (const pm of managers) pm.destroyAll();
  if (!skip) zmxIso.kill();
  tmuxOrNull?.kill();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(work, { recursive: true, force: true });
});

test('配置：默认后端是 zmx（没写 = 吃默认值，explicit 为 false）；显式写 tmux 才用 tmux；写了不认识的值直接报错', () => {
  assert.deepEqual(defaultConfig().terminal, { backend: 'zmx', zmx: { socketDir: '' } });
  useBackend('screen');
  assert.throws(() => settings.terminalSettings(), /terminal\.backend 只能是 tmux \/ zmx/);
  fs.writeFileSync(path.join(hareHome, 'config.json'), '{}');
  settings._resetForTest();
  assert.deepEqual(settings.terminalSettings(), { backend: 'zmx', explicit: false, zmxSocketDir: '' });
  useBackend('tmux');
  assert.deepEqual(settings.terminalSettings(), { backend: 'tmux', explicit: true, zmxSocketDir: '' });
  useBackend('zmx');
  assert.deepEqual(settings.terminalSettings(), { backend: 'zmx', explicit: true, zmxSocketDir: '' });
});

test('选了 zmx 但机器上没装：daemon 启动直接报错退出，不悄悄退回 tmux', { skip: tmuxOrNull ? false : '本机没有 tmux' }, (t) => {
  const zmxPath = realZmxPath();
  const zmxDir = zmxPath && path.dirname(zmxPath);
  const nodeDir = path.dirname(process.execPath);
  if (zmxDir && [nodeDir, '/usr/bin', '/bin'].includes(zmxDir)) {
    t.skip('zmx 与 node / 系统命令装在同一个目录，造不出「PATH 里没有 zmx」的环境');
    return;
  }
  const home = fs.mkdtempSync(path.join(work, 'nozmx-'));
  const dir = fs.mkdtempSync('/tmp/hzn-');
  try {
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({
      machineId: 'workbox',
      centralServer: { enabled: true, url: 'ws://127.0.0.1:9/ws', machineToken: 'unused', machineId: 'workbox' },
      terminal: { backend: 'zmx' },
    }));
    // PATH 里只有 node、系统目录与私有 tmux 的 shim —— 没有 zmx
    const env = tmuxIso.env({ HOME: home, HARE_HOME: home, HARE_ZMX_DIR: dir, PATH: `${tmuxIso.shimDir}:${nodeDir}:/usr/bin:/bin` });
    const r = spawnSync(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env, encoding: 'utf8', input: '', timeout: 20000 });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /启动失败: 配置里写了 terminal\.backend = "zmx"（.*config\.json）。daemon 的 PATH 里找不到 zmx。/);
    assert.match(r.stderr, /1\. 装 zmx（需要 ≥ 1\.0\.0/);
    assert.match(r.stderr, /2\. 继续用 tmux：把 .*config\.json 里的 terminal\.backend 改成 "tmux"/);
    assert.equal(fs.existsSync(path.join(home, 'daemon.pid')), false, 'daemon 没有起来');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('locate：已有会话在哪个后端就是哪个（tmux 优先），都没有才按配置新建；回退到 tmux 后 zmx 会话仍然认得', { skip }, () => {
  useBackend('zmx');
  assert.equal(terminal.zmxActive(), true);
  assert.deepEqual(terminal.locate('brand-new'), { backend: 'zmx', name: 'cc-brand-new', exists: false });

  tmuxIso.tmux(['new-session', '-d', '-s', 'cc-intmux', 'sleep 600']);
  tmuxIso.tmux(['new-session', '-d', '-s', 'both', 'sleep 600']);
  zmxIso.start('cc-inzmx', ['sleep', '600']);
  zmxIso.start('manual', ['sleep', '600']);
  zmxIso.start('both', ['sleep', '600']);
  assert.deepEqual(terminal.locate('intmux'), { backend: 'tmux', name: 'cc-intmux', exists: true });
  assert.deepEqual(terminal.locate('inzmx'), { backend: 'zmx', name: 'cc-inzmx', real: 'cc-inzmx', exists: true });
  assert.deepEqual(terminal.locate('manual'), { backend: 'zmx', name: 'manual', real: 'manual', exists: true });
  assert.deepEqual(terminal.locate('both'), { backend: 'tmux', name: 'both', exists: true }, '同名时 tmux 的算数');
  assert.equal(terminal.backendOfSession('cc-inzmx'), 'zmx');
  assert.equal(terminal.backendOfSession('cc-intmux'), 'tmux');
  assert.equal(terminal.backendOfSession('nowhere'), null);

  // 会话列表：两种后端合并；只有 zmx 会话带 backend；与 tmux 同名的 zmx 会话不列出
  const listed = mergeActiveSessionMetadata(terminal.listSessions(), new Map());
  const byId = Object.fromEntries(listed.map((s) => [s.sessionId, s]));
  const item = (id: string) => byId[id] as (typeof listed)[number];
  assert.deepEqual(Object.keys(byId).sort(), ['both', 'intmux', 'inzmx', 'manual']);
  assert.equal(item('inzmx').backend, 'zmx');
  assert.equal(item('manual').backend, 'zmx');
  assert.equal('backend' in item('intmux'), false, 'tmux 会话的列表项没有新字段');
  assert.equal('backend' in item('both'), false);
  assert.deepEqual([...terminal.snapshotPanes().keys()].sort(), ['both', 'cc-intmux', 'cc-inzmx', 'manual']);
  assert.equal(terminal.snapshotPanes().get('both')?.[0]?.id.startsWith('%'), true);

  // 回退：配置改回 tmux，新会话进 tmux，已有的 zmx 会话照常认得
  useBackend('tmux');
  assert.equal(terminal.zmxActive(), true, 'socket 目录还在、zmx 还装着：后端仍在用');
  assert.deepEqual(terminal.locate('brand-new'), { backend: 'tmux', name: 'cc-brand-new', exists: false });
  assert.equal(terminal.locate('inzmx').backend, 'zmx');

  for (const name of ['cc-inzmx', 'manual', 'both']) zmxIso.zmx(['kill', name]);
  for (const name of ['cc-intmux', 'both']) tmuxIso.tmux(['kill-session', '-t', `=${name}`]);
});

test('网页终端（PtyManager）在 zmx 下：新建 / 输出 / 输入 / 调尺寸 / 第二个观众补屏 / 回到底部空操作', { skip }, async () => {
  useBackend('zmx');
  const pm = newManager();
  const cwd = fs.mkdtempSync(path.join(work, 'web-'));
  let out1 = '';
  const { isNew } = pm.create('web', { cols: 100, rows: 30, command: ['/bin/sh'], cwd, onData: (d: string) => { out1 += d; } });
  assert.equal(isNew, true);
  // create 返回时会话已经在列表里（调用方紧接着重扫会话列表）
  const entry = terminal.zmx.findByName('cc-web');
  assert.equal(entry?.real, 'cc-web');
  assert.equal(entry?.tool, 'sh', '新建时记下工具名');
  assert.equal(tmuxIso.tmux(['has-session', '-t', '=cc-web']).status, 1, '没有建到 tmux 里');
  assert.equal(pm.has('web'), true);

  const ask = async (text: string, pattern: RegExp, sink: () => string = () => out1): Promise<RegExpExecArray> => {
    const from = sink().length;
    pm.write('web', `${text}\r`);
    return until(() => pattern.exec(sink().slice(from).replace(text, '')), `${text} 的输出`);
  };
  assert.equal((await ask('pwd', /\/[^\r\n]*web-[^\r\n]*/))[0], cwd, '落在指定目录');
  assert.equal((await ask('echo "[$ZMX_SESSION]"', /\[(.*?)\]/))[1], 'cc-web', '会话里有 ZMX_SESSION');
  assert.equal((await ask('stty size', /(\d+) (\d+)/))[0], '30 100', '会话尺寸 = 请求的尺寸');

  pm.resize('web', 90, 25);
  await until(async () => (await ask('stty size', /(\d+) (\d+)/))[0] === '25 90', '调尺寸生效');

  // 第二个观众：换新 attach 客户端。老观众先收到 RIS（清掉自己那份历史），两个观众都拿到回放（历史 + 当前屏）
  pm.write('web', 'echo marker-$((40+2))\r');
  await until(() => out1.includes('marker-42'), '标记行输出');
  const at = out1.length;
  let out2 = '';
  assert.deepEqual(pm.create('web', { cols: 80, rows: 24, onData: (d: string) => { out2 += d; } }), { isNew: false });
  await until(() => out2.includes('marker-42'), '新观众拿到回放（含历史）');
  assert.equal(out1.slice(at).startsWith('\x1bc'), true, '老观众先收到 RIS：清掉自己那份历史，回放不会叠成两份');
  await until(async () => (await ask('stty size', /(\d+) (\d+)/, () => out2))[0] === '24 80', '新客户端认领了尺寸');

  // zmx 回到底部是空操作（前端每次发整段文字前都会调）
  assert.doesNotThrow(() => pm.scrollToBottom('web'));

  // 关掉网页终端：会话照常活着；再开是 attach 不是新建
  pm.destroy('web');
  await until(() => terminal.zmx.findByName('cc-web')?.clients === 0, '客户端断开');
  let out3 = '';
  assert.deepEqual(pm.create('web', { cols: 100, rows: 30, onData: (d: string) => { out3 += d; } }), { isNew: false });
  await until(() => out3.includes('marker-42'), '重新打开拿到历史');

  // 停止会话
  assert.equal(pm.destroyWithTmux('web'), 'cc-web');
  assert.equal(terminal.zmx.hasSession('cc-web'), false);
  assert.equal(pm.has('web'), false);
});

test('停止 zmx：kill 找不到 socket 时保留终端，恢复后可重试并确认 socket 消失', { skip }, async () => {
  useBackend('zmx');
  const pm = newManager();
  zmxIso.start('workbox', ['/bin/sh']);
  let output = '';
  pm.create('workbox', { onData: (data: string) => { output += data; } });
  await until(() => output.includes('$') || output.includes('#'), 'shell prompt on attached PTY');
  const socket = path.join(zmxIso.dir, 'workbox');
  const moved = path.join(work, 'workbox');
  fs.renameSync(socket, moved);
  try {
    assert.throws(() => pm.destroyWithTmux('workbox'), /SessionNotFound/);
    assert.equal(pm.has('workbox'), true);
    pm.write('workbox', 'echo alive-$((6*7))\r');
    await until(() => output.includes('alive-42'), 'failed stop preserves attached PTY input and output');
  } finally {
    fs.renameSync(moved, socket);
  }
  assert.equal(zmxIso.zmx(['get', 'workbox']).status, 0);
  assert.equal(pm.destroyWithTmux('workbox'), 'workbox');
  assert.equal(fs.existsSync(socket), false);
});

test('新建带命令的会话：命令退出后落回登录 shell（与 tmux 下同一份脚本），列表里的工具名取自命令', { skip }, async () => {
  useBackend('zmx');
  const pm = newManager();
  const log = path.join(work, 'cmd.log');
  process.env.RAW_INPUT_LOG = log;
  try {
    let out = '';
    pm.create('agentish', { cols: 100, rows: 30, command: [process.execPath, RAW], cwd: work, onData: (d: string) => { out += d; } });
    await until(() => out.includes('raw-input ready'), '命令跑起来');
    const listed = terminal.listSessions().find((s) => s.tmuxName === 'cc-agentish') as ListedSession;
    assert.equal(listed.startCommand, path.basename(process.execPath));
    assert.equal(listed.cwd, work);
    // 「当前命令」= 前台实际在跑的程序。命令是从 bash -l -c 里起的，前台进程组的组长是那层 bash，要往下看到它同组的子进程
    // （proc.foregroundCommands）—— 报成 bash 的话，投递门控会把正在跑 agent 的会话当成 shell（not_agent）
    assert.equal(zmxPane('cc-agentish').command, path.basename(process.execPath));
    pm.write('agentish', 'typed');
    await until(() => fs.existsSync(log) && Buffer.from(fs.readFileSync(log, 'utf8').trim(), 'base64').toString() === 'typed', '输入到达程序');
    pm.write('agentish', '\x04');
    await until(() => zmxPane('cc-agentish')?.command === 'sh', '命令退出后回到登录 shell');
    assert.equal(terminal.zmx.hasSession('cc-agentish'), true, '会话没有跟着命令消失');
    pm.destroyWithTmux('agentish');
  } finally {
    delete process.env.RAW_INPUT_LOG;
  }
});

test('codex 抽鞭子在 zmx 会话上：挂上时屏幕上已有的错误算见过；新的容量错误自动送 continue；换观众重放历史不重复送', { skip }, async () => {
  useBackend('zmx');
  // 会话里直接跑 fixtures/capacity-agent.mts（zmx attach 不经 shell 直接 exec，不按 PATH 找任何叫 codex 的程序）；
  // 网页终端按「codex 会话」打开它（与浏览器点开列表里一个 codex 会话时发的 open_terminal 相同），PtyManager 据此挂上抽鞭子
  const log = path.join(work, 'whip.log');
  zmxIso.start('cc-whip', [process.execPath, path.join(import.meta.dirname, 'fixtures', 'capacity-agent.mts')], {
    cwd: work, env: { CAPACITY_AGENT_LOG: log },
  });
  await until(() => zmxIso.screen('cc-whip').includes('model at capacity'), '会话里打印出容量错误');
  const pm = new (ptyManagerModule().PtyManager)({ codexWhip: { enabled: true, cooldownMs: 0 } });
  managers.push(pm);
  const received = (): string[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  try {
    let out = '';
    assert.deepEqual(pm.create('whip', { cols: 100, rows: 30, command: ['codex'], cwd: work, onData: (d: string) => { out += d; } }), { isNew: false });
    await until(() => out.includes('model at capacity'), '回放里带着那行错误');
    await sleep(800);
    assert.deepEqual(received(), [], '挂上之前就在屏幕上的错误不送（用户可能早处理过了）');

    // 新错误：自动送 continue + 回车
    pm.write('whip', 'again\r');
    await until(() => received().length === 2, '新错误后送了 continue');
    assert.deepEqual(received(), ['again', 'continue']);

    // 第二个观众：zmx 把整份回滚（含两行错误）重放给新客户端 —— 都不是新错误，不再送
    let out2 = '';
    pm.create('whip', { cols: 100, rows: 30, command: ['codex'], onData: (d: string) => { out2 += d; } });
    await until(() => (out2.match(/model at capacity/g) || []).length >= 2, '新观众收到含错误的回放');
    await sleep(800);
    assert.deepEqual(received(), ['again', 'continue'], '重放的旧错误不触发');

    pm.write('whip', 'again\r');
    await until(() => received().length === 4, '再来一个新错误又送一次');
    assert.deepEqual(received(), ['again', 'continue', 'again', 'continue']);
  } finally {
    pm.destroyWithTmux('whip');
  }
});

test('hare zmx：用 Hare 的 socket 目录跑 zmx（用户在自己终端里看到的就是 Dashboard 那一批）；PATH 里没有 zmx 时明确报错', { skip }, () => {
  useBackend('zmx');
  zmxIso.start('cc-mine', [], { cwd: work });
  try {
    const home = fs.mkdtempSync(path.join(work, 'clihome-'));
    // </dev/null + 临时 HOME / HARE_HOME：cli.js 碰到不认识的参数会进安装向导，这里绝不能落到真实环境
    const run = (env: NodeJS.ProcessEnv): ReturnType<typeof spawnSync> => spawnSync(process.execPath, [CLI, 'zmx', 'list', '--short'], {
      env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
    });
    const r = run(zmxIso.env({ HOME: home, HARE_HOME: home }));
    assert.equal(r.status, 0, String(r.stderr));
    assert.ok(String(r.stdout).split('\n').includes('cc-mine'), String(r.stdout));

    const nodeDir = path.dirname(process.execPath);
    const zmxDir = path.dirname(zmxIso.real);
    if (![nodeDir, '/usr/bin', '/bin'].includes(zmxDir)) {
      const missing = run(zmxIso.env({ HOME: home, HARE_HOME: home, PATH: `${nodeDir}:/usr/bin:/bin` }));
      assert.equal(missing.status, 1);
      assert.match(String(missing.stderr), /hare zmx 失败: PATH 里找不到 zmx/);
    }
  } finally {
    zmxIso.zmx(['kill', 'cc-mine']);
  }
});

test('改名：zmx 会话改的是会话名（标签），对上层与 tmux 改名同形；两种后端之间不许重名', { skip }, async () => {
  useBackend('zmx');
  const pm = newManager();
  pm.create('before', { cols: 100, rows: 30, command: ['/bin/sh'], cwd: work, onData: () => {} });
  const pid = terminal.zmx.findByName('cc-before')?.pid;
  tmuxIso.tmux(['new-session', '-d', '-s', 'taken', 'sleep 600']);

  assert.deepEqual(pm.renameTmuxSession('before', 'taken'), {
    ok: false, error: '已存在同名会话: taken', code: 'rename_name_taken', params: { name: 'taken' },
  });
  assert.deepEqual(pm.renameTmuxSession('taken', 'cc-before'), {
    ok: false, error: '已存在同名会话: cc-before', code: 'rename_name_taken', params: { name: 'cc-before' },
  }, 'tmux 会话也不能改成 zmx 会话的名字');
  assert.deepEqual(pm.renameTmuxSession('nobody-here', 'x'), {
    ok: false, error: '会话不存在: nobody-here', code: 'rename_session_not_found', params: { sessionId: 'nobody-here' },
  });
  assert.deepEqual(pm.renameTmuxSession('before', '重构 登录.页'), { ok: true, oldTmuxName: 'cc-before', newTmuxName: '重构-登录-页' }, '名字按同一套规则清洗');

  assert.equal(pm._sessions.has('before'), false, '旧 sessionId 的 PTY 断开');
  assert.deepEqual(terminal.locate('重构-登录-页'), { backend: 'zmx', name: '重构-登录-页', real: 'cc-before', exists: true });
  assert.equal(terminal.locate('before').exists, false, '旧名不再指向它');
  const listed = terminal.listSessions().find((s) => s.tmuxName === '重构-登录-页');
  assert.deepEqual([listed?.sessionIdPrefix, listed?.backend], ['重构-登录-页', 'zmx']);
  // 用新名重新打开：还是原来那个会话
  let out = '';
  assert.deepEqual(pm.create('重构-登录-页', { cols: 100, rows: 30, onData: (d: string) => { out += d; } }), { isNew: false });
  // 会话首进程是包着命令的 bash -l -c，里面的 /bin/sh 是它的子进程
  pm.write('重构-登录-页', 'echo "parent=$PPID"\r');
  await until(() => out.includes(`parent=${pid}`), '改名后还是同一个会话');

  assert.equal(pm.destroyWithTmux('重构-登录-页'), '重构-登录-页');
  assert.equal(terminal.zmx.findByReal('cc-before'), null);
  tmuxIso.tmux(['kill-session', '-t', '=taken']);
});

test('并存：同一个 PtyManager 里 tmux 会话照旧，新会话进 zmx；抓屏 / 台账 / 恢复都按会话所在的后端走', { skip }, async () => {
  useBackend('zmx');
  const pm = newManager();
  tmuxIso.tmux(['new-session', '-d', '-s', 'cc-legacy', '-x', '120', '-y', '40', '/bin/sh']);
  // 用户在 tmux 中自行创建的窗格，恢复台账仍需全部看到。
  assert.equal(tmuxIso.tmux(['split-window', '-h', '-t', '=cc-legacy:', '/bin/sh']).status, 0);
  assert.deepEqual(pm.create('legacy', { cols: 120, rows: 40, onData: () => {} }), { isNew: false });
  assert.equal(pm._sessions.get('legacy')?.backend, 'tmux');
  pm.create('modern', { cols: 120, rows: 40, command: ['/bin/sh'], cwd: work, onData: () => {} });
  assert.equal(pm._sessions.get('modern')?.backend, 'zmx');

  // 先退出 Dashboard 点的那个命令（这里也是 sh）：包着它的 bash 随即 exec 成登录 shell，会话首进程就是空闲 shell。
  // 「回到登录 shell」以登录 shell 画出的提示符为准，不能看「前台进程组是不是会话首进程」：bash -l 还在加载 profile / nvm、
  // 里面的 sh 还没起来时它就已经成立（CI 的 runner 上装着 nvm，这一段要几百毫秒），而登录 shell 读 profile 时跑的每个外部命令
  // 又各自占一会儿前台。两行都提前敲进去：终端输入按顺序消费，exit 给里面的 sh，PS1 那行给登录 shell。
  pm.write('modern', 'exit\r');
  pm.write('modern', "PS1='zmx-ready> '; echo modern-says-hi\r");
  const restore = agentRestore();
  await until(() => restore.cursorLine('zmx:cc-modern') === 'zmx-ready>', '命令退出后回到登录 shell，提示符画出来了');
  assert.ok(restore.shellIsForeground(zmxPane('cc-modern')), '登录 shell 在前台');
  pm.write('legacy', 'echo legacy-says-hi\r');
  await until(() => captureSession({ sessionId: 'modern', lines: 20 }).text.includes('modern-says-hi'), 'zmx 会话抓屏');
  await until(() => captureSession({ sessionId: 'legacy', lines: 20 }).text.includes('legacy-says-hi'), 'tmux 会话抓屏');
  const cap = captureSession({ sessionId: 'modern', lines: 20 });
  assert.equal(cap.pane, 'zmx:cc-modern');
  assert.throws(() => captureSession({ sessionId: 'nope', lines: 20 }), /会话不存在/);

  // 台账：窗格 id 自带后端，位置信息按后端取；tmux 的对账不碰 zmx 条目，zmx 会话结束后由 reconcileZmx 先标记、确认后摘掉
  const { createBindingLedger, tmuxServerSnapshot, ZMX_GONE_CONFIRM_MS } = agentBindings();
  let clock = Date.now();
  const ledger = createBindingLedger({ file: path.join(work, 'bindings.json'), now: () => clock });
  const boot = { bootId: terminal.currentBootId() };
  const alive = (): Set<string> => terminal.zmxAliveSessions() as Set<string>;
  const legacyPane = tmuxIso.paneOf('cc-legacy');
  ledger.recordHookEvent({ tmuxSession: 'cc-modern', tmuxPane: 'zmx:cc-modern', agent: 'claude', sessionId: 'conv-zmx-1', cwd: work, timestamp: Date.now() });
  ledger.recordHookEvent({ tmuxSession: 'cc-legacy', tmuxPane: legacyPane, agent: 'codex', sessionId: 'conv-tmux-1', cwd: work, timestamp: Date.now() });
  const recorded = ledger.get('cc-modern');
  assert.deepEqual({ pane: recorded?.tmuxPane, index: recorded?.paneIndex, server: recorded?.serverPid },
    { pane: 'zmx:cc-modern', index: '0.0', server: 0 });
  assert.ok((ledger.get('cc-legacy')?.serverPid || 0) > 0);
  assert.equal(ledger.reconcile(tmuxServerSnapshot()), false, 'tmux 的对账不动 zmx 条目');
  assert.ok(boot.bootId, '读得到这次开机的标识');
  assert.equal(ledger.reconcileZmx(alive(), boot), false, '会话还在，条目留着');

  // agent-restore 的窗格操作：按窗格 id 分派
  const panes = restore.snapshotPanes();
  const modern = panes.get('cc-modern')?.[0] as Pane;
  assert.equal(modern.id, 'zmx:cc-modern');
  assert.equal(panes.get('cc-legacy')?.length, 2);
  assert.equal(restore.cursorLine('zmx:cc-modern'), 'zmx-ready>', 'zmx 会话的光标行');
  assert.equal(restore.paneBlocker(modern), null, '空闲 shell：可以往里送恢复命令');
  restore.sendLine('zmx:cc-modern', 'echo restored-$((6*7))');
  await until(() => captureSession({ sessionId: 'modern', lines: 20 }).text.includes('restored-42'), 'sendLine 送进 zmx 会话');

  pm.destroyWithTmux('modern');
  assert.equal(ledger.reconcileZmx(alive(), boot), true, '第一次看到会话不在了：只做标记（关机途中也会看到这一眼）');
  assert.deepEqual([ledger.get('cc-modern')?.zmxGoneAt, ledger.get('cc-modern')?.zmxGoneBoot], [clock, boot.bootId]);
  clock += ZMX_GONE_CONFIRM_MS - 1;
  assert.equal(ledger.reconcileZmx(alive(), boot), false, '确认时长没到：还留着');
  clock += 1;
  assert.equal(ledger.reconcileZmx(alive(), boot), true, '隔了确认时长仍不在：这次开机里被结束的，条目摘掉');
  assert.equal(ledger.get('cc-modern'), null);
  assert.ok(ledger.get('cc-legacy'), 'tmux 条目不受影响');
  pm.destroyWithTmux('legacy');
});

test('creating a session under a released display name allocates a separate zmx pane', { skip }, () => {
  useBackend('zmx');
  zmxIso.start('cc-reused', ['sleep', '600']);
  assert.equal(terminal.zmx.renameSession('cc-reused', 'renamed-work').ok, true);
  const replacement = terminal.zmx.planNew('cc-reused');
  assert.notEqual(replacement.real, 'cc-reused');
  assert.equal(terminal.zmx.createShellSession('cc-reused', { cwd: work }).ok, true);
  assert.notEqual(zmxPane('cc-reused').id, zmxPane('renamed-work').id);
  terminal.zmx.killSession('cc-reused');
  terminal.zmx.killSession('renamed-work');
});

test('renaming an attached zmx session by its full name releases its cached aliases', { skip }, () => {
  useBackend('zmx');
  const manager = newManager();
  assert.equal(manager.create('alias-work', { cwd: work, command: ['sleep', '600'] }).isNew, true);
  assert.equal(manager.renameTmuxSession('cc-alias-work', 'renamed-work').ok, true);
  assert.equal(manager._sessions.has('alias-work'), false);
  assert.equal(manager.create('alias-work', { cwd: work, command: ['sleep', '600'] }).isNew, true);
  assert.notEqual(zmxPane('cc-alias-work').id, zmxPane('renamed-work').id);
  manager.destroyWithTmux('alias-work');
  terminal.zmx.killSession('renamed-work');
});

test('Codex hook and restore keep the conversations of identically named zmx and tmux sessions separate', { skip }, async () => {
  useBackend('zmx');
  const require = createRequire(import.meta.url);
  const { createBindingLedger } = require('../lib/agent-bindings.js');
  const { restoreAgents } = require('../lib/agent-restore.js');
  const file = path.join(work, 'same-name.json');
  const ipc = fs.mkdtempSync(path.join(work, 'ipc-'));
  const name = 'work';
  const pane = tmuxIso.tmux(['new-session', '-ds', name, '-P', '-F', '#{pane_id}', '/bin/sh', '-i']).stdout.trim();
  zmxIso.start(name, ['/bin/sh'], { env: {
    TMUX: tmuxIso.tmuxEnvValue(), TMUX_PANE: pane, HARE_TMUX_SOCKET: tmuxIso.sock,
    CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc, HARE_HOME: hareHome,
  } });
  const ledger = createBindingLedger({ file });
  ledger.recordHookEvent({ tmuxSession: name, tmuxPane: pane, agent: 'codex', sessionId: 'convo-one', cwd: work });
  const hook = path.join(ROOT, 'hooks', 'status.js');
  const event = { hook_event_name: 'Stop', session_id: 'convo-two', transcript_path: '/example/rollout-work.jsonl', cwd: work };
  const input = path.join(work, 'hook-input.json');
  fs.writeFileSync(input, JSON.stringify(event));
  zmxIso.type(name, `env -u ZMX_SESSION -u ZMX_DIR "${process.execPath}" "${hook}" < "${input}"`);
  const evtFile = await until(() => fs.readdirSync(ipc).find(f => f.endsWith('.json')), 'hook reported the Codex event');
  const evt = JSON.parse(fs.readFileSync(path.join(ipc, evtFile), 'utf8'));
  assert.equal(evt.tmuxPane, 'zmx:work');
  assert.equal(ledger.recordHookEvent(evt), true);
  const restarted = createBindingLedger({ file });
  assert.equal(restarted.get(name, 'tmux').conversationId, 'convo-one');
  assert.equal(restarted.get(name, 'zmx').conversationId, 'convo-two');
  const { plan } = await restoreAgents({ bindingsFile: file, dryRun: true, session: name });
  assert.deepEqual(new Map(plan.map((p: { pane: string; command: string }) => [p.pane, p.command])),
    new Map([[pane, `cd '${work}' && codex --no-daemon resume convo-one`], ['zmx:work', `cd '${work}' && codex --no-daemon resume convo-two`]]));
  await restoreAgents({ bindingsFile: file, session: name, templates: { codex: "tty > '{id}.tty' && sleep 60" } });
  assert.equal(fs.readFileSync(path.join(work, 'convo-one.tty'), 'utf8').trim(),
    tmuxIso.tmux(['display-message', '-pt', pane, '#{pane_tty}']).stdout.trim());
  assert.equal(fs.readFileSync(path.join(work, 'convo-two.tty'), 'utf8').trim(), terminal.zmx.listPanes(name)[0]!.tty);
  zmxIso.zmx(['kill', name]);
  tmuxIso.tmux(['kill-session', '-t', `=${name}`]);
});

test('会话身份（hook / 命令行共用）：按进程祖先认，脱离进程树时按 ZMX_SESSION + ZMX_DIR 认；嵌套时谁近算谁', { skip }, () => {
  useBackend('zmx');
  zmxIso.start('cc-ident', ['sleep', '600']);
  terminal.zmx.renameSession('cc-ident', 'shown-name');
  const root = (terminal.zmx.findByReal('cc-ident') as terminal.zmx.ZmxEntry).pid;
  const mine = { pane: 'zmx:cc-ident', tmuxSession: 'shown-name' };

  // 环境变量：ZMX_DIR 要指着 Hare 的目录；会话得还在
  const env = { ZMX_SESSION: 'cc-ident', ZMX_DIR: zmxIso.dir };
  assert.deepEqual(zmxSessionOfProcess({ env }), mine, '报的是会话名（改过名的那个），窗格 id 里是 zmx 名');
  assert.equal(zmxSessionOfProcess({ env: { ...env, ZMX_DIR: '/tmp/somewhere-else' } }), null, '别的 socket 目录里的 zmx 会话不归 Hare 管');
  assert.equal(zmxSessionOfProcess({ env: { ZMX_SESSION: 'cc-ident' } }), null);
  assert.equal(zmxSessionOfProcess({ env: { ...env, ZMX_SESSION: 'ended-long-ago' } }), null);
  assert.equal(zmxSessionOfProcess({ env: {} }), null);

  // 祖先链：碰到会话首进程就是它，不需要环境变量（Codex 的 MCP 服务拿不到这些变量）
  assert.deepEqual(zmxSessionOfProcess({ env: {}, ancestors: [9001, 9000, root, 1] }), mine);
  // 嵌套：zmx 会话里起的 tmux（窗格更近）→ 不算 zmx；tmux 窗格里建的 zmx 会话（会话更近）→ 算 zmx
  assert.equal(zmxSessionOfProcess({ env, ancestors: [9001, 500, root], tmuxPanePids: [500] }), null);
  assert.deepEqual(zmxSessionOfProcess({ env: { ...env, TMUX_PANE: '%1' }, ancestors: [9001, root, 500], tmuxPanePids: [500] }), mine);
  // tmux server 是在 zmx 会话里第一次起的：窗格里带着 ZMX_SESSION，祖先链上却没有 zmx 会话 → 窗格先碰到，不算 zmx
  assert.equal(zmxSessionOfProcess({ env, ancestors: [9001, 500, 1], tmuxPanePids: [500] }), null);

  // 真进程：会话里的 shell 的祖先链确实经过会话首进程
  assert.equal(ancestorsOf(root)[0], root);
  zmxIso.zmx(['kill', 'cc-ident']);
});
