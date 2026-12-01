// tests/helpers/migration-env.js
// 迁移端到端测试的两台「模拟开发机」+ 真 relay 进程（docs/agent-tasks.md 7.3 节）：
//   - relay：真 `node packages/server/index.js` 子进程（独立数据目录、HTTP、127.0.0.1），能被 SIGKILL 再拉起（测「relay 中途重启」）；
//     users.db 在启动前由本进程按真模块建好（用户、邀请码换的机器令牌、机器默认主人、会话归属）。
//   - 每台机器：独立 HOME / HARE_HOME / IPC 目录 / 私有 tmux server（-S 独立 socket，tests/helpers/isolated-tmux.js）
//     + 真 daemon 子进程（bin/cli.js --daemon start --foreground）。PATH 里 claude / codex / opencode 是替身启动脚本：
//     起 tests/fixtures/line-agent.js（LINE_AGENT_STORE=1，对话落在官方位置）；opencode 的 export / import / session
//     子命令交给真 opencode（会话在真 OpenCode 的 SQLite 里）。
//   - tmux 一律经私有 socket，环境去掉 TMUX；server 的 default-command 设 /bin/sh（非登录 shell，PATH 原样继承 ——
//     登录 shell 的 path_helper 会把 /opt/homebrew/bin 排到替身前面，起成真 claude，LESSONS_LEARNED 2026-11-25）。
//   - 收尾只按 PID 结束自己起的进程、只 -S <私有 socket> kill-server。
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');
const { createIsolatedTmux } = require('./isolated-tmux');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const FIXTURE = path.join(ROOT, 'tests', 'fixtures', 'line-agent.js');
const STATUS = path.join(ROOT, 'hooks', 'status.js');
const NODE = process.execPath;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 20_000, diag = () => '') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(150);
  }
  throw new Error(`超时：${what}\n${diag()}`);
}

function which(name) {
  const r = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * 异步跑一个外部命令，结果形状同 spawnSync（status / stdout / stderr）。
 * 测试进程里不许用 spawnSync 调慢命令（真 opencode 的 import / export 在机器忙时要几十秒）：同步调用期间事件循环停住，
 * 测试的浏览器连接回不了 relay 的 ping（relay.js 的 PING_INTERVAL 30s / PONG_TIMEOUT 10s），被判死连接断开，
 * 后面所有等浏览器消息的用例就一路超时。
 */
function run(cmd, args, { cwd, env, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);   // 按 PID：只是这个子进程
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (status, signal) => { clearTimeout(timer); resolve({ status, signal, stdout, stderr }); });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function git(cwd, args, env = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x', ...env } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${r.stderr}`);
  return r.stdout.trim();
}

function httpJson(port, method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {};
    // agent: false —— Node 19+ 默认 keep-alive：relay.start 轮询留下的空闲连接几十秒后再复用，正好撞上服务端 5 秒的
    // keepAliveTimeout 关连接，读到 ECONNRESET（真 agent 测试搭机器要 40 秒，必现）
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { try { resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }); } catch { resolve({ status: res.statusCode, body: text }); } });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/**
 * relay 子进程。prepare() 在启动前用真模块建好 users.db（本进程 require 服务端模块前先设 DB_PATH）。
 * @param {{ dataDir: string }} opts
 */
function createRelay({ dataDir }) {
  let child = null;
  let port = null;
  const logFile = path.join(dataDir, 'relay.log');
  const env = () => {
    const e = { ...process.env, DB_PATH: path.join(dataDir, 'users.db'), JWT_SECRET: 'migration-e2e-secret', PORT: String(port), HOST: '127.0.0.1',
      SSL_CERT: path.join(dataDir, 'no-cert.pem'), SSL_KEY: path.join(dataDir, 'no-key.pem'), HOME: path.join(dataDir, 'relay-home'), HARE_TMUX_GUARD: '1' };
    delete e.NODE_TEST_CONTEXT;
    delete e.TMUX;
    delete e.TMUX_PANE;
    return e;
  };
  return {
    get port() { return port; },
    get url() { return `ws://127.0.0.1:${port}/ws`; },
    get pid() { return child?.pid; },
    async start() {
      port = port || await freePort();
      fs.mkdirSync(path.join(dataDir, 'relay-home'), { recursive: true });
      const fd = fs.openSync(logFile, 'a');
      child = spawn(NODE, [path.join(ROOT, 'packages', 'server', 'index.js')], { env: env(), stdio: ['ignore', fd, fd] });
      fs.closeSync(fd);
      child.once('exit', (code, sig) => { try { fs.appendFileSync(logFile, `[test] relay 进程退出 code=${code} signal=${sig}\n`); } catch { /* 目录已删 */ } });
      await until(async () => { try { return (await httpJson(port, 'GET', '/api/build')).status > 0; } catch { return false; } }, 'relay 起来', 20_000, () => fs.readFileSync(logFile, 'utf8').slice(-2000));
    },
    /** 模拟崩溃：SIGKILL（按 PID，只是我们自己起的这个进程）。 */
    async kill(signal = 'SIGKILL') {
      if (!child || child.exitCode !== null) return;
      const c = child;
      c.kill(signal);
      await Promise.race([new Promise((r) => c.once('exit', r)), sleep(5000)]);
    },
    log: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : ''),
    async login(username, password) {
      const r = await httpJson(port, 'POST', '/api/login', { username, password });
      if (!r.body?.token) throw new Error(`登录 ${username} 失败：${JSON.stringify(r.body)}`);
      return r.body.token;
    },
    /** 浏览器连接：收下所有下行消息到 ws.msgs。 */
    async browser(username, password) {
      const WebSocket = require('ws');
      const token = await this.login(username, password);
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
      ws.msgs = [];
      ws.on('message', (d) => ws.msgs.push(JSON.parse(d)));
      ws.on('error', () => {});
      await until(() => ws.msgs.some((m) => m.type === 'whoami'), `${username} 浏览器握手`);
      ws.migration = (id) => [...ws.msgs].reverse().find((m) => (m.type === 'migration' && m.migration?.id === id))?.migration
        || [...ws.msgs].reverse().find((m) => m.type === 'migrations')?.migrations.find((x) => x.id === id);
      ws.request = (msg) => { ws.send(JSON.stringify(msg)); };
      return ws;
    },
  };
}

/**
 * 一台模拟开发机。
 * @param {{ name: string, root: string, relay, token: string, terminal?: object, extraEnv?: object, extraPath?: string[] }} opts
 *   terminal：写进 config.json 的 terminal 段（选终端后端，见 docs/terminal-backends.md）。**默认 { backend: 'tmux' }**：
 *   这个助手模拟的是 tmux 开发机（自带私有 tmux server，migration-e2e 测的是 tmux 下的迁移），所以默认值代表「tmux 机器」，
 *   不代表产品默认（产品默认已是 zmx）；模拟 zmx 机器时显式传 { backend: 'zmx' }（zmx-migration-e2e）。
 *   extraEnv：这台机器所有进程多带的环境变量（zmx 后端的私有 socket 目录 HARE_ZMX_DIR 就从这里给）；
 *   extraPath：PATH 里多加的目录（排在替身与 node 之后）。都不给时与默认后端翻转之前完全一样。
 */
function createMachine({ name, root, relay, token, terminal = { backend: 'tmux' }, extraEnv = {}, extraPath = [] }) {
  const tmux = createIsolatedTmux(`vmig-${name.slice(-1)}-`);
  if (!tmux) return null;
  const home = path.join(root, 'home');
  const hare = path.join(root, 'hare');
  const ipc = path.join(root, 'ipc');
  const agbin = path.join(root, 'agbin');
  const work = path.join(home, 'work');
  for (const d of [home, hare, ipc, agbin, work]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const realOpencode = which('opencode');
  // The line agent emits hooks itself. OpenCode's data commands only need the machine's database;
  // loading the TUI hook here makes each fresh test home download the plugin SDK before import.
  const dataConfig = path.join(root, 'data-command-config');
  const files = {
    failClaude: path.join(root, 'fail-claude'), versionClaude: path.join(root, 'version-claude'),
    agentLog: path.join(root, 'agent.log'),
  };
  const shim = (agent) => [
    '#!/bin/sh',
    ...(agent === 'opencode' && realOpencode ? [
      `case "$1" in export|import|session) XDG_CONFIG_HOME=${JSON.stringify(dataConfig)} OPENCODE_DISABLE_MODELS_FETCH=1 exec ${JSON.stringify(realOpencode)} "$@";; esac`,
    ] : []),
    ...(agent === 'claude' ? [
      `[ -f ${JSON.stringify(files.failClaude)} ] && [ "$1" != "--version" ] && [ "$1" != "auth" ] && { echo "替身 claude：启动即退出"; exit 3; }`,
      `[ -f ${JSON.stringify(files.versionClaude)} ] && LINE_AGENT_VERSION="$(cat ${JSON.stringify(files.versionClaude)})" && export LINE_AGENT_VERSION`,
    ] : []),
    `LINE_AGENT_AS=${agent} exec ${JSON.stringify(NODE)} ${JSON.stringify(FIXTURE)} "$@"`, '',
  ].join('\n');
  for (const agent of ['claude', 'codex', 'opencode']) fs.writeFileSync(path.join(agbin, agent), shim(agent), { mode: 0o755 });
  fs.writeFileSync(path.join(home, '.gitconfig'), '[user]\n\tname = t\n\temail = t@x\n[init]\n\tdefaultBranch = main\n');

  // Hare 自己的状态上报装进这台机器的 HOME（与 --install-status-hooks 写的是同一组文件；只写临时 HOME）
  const hooks = require('../../lib/agent-hooks');
  hooks.installClaude({ home, statusScript: STATUS });
  hooks.installCodexHooksFile({ home, statusScript: STATUS });
  hooks.installOpencodePlugin({ home, statusScript: STATUS });

  const env = (extra = {}) => tmux.env({
    HOME: home, HARE_HOME: hare, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc,
    PATH: [agbin, tmux.shimDir, path.dirname(NODE), ...extraPath, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    LINE_AGENT_STORE: '1', LINE_AGENT_LOG: files.agentLog,
    OPENCODE_DISABLE_AUTOUPDATE: '1', DISABLE_AUTOUPDATER: '1', LANG: 'en_US.UTF-8',
    CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, XDG_DATA_HOME: undefined, XDG_CONFIG_HOME: undefined,
    HARE_MACHINE_ID: undefined, TAILSCALE_SOCKS5: undefined, CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined,
    GIT_DIR: undefined, GIT_WORK_TREE: undefined, ...extraEnv, ...extra,
  });

  let daemon = null;
  const panes = {};

  function t(args, opts = {}) {
    return tmux.tmux(args, { env: env(), ...opts });
  }

  return {
    name, root, home, hare, work, files, tmux, panes, env, realOpencode, agbin,
    async startTmux() {
      const r = t(['new-session', '-d', '-s', 'keep', '-x', '200', '-y', '50', 'sleep 1000000']);
      if (r.status !== 0) throw new Error(`起 tmux 失败：${r.stderr}`);
      // exec：default-shell 是 dash 时（Debian / Ubuntu 上 SHELL=/bin/sh）`sh -c /bin/sh` 会 fork，窗格初始进程就不是
      // 那个交互 shell 了，「空闲 shell」判据全错（tests/agent-restore.test.js 的 startServer 有详细说明）
      t(['set-option', '-g', 'default-command', 'exec /bin/sh']);
    },
    async startDaemon() {
      fs.writeFileSync(path.join(hare, 'config.json'), JSON.stringify({
        machineId: name, defaultWorkDir: work,
        centralServer: { enabled: true, url: relay.url, machineToken: token, machineId: name },
        migration: { workspaceRoots: [work] },
        terminal,
      }), { mode: 0o600 });
      const fd = fs.openSync(path.join(root, 'daemon.log'), 'a');
      daemon = spawn(NODE, [CLI, '--daemon', 'start', '--foreground'], { env: env(), stdio: ['ignore', fd, fd] });
      fs.closeSync(fd);
    },
    async stopDaemon() {
      if (!daemon || daemon.exitCode !== null) return;
      daemon.kill('SIGTERM');   // 按 PID：我们自己起的 daemon
      await Promise.race([new Promise((r) => daemon.once('exit', r)), sleep(5000)]);
    },
    daemonLog: () => fs.readFileSync(path.join(root, 'daemon.log'), 'utf8'),
    /** 建会话：cwd 里起 /bin/sh；给了 typed 就像人一样敲进去（agent 是 shell 的子进程）；给了 command 则它就是窗格初始进程。 */
    session(sessionName, { cwd, typed, command } = {}) {
      const args = ['new-session', '-d', '-s', sessionName, '-x', '200', '-y', '50', '-c', cwd || home];
      if (command) args.push(command);
      const r = t(args);
      if (r.status !== 0) throw new Error(`建会话 ${sessionName} 失败：${r.stderr}`);
      panes[sessionName] = tmux.paneOf(sessionName);
      if (typed) t(['send-keys', '-t', panes[sessionName], '-l', typed]) && t(['send-keys', '-t', panes[sessionName], 'Enter']);
      return panes[sessionName];
    },
    /** 往 agent 窗格里像人一样敲一行并回车。 */
    type(sessionName, text) {
      const pane = tmux.paneOf(sessionName);
      t(['send-keys', '-t', pane, '-l', text]);
      t(['send-keys', '-t', pane, 'Enter']);
    },
    hasSession: (s) => t(['has-session', '-t', `=${s}`]).status === 0,
    capture: (s) => tmux.capture(tmux.paneOf(s)),
    sessions: () => (t(['list-sessions', '-F', '#{session_name}']).stdout || '').split('\n').filter(Boolean),
    agentLog() {
      if (!fs.existsSync(files.agentLog)) return [];
      return fs.readFileSync(files.agentLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    /** 以某个窗格的身份跑真 CLI（异步）。 */
    cli(sessionName, args, { timeoutMs = 240_000 } = {}) {
      return new Promise((resolve) => {
        const child = spawn(NODE, [CLI, ...args], { env: env({ TMUX: tmux.tmuxEnvValue(), TMUX_PANE: tmux.paneOf(sessionName) }), stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('close', (code) => {
          clearTimeout(timer);
          let json = null;
          try { json = JSON.parse(out); } catch { /* 人读输出 */ }
          resolve({ code, json, out, err });
        });
      });
    },
    /** 以窗格身份报一次 hook（真 hooks/status.js → IPC → daemon），用来把会话置成 running / idle。 */
    hook(sessionName, event, sessionId, extra = {}) {
      return new Promise((resolve) => {
        const child = spawn(NODE, [STATUS], { env: env({ TMUX: tmux.tmuxEnvValue(), TMUX_PANE: tmux.paneOf(sessionName) }), stdio: ['pipe', 'ignore', 'ignore'] });
        child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: sessionId, cwd: home, transcript_path: '/tmp/line-agent/.claude/projects/fixture.jsonl', ...extra }));
        child.on('close', resolve);
      });
    },
    async cleanup() {
      await this.stopDaemon();
      tmux.kill();
    },
  };
}

module.exports = { createRelay, createMachine, until, sleep, git, which, run, httpJson, FIXTURE, CLI, ROOT };
