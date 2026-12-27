import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createIsolatedZmx, zmxSkipReason, realZmxPath } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import { ptyManagerModule } from './helpers/legacy.mts';
import type { PtyManagerLike } from './helpers/legacy.mts';
import * as terminal from '../lib/terminal/index.mts';
import { terminalSettings } from '../lib/terminal/settings.mts';
import { zmxSessionOfProcess } from '../lib/terminal/identity.mts';
import { ancestorsOf, processRows } from '../lib/terminal/proc.mts';
import type { ListedSession, Pane } from '../lib/terminal/types.mts';

const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const RAW = path.join(import.meta.dirname, 'fixtures', 'raw-input.mts');
const skip = zmxSkipReason();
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

function newManager(): PtyManagerLike {
  const pm = new (ptyManagerModule().PtyManager)();
  managers.push(pm);
  return pm;
}

/** 某个会话的窗格（断言它存在）。 */
const zmxPane = async (name: string): Promise<Pane> => (await terminal.snapshotPanes()).get(name)?.[0] as Pane;
const named = async (name: string): Promise<terminal.zmx.ZmxEntry | undefined> => terminal.zmx.findByName(name, await terminal.zmx.list());

before(() => {
  fs.mkdirSync(hareHome, { recursive: true });
  process.env.HARE_HOME = hareHome;
  process.env.SHELL = '/bin/sh';   // 会话里的登录 shell：不读用户的 zsh / bash 配置
  if (skip) return;
  zmxIso.useInProcess();
});

after(() => {
  for (const pm of managers) pm.destroyAll();
  if (!skip) zmxIso.kill();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(work, { recursive: true, force: true });
});

test('socket 目录在进程内固定，配置改写后新进程才采用新目录', () => {
  const configFile = path.join(hareHome, 'config.json');
  const first = path.join(work, 'first');
  const second = path.join(work, 'second');
  const config = (socketDir: string) => JSON.stringify({ terminal: { zmx: { socketDir } } });
  fs.writeFileSync(configFile, config(first));
  try {
    assert.equal(terminalSettings().zmxSocketDir, first);
    fs.writeFileSync(configFile, '{');
    assert.equal(terminalSettings().zmxSocketDir, first);
    fs.writeFileSync(configFile, config(second));
    assert.equal(terminalSettings().zmxSocketDir, first);
    const next = spawnSync(process.execPath, ['-p', "require('./lib/terminal/settings.mts').terminalSettings().zmxSocketDir"], {
      cwd: ROOT, env: { ...process.env, HOME: work, HARE_HOME: hareHome }, encoding: 'utf8',
    });
    assert.equal(next.status, 0, next.stderr);
    assert.equal(next.stdout.trim(), second);
  } finally {
    fs.unlinkSync(configFile);
  }
});

test('status hook 在 daemon 从未启动的机器上跳过 zmx，socket 目录仍由 daemon 创建', { skip }, () => {
  const dir = path.join(work, 'uninitialized');
  const worker = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'status.js'), '--worker'], {
    env: zmxIso.env({ HOME: work, HARE_HOME: hareHome, HARE_ZMX_DIR: dir, HARE_HOOK_ANCESTORS: '', HARE_AGENT: 'claude' }),
    encoding: 'utf8',
  });
  assert.equal(worker.status, 0, worker.stderr);
  assert.equal(fs.existsSync(dir), false);
});

test('网页终端（PtyManager）在 zmx 下：新建 / 输出 / 输入 / 调尺寸 / 第二个观众补屏', { skip }, async () => {
  const pm = newManager();
  const cwd = fs.mkdtempSync(path.join(work, 'web-'));
  let out1 = '';
  const opened = await pm.create('web', { cols: 100, rows: 30, command: ['/bin/sh'], cwd, onData: (d: string) => { out1 += d; } });
  assert.deepEqual(opened, { isNew: true });
  // create 返回时会话已经在列表里（调用方紧接着重扫会话列表）
  const entry = await named('cc-web');
  assert.equal(entry?.real, 'cc-web');
  assert.equal(entry?.tool, 'sh', '新建时记下工具名');
  assert.equal(pm._sessions.has('web'), true);

  const ask = async (text: string, pattern: RegExp, sink: () => string = () => out1): Promise<RegExpExecArray> => {
    const from = sink().length;
    pm.write('web', `${text}\r`);
    return until(() => pattern.exec(sink().slice(from).replace(text, '')), `${text} 的输出`);
  };
  assert.equal((await ask('pwd', /\/[^\r\n]*web-[^\r\n]*/))[0], cwd, '落在指定目录');
  assert.equal((await ask('echo "[$ZMX_SESSION]"', /\[(.*?)\]/))[1], 'cc-web', '会话里有 ZMX_SESSION');
  assert.equal((await ask('stty size', /(\d+) (\d+)/))[0], '30 100', '会话尺寸 = 请求的尺寸');

  await pm.resize('web', 90, 25);
  await until(async () => (await ask('stty size', /(\d+) (\d+)/))[0] === '25 90', '调尺寸生效');

  // 第二个观众：老观众先收到 RIS（清掉自己那份历史），两个观众都拿到回放（历史 + 当前屏）
  pm.write('web', 'echo marker-$((40+2))\r');
  await until(() => out1.includes('marker-42'), '标记行输出');
  let out2 = '';
  assert.deepEqual(await pm.create('web', { cols: 80, rows: 24, onData: (d: string) => { out2 += d; } }), { isNew: false });
  await until(() => out2.includes('marker-42'), '新观众拿到回放（含历史）');
  assert.equal(out2.slice(0, out2.indexOf('\x1bc')).includes('marker-42'), false, '回放之前先收到 RIS：清掉已经在看的那份历史，回放不会叠成两份');
  assert.equal(out2.split('marker-42').length - 1, 1, '历史只放一遍');
  await until(async () => (await ask('stty size', /(\d+) (\d+)/, () => out2))[0] === '24 80', '会话换成新观众的尺寸');

  // 关掉网页终端：会话照常活着；再开是 attach 不是新建
  await pm.destroy('web');
  await until(async () => (await named('cc-web'))?.clients === 0, '客户端断开');
  let out3 = '';
  assert.deepEqual(await pm.create('web', { cols: 100, rows: 30, onData: (d: string) => { out3 += d; } }), { isNew: false });
  await until(() => out3.includes('marker-42'), '重新打开拿到历史');

  // 停止会话
  assert.equal(await pm.stopSession('web'), 'cc-web');
  assert.equal(await named('cc-web'), undefined);
  assert.equal(pm._sessions.has('web'), false);
});

test('停止 zmx：kill 找不到 socket 时保留终端，恢复后可重试并确认 socket 消失', { skip }, async () => {
  const pm = newManager();
  zmxIso.start('workbox', ['/bin/sh']);
  let output = '';
  await pm.create('workbox', { onData: (data: string) => { output += data; } });
  await until(() => output.includes('$') || output.includes('#'), 'shell prompt on attached PTY');
  const socket = path.join(zmxIso.dir, 'workbox');
  const moved = path.join(work, 'workbox');
  fs.renameSync(socket, moved);
  try {
    await assert.rejects(pm.stopSession('workbox'), /SessionNotFound/);
    assert.equal(pm._sessions.has('workbox'), true);
    pm.write('workbox', 'echo alive-$((6*7))\r');
    await until(() => output.includes('alive-42'), 'failed stop preserves attached PTY input and output');
  } finally {
    fs.renameSync(moved, socket);
  }
  assert.equal(zmxIso.zmx(['get', 'workbox']).status, 0);
  assert.equal(await pm.stopSession('workbox'), 'workbox');
  assert.equal(fs.existsSync(socket), false);
});

test('新建带命令的会话：命令退出后落回登录 shell，列表里的工具名取自命令', { skip }, async () => {
  const pm = newManager();
  const log = path.join(work, 'cmd.log');
  process.env.RAW_INPUT_LOG = log;
  try {
    let out = '';
    await pm.create('agentish', { cols: 100, rows: 30, command: [process.execPath, RAW], cwd: work, onData: (d: string) => { out += d; } });
    await until(() => out.includes('raw-input ready'), '命令跑起来');
    const listed = (await terminal.listSessions()).find((s) => s.tmuxName === 'cc-agentish') as ListedSession;
    assert.equal(listed.startCommand, path.basename(process.execPath));
    assert.equal(listed.cwd, work);
    // 「当前命令」= 前台实际在跑的程序。命令是从 bash -l -c 里起的，前台进程组的组长是那层 bash，要往下看到它同组的子进程
    // （proc.foregroundCommand）—— 报成 bash 的话，投递门控会把正在跑 agent 的会话当成 shell（not_agent）
    assert.equal((await zmxPane('cc-agentish')).command, path.basename(process.execPath));
    pm.write('agentish', 'typed');
    await until(() => fs.existsSync(log) && Buffer.from(fs.readFileSync(log, 'utf8').trim(), 'base64').toString() === 'typed', '输入到达程序');
    pm.write('agentish', '\x04');
    await until(async () => (await zmxPane('cc-agentish'))?.command === 'sh', '命令退出后回到登录 shell，会话没有跟着命令消失');
    await pm.stopSession('agentish');
  } finally {
    delete process.env.RAW_INPUT_LOG;
  }
});

test('codex 抽鞭子在 zmx 会话上：挂上时屏幕上已有的错误算见过；新的容量错误自动送 continue；换观众重放历史不重复送', { skip }, async () => {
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
    assert.deepEqual(await pm.create('whip', { cols: 100, rows: 30, command: ['codex'], cwd: work, onData: (d: string) => { out += d; } }), { isNew: false });
    await until(() => out.includes('model at capacity'), '回放里带着那行错误');
    await sleep(800);
    assert.deepEqual(received(), [], '挂上之前就在屏幕上的错误不送（用户可能早处理过了）');

    // 新错误：自动送 continue + 回车
    pm.write('whip', 'again\r');
    await until(() => received().length === 2, '新错误后送了 continue');
    assert.deepEqual(received(), ['again', 'continue']);

    // 第二个观众：zmx 把整份回滚（含两行错误）重放给新客户端 —— 都不是新错误，不再送
    let out2 = '';
    await pm.create('whip', { cols: 100, rows: 30, command: ['codex'], onData: (d: string) => { out2 += d; } });
    await until(() => (out2.match(/model at capacity/g) || []).length >= 2, '新观众收到含错误的回放');
    await sleep(800);
    assert.deepEqual(received(), ['again', 'continue'], '重放的旧错误不触发');

    pm.write('whip', 'again\r');
    await until(() => received().length === 4, '再来一个新错误又送一次');
    assert.deepEqual(received(), ['again', 'continue', 'again', 'continue']);
  } finally {
    await pm.stopSession('whip');
  }
});

test('hare zmx：用 Hare 的 socket 目录跑 zmx（用户在自己终端里看到的就是 Dashboard 那一批）；PATH 里没有 zmx 时明确报错', { skip }, () => {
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

test('改名：zmx 会话改的是会话名（标签），不能与已有会话重名', { skip }, async () => {
  const pm = newManager();
  await pm.create('before', { cols: 100, rows: 30, command: ['/bin/sh'], cwd: work, onData: () => {} });
  const pid = (await named('cc-before'))?.pid;
  zmxIso.start('taken', ['sleep', '600']);

  assert.deepEqual(await pm.renameSession('before', 'taken'), {
    ok: false, error: '已存在同名会话: taken', code: 'rename_name_taken', params: { name: 'taken' },
  });
  assert.deepEqual(await pm.renameSession('taken', 'cc-before'), {
    ok: false, error: '已存在同名会话: cc-before', code: 'rename_name_taken', params: { name: 'cc-before' },
  }, '会话名必须唯一');
  assert.deepEqual(await pm.renameSession('nobody-here', 'x'), {
    ok: false, error: '会话不存在: nobody-here', code: 'rename_session_not_found', params: { sessionId: 'nobody-here' },
  });
  assert.deepEqual(await pm.renameSession('before', '重构 登录.页'), { ok: true, oldName: 'cc-before', newName: '重构-登录-页' }, '名字按同一套规则清洗');

  assert.equal(pm._sessions.has('before'), false, '旧 sessionId 的 PTY 断开');
  const entries = await terminal.sessionEntries();
  const renamed = terminal.locate('重构-登录-页', entries);
  assert.deepEqual([renamed.name, renamed.entry?.real], ['重构-登录-页', 'cc-before']);
  assert.equal(terminal.locate('before', entries).entry, undefined, '旧名不再指向它');
  const listed = (await terminal.listSessions()).find((s) => s.tmuxName === '重构-登录-页');
  assert.deepEqual([listed?.sessionIdPrefix, listed?.backend], ['重构-登录-页', 'zmx']);
  // 用新名重新打开：还是原来那个会话
  let out = '';
  assert.deepEqual(await pm.create('重构-登录-页', { cols: 100, rows: 30, onData: (d: string) => { out += d; } }), { isNew: false });
  // 会话首进程是包着命令的 bash -l -c，里面的 /bin/sh 是它的子进程
  pm.write('重构-登录-页', 'echo "parent=$PPID"\r');
  await until(() => out.includes(`parent=${pid}`), '改名后还是同一个会话');

  assert.equal(await pm.stopSession('重构-登录-页'), '重构-登录-页');
  assert.equal(terminal.zmx.findByReal('cc-before', await terminal.zmx.list()), undefined);
  zmxIso.zmx(['kill', 'taken']);
});

test('already running zmx session hooks identify the pane with their inherited binary when PATH has no zmx', { skip }, async () => {
  const name = 'workbox-hook';
  const ipcDir = fs.mkdtempSync(path.join(work, 'ipc-'));
  zmxIso.start(name, ['sleep', '600']);
  try {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'hooks', 'status.js')], {
      input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'started-conversation', cwd: work }),
      encoding: 'utf8',
      env: zmxIso.env({ HARE_LOCAL_MIGRATION_ZMX: zmxIso.real, PATH: work, ZMX_SESSION: name, ZMX_DIR: zmxIso.dir,
        TMUX: undefined, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir }),
    });
    assert.equal(result.status, 0, result.stderr);
    const event = await until(() => fs.readdirSync(ipcDir).find(file => file.endsWith('.json')), 'hook session identity');
    assert.equal(JSON.parse(fs.readFileSync(path.join(ipcDir, event), 'utf8')).tmuxPane, `zmx:${name}`);
  } finally {
    zmxIso.zmx(['kill', name]);
  }
});

test('creating a session under a released display name allocates a separate zmx pane', { skip }, async () => {
  zmxIso.start('cc-reused', ['sleep', '600']);
  assert.equal((await terminal.zmx.renameSession('cc-reused', 'renamed-work')).ok, true);
  const replacement = terminal.zmx.planNew('cc-reused');
  assert.notEqual(replacement.real, 'cc-reused');
  assert.equal((await terminal.zmx.createShellSession('cc-reused', { cwd: work })).ok, true);
  assert.notEqual((await zmxPane('cc-reused')).id, (await zmxPane('renamed-work')).id);
  await terminal.zmx.killSession(replacement.real);
  await terminal.zmx.killSession('cc-reused');
});

test('renaming an attached zmx session by its full name releases its cached aliases', { skip }, async () => {
  const manager = newManager();
  assert.equal((await manager.create('alias-work', { cwd: work, command: ['sleep', '600'] }))?.isNew, true);
  assert.equal((await manager.renameSession('cc-alias-work', 'renamed-work')).ok, true);
  assert.equal(manager._sessions.has('alias-work'), false);
  assert.equal((await manager.create('alias-work', { cwd: work, command: ['sleep', '600'] }))?.isNew, true);
  assert.notEqual((await zmxPane('cc-alias-work')).id, (await zmxPane('renamed-work')).id);
  await manager.stopSession('alias-work');
  await manager.stopSession('renamed-work');
});

test('会话身份（hook / 命令行共用）：按进程祖先认，脱离进程树时按 ZMX_SESSION + ZMX_DIR 认；嵌套时谁近算谁', { skip }, async () => {
  zmxIso.start('cc-ident', ['sleep', '600']);
  await terminal.zmx.renameSession('cc-ident', 'shown-name');
  const { pid: root, createdMs } = (await named('shown-name'))!;
  const mine = { pane: 'zmx:cc-ident', tmuxSession: 'shown-name', pid: root, createdMs, workerLaunchId: undefined };

  // 环境变量：ZMX_DIR 要指着 Hare 的目录；会话得还在
  const env = { ZMX_SESSION: 'cc-ident', ZMX_DIR: zmxIso.dir };
  assert.deepEqual(await zmxSessionOfProcess({ env }), mine, '报的是会话名（改过名的那个），窗格 id 里是 zmx 名');
  assert.equal(await zmxSessionOfProcess({ env: { ...env, ZMX_DIR: '/tmp/somewhere-else' } }), null, '别的 socket 目录里的 zmx 会话不归 Hare 管');
  assert.equal(await zmxSessionOfProcess({ env: { ZMX_SESSION: 'cc-ident' } }), null);
  assert.equal(await zmxSessionOfProcess({ env: { ...env, ZMX_SESSION: 'ended-long-ago' } }), null);
  assert.equal(await zmxSessionOfProcess({ env: {} }), null);

  // 祖先链：碰到会话首进程就是它，不需要环境变量（Codex 的 MCP 服务拿不到这些变量）
  assert.deepEqual(await zmxSessionOfProcess({ env: {}, ancestors: [9001, 9000, root, 1] }), mine);
  // 真进程：会话里的 shell 的祖先链确实经过会话首进程
  assert.equal(ancestorsOf(root, await processRows())[0], root);
  zmxIso.zmx(['kill', 'cc-ident']);
});
