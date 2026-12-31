// tests/daemon-pid.test.js
// daemon 的 pid 文件判活与日志转存。
//
// 为什么这层要有测试：2026-07-30 的事故是「pid 文件被一个**不是 daemon** 的进程占住」，
// launchd 每次拉起新实例都判「已在运行」直接退出，真正的 ws-client 从没启动过，
// 而 `--daemon status` 还显示运行中。判活只看 `kill(pid, 0)`
// 是不够的 —— PID 会被系统复用。
//
// 这里不起真 daemon：用「当前测试进程」当「活着但不是 daemon 的 PID」，
// 它的命令行是 `node --test ...`，正是那次事故里的形态。

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-daemon-pid-'));
let daemon;

before(() => {
  process.env.HARE_HOME = TMP;
  daemon = require('../lib/daemon');
});

after(() => {
  delete process.env.HARE_HOME;
  fs.rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(TMP, 'daemon.pid'), { force: true });
  fs.rmSync(path.join(TMP, 'daemon.log'), { force: true });
  fs.rmSync(path.join(TMP, 'daemon.log.1'), { force: true });
});

const writePidFile = (content) => fs.writeFileSync(daemon.getPidPath(), content, 'utf-8');

/** 一个肯定不存在的 PID（取一个极大值，系统不会分配到）。 */
const DEAD_PID = 4194304;

test('读 pid 文件：新格式是 JSON，老格式的裸数字也必须认（现网三台写的都是裸数字）', () => {
  writePidFile(JSON.stringify({ pid: 4242, cmd: 'hare-daemon', startedAt: 1 }));
  assert.deepStrictEqual(daemon.readPidFile(), { pid: 4242, cmd: 'hare-daemon', startedAt: 1 });

  writePidFile('4242\n');
  assert.deepStrictEqual(daemon.readPidFile(), { pid: 4242, cmd: null, startedAt: null });
});

test('pid 文件不存在 / 是空的 / 是垃圾 → 读成 null，不抛', () => {
  assert.strictEqual(daemon.readPidFile(), null);
  writePidFile('');
  assert.strictEqual(daemon.readPidFile(), null);
  writePidFile('这不是 pid');
  assert.strictEqual(daemon.readPidFile(), null);
});

test('进程已经没了 → 不算在跑，并把陈旧的 pid 文件清掉', () => {
  writePidFile(String(DEAD_PID));
  assert.strictEqual(daemon.isRunning(), false);
  assert.strictEqual(fs.existsSync(daemon.getPidPath()), false, '陈旧 pid 文件必须清掉，否则托管者永远不敢拉起');
});

test('PID 活着但不是 daemon（被复用 / 被别的进程占住）→ 不算在跑，pid 文件也清掉', () => {
  // 当前测试进程的命令行是 `node --test ...`，没有 cli.js / --daemon
  assert.strictEqual(daemon.processLooksLikeDaemon(process.pid), false);
  writePidFile(String(process.pid));
  assert.strictEqual(daemon.isRunning(), false, '这正是 2026-07-30 那次「假运行中」');
  assert.strictEqual(fs.existsSync(daemon.getPidPath()), false);
});

test('真 daemon 的命令行形态会被认出来', () => {
  // 起一个长命的 node，命令行里带 cli.js 和 --daemon（不真跑 daemon 逻辑）
  const fakeCli = path.join(TMP, 'cli.js');
  fs.writeFileSync(fakeCli, 'setTimeout(() => {}, 60000);', 'utf-8');
  const child = spawn(process.execPath, [fakeCli, '--daemon', 'start', '--foreground'], { stdio: 'ignore' });
  try {
    // 等它真的被 exec 出来（ps 才看得到命令行）
    const deadline = Date.now() + 5000;
    let ok = false;
    while (Date.now() < deadline) {
      if (daemon.processLooksLikeDaemon(child.pid)) { ok = true; break; }
    }
    assert.strictEqual(ok, true, 'ps 里带 cli.js + --daemon 的进程应判为 daemon');

    writePidFile(JSON.stringify({ pid: child.pid, cmd: 'hare-daemon', startedAt: Date.now() }));
    assert.strictEqual(daemon.isRunning(), true);
    assert.strictEqual(fs.existsSync(daemon.getPidPath()), true, '真在跑时不能删 pid 文件');
  } finally {
    child.kill('SIGKILL');
  }
});

test('被 launchd / systemd 拉起时留在前台 —— 哪怕 unit 里没写 --foreground', () => {
  // 老机器上装的还是不带 --foreground 的 unit。如果这时按「默认脱离」执行，
  // 主进程 fork 完就退，托管者会当它崩了、原地刷屏重启。
  const notSystemd = () => 'bash';
  assert.strictEqual(daemon.shouldRunForeground({ env: { XPC_SERVICE_NAME: 'com.hare.daemon' }, ppid: 1, parentName: notSystemd }), true, 'launchd 的 job：父进程是 PID 1');
  assert.strictEqual(daemon.shouldRunForeground({ env: { INVOCATION_ID: 'abc' }, ppid: 1, parentName: notSystemd }), true, 'system 级 systemd 单元');
  assert.strictEqual(daemon.shouldRunForeground({ env: {}, ppid: 1, parentName: notSystemd }), true, 'PPID=1 说明已被 init 收养');
  const parents = [];
  const userManager = (ppid) => { parents.push(ppid); return 'systemd'; };
  assert.strictEqual(daemon.shouldRunForeground({ env: { INVOCATION_ID: 'abc' }, ppid: 2345, parentName: userManager }), true, 'systemd --user 单元：父进程是用户级 systemd');
  assert.deepStrictEqual(parents, [2345]);
});

test('人在 shell 里敲 start 时脱离到后台（XPC_SERVICE_NAME 在 shell 里是 "0"）', () => {
  const shell = () => 'zsh';
  assert.strictEqual(daemon.shouldRunForeground({ env: { XPC_SERVICE_NAME: '0' }, ppid: 4321, parentName: shell }), false);
  assert.strictEqual(daemon.shouldRunForeground({ env: {}, ppid: 4321, parentName: shell }), false);
  // 显式参数始终优先
  assert.strictEqual(daemon.shouldRunForeground({ foreground: true, env: {}, ppid: 4321, parentName: shell }), true);
});

test('从托管进程继承来的环境变量不算：托管的 daemon 开的会话里、systemd 服务里的 CI 里敲 start 照样脱离', () => {
  // XPC_SERVICE_NAME / INVOCATION_ID / JOURNAL_STREAM 会传给子孙进程。只凭它们判，`hare join --no-service`
  // 等 `--daemon start` 退出时就永远等不到（2026-11-30 CI 在 GitHub 的 runner 上挂了一个半小时）。
  const inherited = { XPC_SERVICE_NAME: 'com.hare.daemon', INVOCATION_ID: 'abc', JOURNAL_STREAM: '8:123' };
  assert.strictEqual(daemon.shouldRunForeground({ env: inherited, ppid: 4321, parentName: () => 'node' }), false);
  assert.strictEqual(daemon.shouldRunForeground({ env: inherited, ppid: 4321, parentName: () => null }), false, '读不到父进程名（macOS）');
  assert.strictEqual(daemon.shouldRunForeground({ env: { JOURNAL_STREAM: '8:123' }, ppid: 2345, parentName: () => 'systemd' }), false, '没有 INVOCATION_ID 就不是 systemd 拉起的单元');
});

test('日志超限才转存，且只留一份备份', () => {
  const logPath = daemon.getLogPath();
  fs.writeFileSync(logPath, 'x'.repeat(100), 'utf-8');
  assert.strictEqual(daemon.rotateLogIfBig(1024), false, '没超限不该动');
  assert.strictEqual(fs.existsSync(`${logPath}.1`), false);

  assert.strictEqual(daemon.rotateLogIfBig(50), true);
  assert.strictEqual(fs.existsSync(logPath), false, '转存后当前日志文件让位给新进程');
  assert.strictEqual(fs.readFileSync(`${logPath}.1`, 'utf-8').length, 100);
});

test('没有日志文件时转存是无害的空操作（新机器第一次启动）', () => {
  assert.strictEqual(daemon.rotateLogIfBig(1), false);
});

// stop 也要先核对 PID：daemon 崩溃时 pid 文件留在原地，PID 被复用后直接 SIGTERM 会杀掉不相干的进程。
// 两条都用真子进程：一个普通的 sleep 当「复用了 PID 的别人」，一个命令行带 cli.js --daemon 的当 daemon。
const http = require('node:http');
const { createIsolatedZmx, zmxSkipReason } = require('./helpers/isolated-zmx.mts');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('stopDaemon：pid 文件指向的进程不是 daemon → 不发信号，只清掉陈旧的 pid 文件', async () => {
  const bystander = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    writePidFile(JSON.stringify({ pid: bystander.pid, cmd: 'hare-daemon', startedAt: 1 }));
    assert.strictEqual(daemon.stopDaemon(), false);
    await new Promise(r => setTimeout(r, 200));
    assert.strictEqual(alive(bystander.pid), true, '不相干的进程被 SIGTERM 了');
    assert.strictEqual(fs.existsSync(daemon.getPidPath()), false);
  } finally {
    bystander.kill('SIGKILL');
  }
});

test('stopDaemon：确实是 daemon 时照常发 SIGTERM', async () => {
  const fake = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'fake/bin/cli.js', '--daemon', 'start'], { stdio: 'ignore' });
  const exited = new Promise(r => fake.once('exit', (code, signal) => r(signal)));
  try {
    await new Promise(r => setTimeout(r, 200));
    writePidFile(JSON.stringify({ pid: fake.pid, cmd: 'hare-daemon', startedAt: 1 }));
    assert.strictEqual(daemon.stopDaemon(), true);
    assert.strictEqual(await exited, 'SIGTERM');
    assert.strictEqual(fs.existsSync(daemon.getPidPath()), false);
  } finally {
    fake.kill('SIGKILL');
  }
});

test('旧 daemon 卡住、退得慢：stop 之后新 daemon 已经写了自己的 pid，旧的退出时不删它', { skip: zmxSkipReason() }, async (t) => {
  const home = path.join(TMP, 'home');
  fs.mkdirSync(home);
  const zmx = createIsolatedZmx('hpid-');
  // daemon 发出 WebSocket 握手时，信号处理已经装好（同一段同步代码里）
  const relay = http.createServer().listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const connected = once(relay, 'upgrade');
  t.after(() => { zmx.kill(); relay.closeAllConnections(); relay.close(); });
  fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({
    centralServer: { enabled: true, url: `ws://127.0.0.1:${relay.address().port}`, machineToken: 't', machineId: 'workbox' },
    directTerminal: false, usage: { autoReport: false }, terminal: { zmx: { socketDir: zmx.dir } },
  }));
  const old = spawn(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), '--daemon', 'start', '--foreground'], {
    env: { PATH: `${path.dirname(zmx.real)}:${process.env.PATH}`, HOME: home, TMPDIR: os.tmpdir(), HARE_HOME: TMP, ZMX_DIR: zmx.dir }, stdio: 'ignore',
  });
  const exited = new Promise(r => old.once('exit', (code) => r(code)));
  try {
    assert.strictEqual(await Promise.race([connected.then(() => 'connected'), exited]), 'connected');
    assert.strictEqual(daemon.readPidFile().pid, old.pid);
    old.kill('SIGSTOP');   // 正卡在同步的扫描里
    assert.strictEqual(daemon.stopDaemon(), true);
    assert.strictEqual(daemon.readPidFile(), null, 'stop 之后马上就能再 start');
    writePidFile(JSON.stringify({ pid: process.pid, cmd: 'hare-daemon', startedAt: 1 }));
    old.kill('SIGCONT');
    assert.strictEqual(await exited, 0);
    assert.strictEqual(daemon.readPidFile()?.pid, process.pid);
  } finally {
    old.kill('SIGKILL');
  }
});

test('停掉 daemon 等到它退出为止：没人回收的僵尸（容器的 1 号进程是 sleep 时）不算还在跑', async () => {
  const { stopDaemonAndWait } = require('../lib/daemon-pid.mts');
  const script = path.join(TMP, 'cli.js');
  fs.writeFileSync(script, 'setInterval(() => {}, 1000)');
  // sh 起了它就换成 sleep，sleep 不回收子进程
  const parent = spawn('/bin/sh', ['-c', '"$0" "$1" --daemon start & echo $!; exec sleep 60', process.execPath, script], { stdio: ['ignore', 'pipe', 'inherit'] });
  let pid;
  try {
    pid = Number(String((await once(parent.stdout, 'data'))[0]));
    writePidFile(String(pid));
    const started = Date.now();
    assert.strictEqual(await stopDaemonAndWait(), pid);
    assert.ok(Date.now() - started < 5000, '没有等满 10 秒');
    assert.doesNotThrow(() => process.kill(pid, 0), 'PID 还占着');
  } finally {
    if (pid) process.kill(pid, 'SIGKILL');   // 没停成时它还在跑，占着输出，整个测试就等不到头
    parent.kill();
  }
});
