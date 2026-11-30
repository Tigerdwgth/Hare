// tests/zmx-default-backend.test.mts
// 默认后端翻转成 zmx 之后各种配置组合的实际行为（docs/terminal-backends.md「默认后端与向前兼容」）。全部是真组件：
// 真 relay + 真 daemon 子进程（helpers/daemon-rig.mts）、私有 zmx socket 目录、私有 tmux server、按浏览器协议登录的 ws 客户端。
//
//   1. 默认配置（不写 terminal.backend）但找不到 zmx：daemon 启动报错退出，文案里有「装 zmx」与「改回 tmux」两条出路；
//      `--daemon status` 的自检与 `hare service install` 的预检给出同样的结论（不碰 launchd / systemd）。
//   2. 默认配置 + 已有 tmux 会话：新建的会话落在 zmx；已有的 tmux 会话与新的 zmx 会话都能列出、附着、输入、关闭。
//   3. 显式写 tmux：新建的会话落在 tmux；还活着的 zmx 会话照常列出。
//   4. 没装 tmux 的机器 + 默认配置：daemon 正常起来、会话进 zmx，日志里没有任何 tmux 相关的报错。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createIsolatedZmx, realZmxPath, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import { createIsolatedTmux } from './helpers/legacy.mts';
import type { IsolatedTmux } from './helpers/legacy.mts';
import { CLI, createDaemonRig, sleep, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';

const MACHINE = 'zmx-default';
const SERVICE = path.resolve(import.meta.dirname, '..', 'lib', 'service.js');
const tmuxOrNull = createIsolatedTmux('vzd-');
const skip: string | false = !tmuxOrNull ? '本机没有 tmux' : zmxSkipReason();
// 跳过时是 null：用例都带 skip，不会碰
const tmuxIso = tmuxOrNull as IsolatedTmux;
const zmxIso = (skip ? null : createIsolatedZmx('hzd-')) as IsolatedZmx;
let rig: DaemonRig;

/** 某个 PATH 下 `command -v <名字>` 找不找得到。 */
const findsOn = (pathEnv: string, name: string): boolean => spawnSync('/bin/sh', ['-c', `command -v ${name}`], { env: { PATH: pathEnv } }).status === 0;

/** 浏览器往会话里敲一行，等输出里出现 pattern（去掉回显的那一行）。 */
async function ask(sessionId: string, text: string, pattern: RegExp): Promise<RegExpExecArray> {
  const at = rig.browser.msgs.length;
  rig.toRelay({ type: 'terminal_input', sessionId, data: Buffer.from(`${text}\r`).toString('base64') });
  return until(() => pattern.exec(rig.ptyText(sessionId, at).replace(text, '')), `${sessionId}：${text} 的输出`);
}

const zmxHas = (real: string): boolean => zmxIso.names().includes(real);
const tmuxHas = (name: string): boolean => tmuxIso.tmux(['has-session', '-t', `=${name}`]).status === 0;

before(async () => {
  if (skip) return;
  rig = await createDaemonRig({ machine: MACHINE, prefix: 'vzd-data-', zmx: zmxIso, tmux: tmuxIso, owned: ['oldtmux', 'fresh', 'viatmux', 'leftover', 'notmux'] });
  // 升级之前就在跑的 tmux 会话（私有 server）
  assert.equal(tmuxIso.tmux(['new-session', '-d', '-s', 'cc-oldtmux', '-c', rig.data, '-x', '120', '-y', '40', '/bin/sh'], { env: rig.env(), stdio: 'ignore' }).status, 0);
});

after(async () => {
  if (skip) { tmuxOrNull?.kill(); return; }
  try {
    await rig?.close();
  } finally {
    zmxIso.kill();   // 逐个 zmx kill 本目录里的会话；rig.close() 出错也照样收
    tmuxIso.kill();
  }
});

test('默认配置但找不到 zmx：daemon 启动报错退出，文案给出两条出路；--daemon status 自检、service install 预检结论一致', (t) => {
  const zmx = realZmxPath();
  const pathEnv = `${path.dirname(process.execPath)}:/usr/bin:/bin`;
  if (findsOn(pathEnv, 'zmx')) {
    t.skip(`zmx 装在 node 或系统目录里（${zmx}），造不出「PATH 里没有 zmx」的环境`);
    return;
  }
  const home = fs.mkdtempSync('/tmp/hzd-nozmx-');
  const sockets = fs.mkdtempSync('/tmp/hzn-');
  try {
    const config = path.join(home, 'config.json');
    // 默认配置：没有 terminal 段
    fs.writeFileSync(config, JSON.stringify({
      machineId: 'nozmx', centralServer: { enabled: true, url: 'ws://127.0.0.1:9/ws', machineToken: 'unused', machineId: 'nozmx' },
    }));
    const env: NodeJS.ProcessEnv = {
      HOME: home, HARE_HOME: home, HARE_ZMX_DIR: sockets, HARE_ZMX_GUARD: '1', PATH: pathEnv, LANG: 'en_US.UTF-8',
      HARE_TMUX_SOCKET: path.join(home, 'no-tmux.sock'), HARE_TMUX_GUARD: '1',
    };
    const start = spawnSync(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env, encoding: 'utf8', input: '', timeout: 20000 });
    assert.equal(start.status, 1, start.stdout + start.stderr);
    const lead = `启动失败: 新建会话的默认后端已经是 zmx（${config} 里没有写 terminal.backend）。daemon 的 PATH 里找不到 zmx。（PATH=${pathEnv}）`;
    assert.ok(start.stderr.includes(lead), start.stderr);
    assert.match(start.stderr, /二选一，然后重启 daemon（已有的 tmux 会话两种做法下都照常可用）/);
    assert.match(start.stderr, /1\. 装 zmx（需要 ≥ 1\.0\.0，Hare 实测 1\.0\.2；请固定版本/);
    assert.match(start.stderr, /https:\/\/zmx\.sh\/a\/zmx-1\.0\.2-(macos|linux)-(aarch64|x86_64)\.tar\.gz|没有官方二进制/);
    assert.ok(start.stderr.includes(`2. 继续用 tmux：在 ${config} 里写 "terminal": { "backend": "tmux" }`), start.stderr);
    assert.equal(fs.existsSync(path.join(home, 'daemon.pid')), false, 'daemon 没有起来');

    const status = spawnSync(process.execPath, [CLI, '--daemon', 'status'], { env, encoding: 'utf8', input: '', timeout: 20000 });
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /新建会话的终端后端: zmx（默认值，配置文件里没有写 terminal\.backend）/);
    assert.match(status.stdout, /❌ 新建会话的默认后端已经是 zmx.*当前 PATH 里找不到 zmx/);
    assert.ok(status.stdout.includes('"terminal": { "backend": "tmux" }'), status.stdout);

    // service install 的预检：在子进程里只调预检函数（不调 installService，不碰 launchd / systemd）
    const probe = `try { require(${JSON.stringify(SERVICE)}).assertTerminalBackendReady(); console.log('ready'); } catch (e) { console.log(e.message); }`;
    const pre = spawnSync(process.execPath, ['-e', probe], { env, encoding: 'utf8', timeout: 20000 });
    assert.match(pre.stdout, /^没有安装托管。新建会话的默认后端已经是 zmx.*托管单元的 PATH 里找不到 zmx/);

    // 显式写 tmux：这些检查都放行（daemon 不再要求 zmx）
    fs.writeFileSync(config, JSON.stringify({ terminal: { backend: 'tmux' } }));
    assert.equal(spawnSync(process.execPath, ['-e', probe], { env, encoding: 'utf8', timeout: 20000 }).stdout.trim().split('\n').pop(), 'ready');
    const tmuxStatus = spawnSync(process.execPath, [CLI, '--daemon', 'status'], { env, encoding: 'utf8', input: '', timeout: 20000 });
    assert.match(tmuxStatus.stdout, /新建会话的终端后端: tmux（配置文件里显式指定）/);
    assert.doesNotMatch(tmuxStatus.stdout, /终端后端[\s\S]*❌/, '显式 tmux 的机器不报 zmx 的问题');
    assert.deepEqual(fs.readdirSync(sockets), [], '自检不建 zmx 的 socket 目录里的任何东西');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(sockets, { recursive: true, force: true });
  }
});

test('默认配置 + 已有 tmux 会话：新会话落在 zmx；tmux 与 zmx 会话都能列出、附着、输入、关闭', { skip }, async () => {
  rig.writeConfig();
  const status = spawnSync(process.execPath, [CLI, '--daemon', 'status'], { env: rig.env(), encoding: 'utf8', input: '', timeout: 20000 });
  assert.match(status.stdout, /zmx: .*zmx \d+\.\d+\.\d+（需要 ≥ 1\.0\.0，实测 1\.0\.2）✅/, '自检：装着可用的 zmx');
  await rig.startDaemon();
  await until(() => rig.sessionOf('oldtmux'), '已有的 tmux 会话进列表');
  assert.equal('backend' in (rig.sessionOf('oldtmux') as object), false, 'tmux 会话的列表项与从前一样');

  rig.toRelay({ type: 'open_terminal', sessionId: 'fresh', cols: 100, rows: 30, command: ['/bin/sh'], cwd: rig.data });
  await until(() => rig.sessionOf('fresh'), '新会话进列表');
  assert.equal(rig.sessionOf('fresh')?.backend, 'zmx');
  assert.equal(zmxHas('cc-fresh'), true, '会话建在 zmx 里');
  assert.equal(tmuxHas('cc-fresh'), false, 'tmux 里没有');
  assert.equal((await ask('fresh', 'echo "z[$ZMX_SESSION]"', /z\[(.*?)\]/))[1], 'cc-fresh');

  rig.toRelay({ type: 'open_terminal', sessionId: 'oldtmux', cols: 100, rows: 30 });
  assert.equal((await ask('oldtmux', 'echo "t[$((40+2))]"', /t\[(\d+)\]/))[1], '42', '已有的 tmux 会话照常附着、输入');
  assert.equal(tmuxHas('cc-oldtmux'), true);

  rig.toRelay({ type: 'stop_terminal', sessionId: 'oldtmux' });
  rig.toRelay({ type: 'stop_terminal', sessionId: 'fresh' });
  await until(() => !tmuxHas('cc-oldtmux') && !zmxHas('cc-fresh'), '两种会话都关掉了');
  await until(() => !rig.sessionOf('oldtmux') && !rig.sessionOf('fresh'), '列表里都没有了');
});

test('显式写 tmux：新会话落在 tmux；还活着的 zmx 会话照常列出、可以关闭', { skip }, async () => {
  await rig.stopDaemon();
  zmxIso.start('cc-leftover', ['sleep', '600'], { cwd: rig.data, env: rig.env() });
  rig.writeConfig({ terminal: { backend: 'tmux' } });
  await rig.startDaemon();
  await until(() => rig.sessionOf('leftover'), '切到 tmux 之前的 zmx 会话照常列出');
  assert.equal(rig.sessionOf('leftover')?.backend, 'zmx');

  rig.toRelay({ type: 'open_terminal', sessionId: 'viatmux', cols: 100, rows: 30, command: ['/bin/sh'], cwd: rig.data });
  await until(() => rig.sessionOf('viatmux'), '新会话进列表');
  assert.equal(tmuxHas('cc-viatmux'), true, '会话建在 tmux 里');
  assert.equal(zmxHas('cc-viatmux'), false);
  assert.equal('backend' in (rig.sessionOf('viatmux') as object), false);
  assert.equal((await ask('viatmux', 'echo "v[$((6*7))]"', /v\[(\d+)\]/))[1], '42');

  rig.toRelay({ type: 'stop_terminal', sessionId: 'viatmux' });
  rig.toRelay({ type: 'stop_terminal', sessionId: 'leftover' });
  await until(() => !tmuxHas('cc-viatmux') && !zmxHas('cc-leftover'), '两种会话都关掉了');
});

test('没装 tmux 的机器 + 默认配置：daemon 正常起来，会话进 zmx，日志里没有 tmux 相关的报错', { skip }, async () => {
  await rig.stopDaemon();
  // PATH：一个目录，里面是当前 PATH 上**除了 tmux 之外**所有命令的软链接（同名取 PATH 里靠前的那个）。
  // 不能整目录去掉装着 tmux 的目录：Linux 上 tmux 装在 /usr/bin，和 bash / ps 等 daemon 要用的命令在一起
  // （macOS 上 tmux 在 /opt/homebrew/bin，整目录去掉碰巧没事）。
  // 「已经链过」按名字记，不能用 fs.existsSync(link)：它跟随软链接，PATH 里的悬空软链接（GitHub 的 Ubuntu runner 上
  // /usr/bin 就有，而 /bin 又指向 /usr/bin，同一个名字会遇到两次）链过一次之后仍判为不存在，第二次 symlink 报 EEXIST。
  const noTmux = path.join(rig.data, 'no-tmux-bin');
  fs.mkdirSync(noTmux);
  const linked = new Set<string>(['tmux']);
  const dirs = [path.dirname(zmxIso.real), path.dirname(process.execPath), ...(process.env.PATH || '').split(':')];
  for (const dir of dirs.filter((d) => d && d !== tmuxIso.shimDir && fs.existsSync(d))) {
    for (const name of fs.readdirSync(dir)) {
      if (linked.has(name)) continue;
      linked.add(name);
      fs.symlinkSync(path.join(dir, name), path.join(noTmux, name));
    }
  }
  const pathEnv = noTmux;
  assert.equal(findsOn(pathEnv, 'tmux'), false, '前提：这个 PATH 里找不到 tmux');
  for (const cmd of ['zmx', 'bash', 'ps']) assert.equal(findsOn(pathEnv, cmd), true, `前提：这个 PATH 里找得到 ${cmd}`);

  rig.writeConfig();
  const logFrom = rig.logMark();
  await rig.startDaemon({ PATH: pathEnv });
  rig.toRelay({ type: 'open_terminal', sessionId: 'notmux', cols: 100, rows: 30, command: ['/bin/sh'], cwd: rig.data });
  const ptyErrors = (): string => rig.browser.msgs.filter((m) => m.type === 'pty_error').map((m) => m.error).join('\n');
  await until(() => rig.sessionOf('notmux'), '新会话进列表', 15000, ptyErrors);
  assert.equal(rig.sessionOf('notmux')?.backend, 'zmx');
  assert.equal((await ask('notmux', 'echo "n[$((3+4))]"', /n\[(\d+)\]/))[1], '7');
  await sleep(6000);   // 让状态轮询（2.5 秒一轮）跑上两轮
  rig.toRelay({ type: 'stop_terminal', sessionId: 'notmux' });
  await until(() => !zmxHas('cc-notmux'), 'zmx 会话关掉了');
  const log = rig.logSince(logFrom);
  assert.doesNotMatch(log, /tmux|ENOENT|spawn/i, `日志里不该有 tmux 的报错：\n${log}`);
});
