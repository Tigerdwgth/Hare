// tests/messaging-compat.test.js
// 版本不一致时的表现（docs/session-messaging.md 5.4 节），用**真的旧版本**跑：
// 把 git HEAD（上一版本，还没有会话间消息）的 relay / daemon 用 git archive 检出到临时目录，
// node_modules 链到当前检出（依赖没变），旧代码原样运行，不在工作区里换任何文件。
//   旧 relay + 新 daemon：本机 socket 立即回 unsupported（不等超时）
//   新 relay + 旧 daemon（目标机）：send 立即 undeliverable(unsupported_daemon)，read 回 unsupported，ls 里 messaging=false
// 任务看板（docs/agent-tasks.md 3.4 节）同一套：旧 relay 上 `task …` 立即 unsupported；派给旧 daemon 回 unsupported_daemon
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { createIsolatedTmux } = require('./helpers/isolated-tmux');
const { LEGACY_SESSION_ENV } = require('../lib/legacy-names');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasGitHead = spawnSync('git', ['-C', ROOT, 'cat-file', '-e', 'HEAD:packages/server/relay.js']).status === 0;
const tmuxNew = createIsolatedTmux('vmcn-');   // 跑新 daemon 的「机器」
const tmuxOld = createIsolatedTmux('vmco-');   // 跑旧 daemon 的「机器」
// 这组对照测试只在「会话间消息还没提交」的那段开发期有旧版本可比：HEAD 里一旦已经有 agent-messaging.js，
// 仓库历史里就不存在不认识消息协议的 relay / daemon 了（公开仓库的历史是从带消息功能的版本开始的），明确跳过。
const headHasMessaging = spawnSync('git', ['-C', ROOT, 'cat-file', '-e', 'HEAD:packages/server/agent-messaging.js']).status === 0;
const skip = !hasGitHead ? '没有 git 历史'
  : headHasMessaging ? 'HEAD 已包含会话间消息，仓库历史里没有可对照的旧版本'
  : (!tmuxNew || !tmuxOld) ? '本机没有 tmux' : false;

const DATA = skip ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'vmc-data-'));
if (DATA) {
  process.env.DB_PATH = path.join(DATA, 'users.db');
  process.env.JWT_SECRET = 'messaging-compat-secret';
}
const OLD = DATA && path.join(DATA, 'old');
const children = [];

async function until(pred, what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`超时：${what}`);
}

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function startChild(args, env, logName) {
  const log = fs.openSync(path.join(DATA, logName), 'a');
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  children.push(child);
  return child;
}

/** 一台「机器」的目录与环境：独立 HOME / HARE_HOME / IPC 目录 + 自己的私有 tmux。 */
function machineEnv(tmuxEnv, name) {
  const base = path.join(DATA, name);
  const dirs = { home: path.join(base, 'home'), hare: path.join(base, 'hare'), ipc: path.join(base, 'ipc') };
  for (const d of Object.values(dirs)) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const env = (extra = {}) => tmuxEnv.env({
    HOME: dirs.home, HARE_HOME: dirs.hare, CLAUDE_HOOKS_FEISHU_IPC_DIR: dirs.ipc,
    HARE_MACHINE_ID: undefined, TAILSCALE_SOCKS5: undefined, LANG: 'en_US.UTF-8', ...extra,
  });
  const writeConfig = (url, token) => fs.writeFileSync(path.join(dirs.hare, 'config.json'), JSON.stringify({
    machineId: name, centralServer: { enabled: true, url, machineToken: token, machineId: name },
    // 这条测的是 tmux 机器：默认后端已是 zmx（docs/terminal-backends.md），显式选 tmux
    terminal: { backend: 'tmux' },
  }), { mode: 0o600 });
  return { dirs, env, writeConfig };
}

/**
 * 给旧版本（HEAD）进程用的环境。HEAD 还是产品改名前的代码时，它只认旧名字的环境变量（配置根目录等），
 * 照 lib/legacy-names.js 的对照表给每个变量补一份旧名字；HEAD 已经是改名后的代码时多出来的那份没人读。
 */
function forOldVersion(env) {
  const out = { ...env };
  for (const [name, legacy] of Object.entries(LEGACY_SESSION_ENV)) {
    if (out[name] !== undefined) out[legacy] = out[name];
  }
  return out;
}

function msg(tmuxEnv, mEnv, pane, args) {
  return cli(tmuxEnv, mEnv, pane, ['msg', ...args]);
}

function cli(tmuxEnv, mEnv, pane, args) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(process.execPath, [CLI, ...args, '--json'], {
      env: mEnv.env({ TMUX: tmuxEnv.tmuxEnvValue(), TMUX_PANE: pane }), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, json: JSON.parse(out), ms: Date.now() - started }));
  });
}

let newM, oldM;

before(() => {
  if (skip) return;
  // 上一版本（HEAD）的 relay 与 daemon，检出到临时目录
  fs.mkdirSync(OLD);
  const archive = spawnSync('git', ['-C', ROOT, 'archive', 'HEAD', '--', 'packages/server', ':(exclude)packages/server/frontend',
    'lib', 'bin', 'hooks', 'package.json'], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(archive.status, 0);
  assert.equal(spawnSync('tar', ['-x', '-C', OLD], { input: archive.stdout }).status, 0);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(OLD, 'node_modules'));
  fs.symlinkSync(path.join(ROOT, 'packages', 'server', 'node_modules'), path.join(OLD, 'packages', 'server', 'node_modules'));
  assert.ok(!fs.existsSync(path.join(OLD, 'packages', 'server', 'agent-messaging.js')), '确实是没有会话间消息的旧版本');

  newM = machineEnv(tmuxNew, 'new-m');
  oldM = machineEnv(tmuxOld, 'old-m');
  tmuxNew.tmux(['new-session', '-d', '-s', 'cc-s1', 'sleep 100000'], { env: newM.env(), stdio: 'ignore' });
  tmuxOld.tmux(['new-session', '-d', '-s', 'cc-t1', 'sleep 100000'], { env: oldM.env(), stdio: 'ignore' });
});

after(async () => {
  if (skip) return;
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');   // 只按 PID 结束自己起的进程
  await Promise.all(children.map((c) => (c.exitCode === null ? Promise.race([new Promise((r) => c.once('exit', r)), sleep(5000)]) : null)));
  tmuxNew.kill();
  tmuxOld.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('旧 relay + 新 daemon：本机 socket 立即回 unsupported，不干等超时', { skip }, async () => {
  const port = await freePort();
  startChild([path.join(OLD, 'packages', 'server', 'index.js')], {
    ...process.env, PORT: String(port), HOST: '127.0.0.1', MACHINE_TOKENS: 'legacy-token',
    DB_PATH: path.join(DATA, 'old-relay.db'), JWT_SECRET: 'old-relay-secret',
  }, 'old-relay.log');
  await until(() => new Promise((r) => {
    http.get(`http://127.0.0.1:${port}/api/build`, (res) => { res.resume(); r(res.statusCode === 200); }).on('error', () => r(false));
  }), '旧 relay 起来');

  newM.writeConfig(`ws://127.0.0.1:${port}/ws`, 'legacy-token');
  startChild([CLI, '--daemon', 'start', '--foreground'], newM.env(), 'new-daemon-old-relay.log');
  await until(() => fs.readFileSync(path.join(DATA, 'old-relay.log'), 'utf8').includes('machine new-m → active_sessions'), '新 daemon 连上旧 relay');

  const pane = tmuxNew.paneOf('cc-s1');
  const r = await msg(tmuxNew, newM, pane, ['whoami']);
  assert.equal(r.code, 1);
  assert.equal(r.json.error.code, 'unsupported');
  assert.ok(r.ms < 5000, `应立即返回，实际 ${r.ms}ms`);
  // 任务看板（docs/agent-tasks.md 3.4 节）：旧 relay 同样立即回 unsupported
  for (const args of [['ls'], ['new', '-t', '旧 relay 建不了']]) {
    const t = await cli(tmuxNew, newM, pane, ['task', ...args]);
    assert.equal(t.code, 1);
    assert.equal(t.json.error.code, 'unsupported', JSON.stringify(t.json));
    assert.ok(t.ms < 5000, `应立即返回，实际 ${t.ms}ms`);
  }

  for (const c of children.splice(0)) { c.kill('SIGTERM'); await new Promise((res) => c.once('exit', res)); }
});

test('新 relay + 旧 daemon 作为目标：send 立即 unsupported_daemon，read 回 unsupported，ls 标 messaging=false', { skip }, async () => {
  const auth = require('../packages/server/auth.js');
  const owners = require('../packages/server/session-owners.js');
  const machineTokens = require('../packages/server/machine-tokens.js');
  const { app } = require('../packages/server/index.js');
  const { RelayServer } = require('../packages/server/relay.js');
  await auth.createUser('alice', 'alice-pass');
  await owners.init();
  await machineTokens.init();
  owners.setOwner('new-m', 's1', 'alice');
  owners.setOwner('old-m', 't1', 'alice');
  const tok = (id) => machineTokens.redeemInvite(machineTokens.createInvite({ machineId: id }).code).machineToken;
  const server = http.createServer(app);
  const relay = new RelayServer();
  global.relayServer = relay;
  relay.attachToHttpServer(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}/ws`;
  try {
    newM.writeConfig(url, tok('new-m'));
    oldM.writeConfig(url, tok('old-m'));
    startChild([CLI, '--daemon', 'start', '--foreground'], newM.env(), 'new-daemon.log');
    startChild([path.join(OLD, 'bin', 'cli.js'), '--daemon', 'start', '--foreground'], forOldVersion(oldM.env()), 'old-daemon.log');
    await until(() => relay.machines.get('new-m')?.capabilities.includes('messaging/1'), '新 daemon 声明能力');
    await until(() => relay.machines.get('old-m')?.sessions.some((s) => s.sessionId === 't1'), '旧 daemon 上报会话');
    await until(() => relay.machines.get('new-m')?.sessions.some((s) => s.sessionId === 's1'), '新 daemon 上报会话');
    assert.deepEqual(relay.machines.get('old-m').capabilities, [], '旧 daemon 不报能力');

    const pane = tmuxNew.paneOf('cc-s1');
    const sent = await msg(tmuxNew, newM, pane, ['send', 'old-m/t1', '-m', '旧 daemon 收不到']);
    assert.equal(sent.code, 0);
    assert.equal(sent.json.messages[0].status, 'undeliverable');
    assert.equal(sent.json.messages[0].reason, 'unsupported_daemon');
    const read = await msg(tmuxNew, newM, pane, ['read', 'old-m/t1']);
    assert.equal(read.json.error.code, 'unsupported');
    const ls = await msg(tmuxNew, newM, pane, ['ls']);
    // 调用方（新 daemon）声明了 tasks/1，所以拿到任务看板的新字段；旧 daemon 那台：不支持消息 / 任务，没有负载上报
    assert.deepEqual(ls.json.machines.find((m) => m.machineId === 'old-m'), {
      machineId: 'old-m', online: true, messaging: false, tasks: false,
      load: { agentSessions: 0, running: 0, idle: 0, waiting: 0, cpu: null, mem: null, gpus: null, gpuError: null, disk: null, at: null },
      agents: null,
    });

    // 新 relay + 旧 daemon（目标机）：不能被指派，整条失败、不留半个任务
    const assign = await cli(tmuxNew, newM, pane, ['task', 'new', '-t', '派给旧 daemon', '--assign', 'old-m/t1']);
    assert.equal(assign.code, 1);
    assert.equal(assign.json.error.code, 'unsupported_daemon', JSON.stringify(assign.json));
    const left = await cli(tmuxNew, newM, pane, ['task', 'ls', '--all']);
    assert.deepEqual(left.json.tasks, []);
  } finally {
    relay._agents.stop();
    for (const m of relay.machines.values()) m.ws.terminate();
    await new Promise((r) => server.close(r));
  }
});
