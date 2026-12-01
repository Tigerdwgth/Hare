#!/usr/bin/env node
// 官网截图用的演示环境：用仓库自己的代码起一套真实的 relay + 两个 daemon（扮演两台开发机），
// 临时 HOME、中性名字的演示会话。终端后端与真实默认一致（docs/terminal-backends.md）：daemon 不写 terminal.backend，
// 新建会话默认用 zmx；演示会话大多建在 zmx 里，另有两个 tmux 会话（notes、eval-nightly），体现「两种并存」。
//   - zmx：每台机器一个私有 socket 目录（<demoDir>/<机器>/z，经 HARE_ZMX_DIR / ZMX_DIR 显式传给每一次 zmx 调用，
//     PATH 里的 zmx 替身也写死这个目录），绝不碰 zmx 的默认目录；
//   - tmux：私有 socket（一律 -S + -f /dev/null，环境里去掉 TMUX）。
// 起好后把 { port, token } 写进 <demoDir>/state.json 并常驻；收到 SIGTERM 时按 PID 停 daemon、逐个 `zmx kill` 私有目录里的会话、
// 按 socket 关掉私有 tmux，最后删掉 <demoDir>。
// 需要先装好根目录与 packages/server 的依赖（npm install && npm install --prefix packages/server），机器上装着 zmx（≥ 1.0.0）与 tmux。
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../../..');   // 仓库根
// 演示根目录：要短（unix socket 路径上限 104 字节），并且路径里不能有真实用户名 —— 会话的 cwd 会原样显示在界面上
const DEMO = process.argv[2];
if (!DEMO) { console.error('usage: node demo-env.js <demoDir>   e.g. /tmp/hare-demo'); process.exit(1); }
const { ENV_SOCKET, ENV_CONF, ENV_GUARD } = require(path.join(ROOT, 'lib', 'tmux-exec'));
const pty = require(path.join(ROOT, 'node_modules', 'node-pty'));
const CLI = path.join(ROOT, 'bin', 'cli.js');
const AGENT = path.join(__dirname, 'demo-agent.js');
const which = (bin) => spawnSync('/bin/sh', ['-c', `command -v ${bin}`], { encoding: 'utf8' }).stdout.trim();
const REAL_TMUX = which('tmux');
const REAL_ZMX = which('zmx');
if (!REAL_TMUX || !REAL_ZMX) { console.error('demo-env.js needs both tmux and zmx (>= 1.0.0, https://zmx.sh) on PATH'); process.exit(1); }
const NODE_DIR = path.dirname(process.execPath);
const shell = which('zsh') || which('bash');
const USER = 'alice';
const PASSWORD = `demo-${Math.random().toString(36).slice(2)}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await pred(); if (v) return v; await sleep(150); }
  throw new Error(`timeout: ${what}`);
}

fs.rmSync(DEMO, { recursive: true, force: true });
fs.mkdirSync(DEMO, { recursive: true, mode: 0o700 });

function makeMachine(id) {
  const base = path.join(DEMO, id);
  const home = path.join(base, USER);
  const hareHome = path.join(home, '.hare');
  const ipc = path.join(base, 'ipc');
  const sock = path.join(base, 't.sock');
  // zmx 的 socket 目录：要短（zmx 按 目录 + '/' + 会话名 算 unix socket 路径，上限 104 字节）
  const zdir = path.join(base, 'z');
  const shim = path.join(base, 'shim');
  for (const d of [home, hareHome, ipc, shim, zdir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  // Login and interactive bash otherwise inherit the system prompt (real user and hostname).
  fs.writeFileSync(path.join(home, '.bashrc'), `PS1='alice@${id} $ '\n`);
  fs.writeFileSync(path.join(home, '.bash_profile'), '. "$HOME/.bashrc"\n');
  // 调用真实二进制；私有 socket 由每个调用的环境和参数指定。
  fs.symlinkSync(REAL_TMUX, path.join(shim, 'tmux'));
  fs.symlinkSync(REAL_ZMX, path.join(shim, 'zmx'));
  // The public design captures measure a real daemon running with a small toolchain.
  // Keep host GPU inventory and locally installed agent tools out of the demo machine.
  if (process.argv[3] === 'design') {
    fs.symlinkSync(process.execPath, path.join(shim, 'node'));
    for (const bin of ['sh','bash','git','ps','pgrep','df','env','cat','sleep','uname','stty','tty','pwd','readlink','tr','groups','id']) {
      const binary = which(bin);
      if (binary) fs.symlinkSync(binary, path.join(shim, bin));
    }
  }
  const env = (extra = {}) => ({
    PATH: `${shim}:${NODE_DIR}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc,
    [ENV_SOCKET]: sock, [ENV_CONF]: '/dev/null', [ENV_GUARD]: '1',
    HARE_ZMX_DIR: zdir, ZMX_DIR: zdir, HARE_ZMX_GUARD: '1',
    LANG: 'C.UTF-8', TERM: 'xterm-256color', USER, LOGNAME: USER, SHELL: shell,
    PS1: 'alice@workbox $ ',
    DEMO_REPO_ROOT: ROOT, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Hare Demo', GIT_AUTHOR_EMAIL: 'demo@example.com',
    GIT_COMMITTER_NAME: 'Hare Demo', GIT_COMMITTER_EMAIL: 'demo@example.com',
    ...extra,
  });
  const tmux = (args) => spawnSync(REAL_TMUX, ['-S', sock, '-f', '/dev/null', ...args], { encoding: 'utf8', timeout: 8000, env: env() });
  const zmx = (args) => spawnSync(REAL_ZMX, args, { encoding: 'utf8', timeout: 8000, env: env({ ZMX_DIR: zdir }) });
  const zmxNames = () => (zmx(['list', '--short']).stdout || '').split('\n').filter(Boolean);
  const sh = (cmd, cwd) => {
    const r = spawnSync('/bin/sh', ['-c', cmd], { cwd, env: env(), encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`${cmd}\n${r.stderr}`);
    return r.stdout;
  };
  // 会话名 → 会话里的进程看到的身份变量（tmux：TMUX / TMUX_PANE；zmx：ZMX_SESSION / ZMX_DIR）
  const identity = {};
  // tmux 会话：命令是一条 shell 命令
  const tmuxSession = (name, cwd, command, vars = {}) => {
    const prefix = Object.entries(vars).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
    const r = tmux(['new-session', '-d', '-s', name, '-x', '150', '-y', '42', '-c', cwd, prefix ? `env ${prefix} ${command}` : command]);
    if (r.status !== 0) throw new Error(`new-session ${name}: ${r.stderr}`);
    tmux(['set-option', '-g', 'status-right', '']);        // 默认状态栏右侧会显示真实主机名与时间
    identity[name] = { TMUX: `${sock},0,0`, TMUX_PANE: tmux(['display-message', '-p', '-t', `=${name}:`, '#{pane_id}']).stdout.trim() };
  };
  // zmx 会话：像 `zmx attach <名字> <程序> …` 那样建（zmx 直接 exec 参数，不过 shell —— 替身程序按绝对路径给，
  // 不靠 PATH 让登录 shell 去找名叫 claude / codex 的命令）。会话继承 attach 客户端的环境与 cwd；
  // 标签 hare.tool 与 daemon 自己新建会话时记的一样。会话出现、标签写好后断开客户端，会话照常活着。
  const zmxSession = async (name, cwd, argv, vars = {}, tool = '') => {
    const labels = tool ? [`hare.tool=${tool}`] : [];
    const client = pty.spawn(REAL_ZMX, ['attach', ...(labels.length ? ['--labels', labels.join(' ')] : []), name, ...argv], {
      name: 'xterm-256color', cols: 150, rows: 42, cwd, env: env({ ...vars, ZMX_DIR: zdir, ZMX_NO_DETACH_KEY: '1' }),
    });
    const labelled = () => { const have = (zmx(['get', name]).stdout || '').split(/\s+/); return labels.every((kv) => have.includes(kv)); };
    await until(() => zmxNames().includes(name) && labelled(), `zmx session ${name}`, 8000);
    client.kill();
    identity[name] = { ZMX_SESSION: name, ZMX_DIR: zdir };
  };
  const cli = (pane, args) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--json'], { env: env(identity[pane]), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.end('');
    child.on('close', (code) => {
      let json = null; try { json = JSON.parse(out); } catch { /* ignore */ }
      if (code !== 0) console.error(`[cli ${args.join(' ')}] exit ${code}: ${out} ${err}`);
      resolve({ code, json, out, err });
    });
  });
  return { id, base, home, hareHome, sock, zdir, env, tmux, zmx, zmxNames, sh, tmuxSession, zmxSession, cli, daemon: null };
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function request(port, method, pathname, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {};
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

const machines = [makeMachine('workbox'), makeMachine('gpubox1')];
let server = null;

async function shutdown(code = 0) {
  for (const m of machines) {
    if (m.daemon && m.daemon.exitCode === null) {
      m.daemon.kill('SIGTERM');                         // 只按我们自己起的 PID
      await Promise.race([new Promise((r) => m.daemon.once('exit', r)), sleep(4000)]);
    }
    for (const name of m.zmxNames()) m.zmx(['kill', name]);   // 只是私有目录里的、本脚本建的会话
    m.tmux(['kill-server']);                            // 只是 -S 指定的私有 server
  }
  try { global.relayServer?._agents?.stop(); } catch { /* ignore */ }
  if (server) server.close();
  fs.rmSync(DEMO, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  process.exit(code);
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

(async () => {
  // ── relay（真 packages/server，临时库）──
  const dataDir = path.join(DEMO, 'relay');
  fs.mkdirSync(dataDir, { mode: 0o700 });
  process.env.DB_PATH = path.join(dataDir, 'users.db');
  process.env.JWT_SECRET = `demo-${Math.random().toString(36).slice(2)}${Date.now()}`;
  const auth = require(path.join(ROOT, 'packages/server/auth.js'));
  const owners = require(path.join(ROOT, 'packages/server/session-owners.js'));
  const machineTokens = require(path.join(ROOT, 'packages/server/machine-tokens.js'));
  await auth.createUser(USER, PASSWORD, 'admin');
  await owners.init();
  await machineTokens.init();
  const tokens = {};
  for (const m of machines) tokens[m.id] = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: m.id }).code).machineToken;

  const SESSIONS = {
    workbox: ['shop-api', 'shop-web', 'docs-site', 'notes'],
    gpubox1: ['train-rover', 'eval-nightly'],
  };
  for (const [mid, names] of Object.entries(SESSIONS)) for (const n of names) owners.setOwner(mid, n, USER);

  const port = await freePort();
  const { startServer } = require(path.join(ROOT, 'packages/server/index.js'));
  server = startServer({ port, host: '127.0.0.1', useHttps: false });
  await until(() => server.listening, 'relay listening');
  const relay = global.relayServer;

  // ── 演示仓库 ──
  const [wb, gb] = machines;
  const shop = path.join(wb.home, 'shop');
  fs.mkdirSync(path.join(shop, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(shop, 'README.md'), '# shop\n\nDemo storefront service used for the Hare website screenshots.\n\n- `src/checkout` — checkout API\n- `web/cart` — cart UI\n\n## Develop\n\n```bash\nnpm install\nnpm test\n```\n');
  fs.writeFileSync(path.join(shop, 'docs', 'checkout-idempotency.md'), '# Checkout idempotency\n\n> Design note (demo content).\n\n## Goal\n\nA repeated `POST /checkout` with the same `Idempotency-Key` must not create a second order.\n\n## Rules\n\n| Case | Response |\n|---|---|\n| first request | process, store the response for 24 h |\n| same key, same body | replay the stored response |\n| same key, different body | `409 Conflict` |\n| malformed key | `400 Bad Request` |\n\n## Flow\n\n```mermaid\nflowchart LR\n  A[POST /checkout] --> B{key seen?}\n  B -- no --> C[process order]\n  C --> D[store response]\n  B -- yes --> E{same body?}\n  E -- yes --> F[replay response]\n  E -- no --> G[409]\n```\n\n## Open questions\n\n- Where do keys live: Redis or the orders database?\n');
  fs.writeFileSync(path.join(shop, 'docs', 'cart-rounding.md'), '# Cart rounding\n\nRound once, at the end. Per-line rounding drifts by a cent on three-item carts.\n');
  wb.sh('git init -q -b main && git add -A && git commit -q -m "init" && git checkout -q -b feat/checkout && git worktree add -q .claude/worktrees/fix-cart -b fix/cart-total', shop);
  const docs = path.join(wb.home, 'docs-site');
  fs.mkdirSync(path.join(docs, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(docs, 'README.md'), '# docs-site\n\nDemo documentation site.\n');
  fs.writeFileSync(path.join(docs, 'docs', 'deploy.md'), '# Deploy\n\nDemo content.\n');
  wb.sh('git init -q -b main && git add -A && git commit -q -m "init"', docs);
  const rover = path.join(gb.home, 'rover-train');
  fs.mkdirSync(path.join(rover, 'configs'), { recursive: true });
  fs.writeFileSync(path.join(rover, 'README.md'), '# rover-train\n\nDemo training repo.\n');
  fs.writeFileSync(path.join(rover, 'configs', 'sweep.yaml'), 'lr: [1e-4, 2e-4, 3e-4, 5e-4, 1e-3]\n');
  gb.sh('git init -q -b main && git add -A && git commit -q -m "init" && git checkout -q -b exp/lr-sweep', rover);
  const evals = path.join(gb.home, 'evals');
  fs.mkdirSync(evals, { recursive: true });
  fs.writeFileSync(path.join(evals, 'README.md'), '# evals\n\nDemo evaluation repo.\n');
  gb.sh('git init -q -b main && git add -A && git commit -q -m "init"', evals);

  // 真实历史文件，由 daemon 扫描；ID 对应下面已有的演示会话，恢复只会重新连接它们。
  for (const [m, sessionId, cwd, summary] of [
    [wb, 'shop-api', shop, 'Review checkout idempotency'],
    [gb, 'eval-nightly', evals, 'Compare evaluation baselines'],
  ]) {
    const project = path.join(m.home, '.claude', 'projects', 'demo');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, `${sessionId}.jsonl`), JSON.stringify({
      sessionId, cwd, timestamp: new Date().toISOString(), type: 'user', message: { content: summary },
    }) + '\n');
  }

  // ── 演示会话：zmx 为主（新建会话的默认后端），notes / eval-nightly 是 tmux 会话（「已有的 tmux 会话照常可用」）──
  const a = (name) => [process.execPath, AGENT, '--as', name];
  await wb.zmxSession('shop-api', shop, a('claude'), { DEMO_MODE: 'running', DEMO_SCRIPT: 'shop-api' }, 'claude');
  await sleep(1100);   // 创建时间错开一秒，列表顺序稳定
  await wb.zmxSession('shop-web', path.join(shop, '.claude/worktrees/fix-cart'), a('codex'), { DEMO_MODE: 'waiting', DEMO_SCRIPT: 'shop-web' }, 'codex');
  await sleep(1100);
  await wb.zmxSession('docs-site', docs, a('opencode'), { DEMO_MODE: 'done', DEMO_SCRIPT: 'docs-site' }, 'opencode');
  await sleep(1100);
  wb.tmuxSession('notes', wb.home, shell.endsWith('/zsh') ? shell + ' -f' : shell + ' --noprofile --norc -i', { PS1: 'alice@workbox $ ' });
  await gb.zmxSession('train-rover', rover, a('gemini'), { DEMO_MODE: 'running', DEMO_SCRIPT: 'train-rover' }, 'gemini');
  await sleep(1100);
  gb.tmuxSession('eval-nightly', evals, a('claude').map(v => `'${v.replaceAll("'", "'\"'\"'")}'`).join(' '), { DEMO_MODE: 'done', DEMO_SCRIPT: 'eval-nightly' });

  // ── 真 daemon ×2 ──
  for (const m of machines) {
    fs.writeFileSync(path.join(m.hareHome, 'config.json'), JSON.stringify({
      machineId: m.id,
      centralServer: { enabled: true, url: `ws://127.0.0.1:${port}/ws`, machineToken: tokens[m.id], machineId: m.id },
      // 不写 terminal.backend：新建会话用默认的 zmx（环境显式传入私有 socket 目录），已有的 tmux 会话照常列出
    }), { mode: 0o600 });
    const log = fs.openSync(path.join(m.base, 'daemon.log'), 'a');
    const daemonEnv = process.argv[3] === 'design' ? m.env({ PATH: path.join(m.base, 'shim') }) : m.env();
    m.daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: daemonEnv, stdio: ['ignore', log, log] });
    fs.closeSync(log);
  }
  const sessionsOf = (mid) => relay.machines.get(mid)?.sessions || [];
  await until(() => Object.entries(SESSIONS).every(([mid, names]) => names.every((n) => sessionsOf(mid).some((s) => s.sessionId === n))), 'sessions reported', 45000);
  await sleep(3000);

  // ── 任务、消息、提问（都走真 CLI → 本机 socket → daemon → relay）──
  const t = async (m, pane, args) => (await m.cli(pane, ['task', ...args])).json;
  const idOf = (r) => r?.task?.id || r?.id;
  const t1 = idOf(await t(wb, 'shop-api', ['new', '-t', '结账接口补幂等键', '-m', '重复提交同一个 Idempotency-Key 不能生成第二个订单。设计见 docs/checkout-idempotency.md。', '--priority', 'P1', '--review', 'human']));
  await t(wb, 'shop-api', ['claim', t1]);
  await t(wb, 'shop-api', ['note', t1, '-m', 'handler 与 store 已改，正在跑测试']);
  const t2 = idOf(await t(wb, 'shop-web', ['new', '-t', '修复购物车合计差一分', '-m', '三件商品时合计比逐行相加少一分。', '--priority', 'P1', '--review', 'human']));
  await t(wb, 'shop-web', ['claim', t2]);
  await t(wb, 'shop-web', ['review', t2, '--to', 'human', '-m', '改成最后统一舍入，18 个用例通过']);
  const t3 = idOf(await t(wb, 'docs-site', ['new', '-t', '文档站补上部署章节', '--priority', 'P2', '--review', 'none']));
  await t(wb, 'docs-site', ['claim', t3]);
  await t(wb, 'docs-site', ['done', t3, '-m', '新增 docs/deploy.md 并从首页链接']);
  const t4 = idOf(await t(gb, 'train-rover', ['new', '-t', '学习率扫描：跑完 5 组并汇总曲线', '--priority', 'P2']));
  await t(gb, 'train-rover', ['claim', t4]);
  await t(gb, 'train-rover', ['note', t4, '-m', '第 3 / 5 组在跑']);
  await t(gb, 'eval-nightly', ['new', '-t', '夜间评测结果整理成对比表', '--priority', 'P2']);
  await t(wb, 'shop-api', ['new', '-t', '给订单表加索引前先评估锁表时间', '--priority', 'P3']);
  await t(wb, 'shop-api', ['new', '-t', '把支付回调的重试改成指数退避', '--priority', 'P3']);

  await wb.cli('shop-api', ['msg', 'send', 'gpubox1/train-rover', '-m', '扫描跑完后把最好的一组 lr 和验证集 loss 发我，我要写进结账服务的推荐模型配置。']);
  if (process.argv[3] === 'design' && process.argv[4] === 'mobile') {
    await wb.cli('shop-api', ['msg', 'send', 'gpubox1/eval-nightly', '-m', '请核对评测表的划分。']);
  }
  await gb.cli('eval-nightly', ['msg', 'ask', '-m', '评测结果里有 v2 和 v3 两个划分，对比表用哪一个？', '--options', '只用 v3|v2 和 v3 都列|先只出 v2']);

  if (process.argv[3] === 'feishu') await require('./feishu-fixtures.mts').installFeishuFixtures(relay, shop);
  if (process.argv[3] === 'design') await require('./design-seed.mts').seed(relay, shop, tokens, port);

  const token = (await request(port, 'POST', '/api/login', { body: { username: USER, password: PASSWORD } })).body.token;
  fs.writeFileSync(path.join(DEMO, 'state.json'), JSON.stringify({ port, token, tasks: { t1, t2, t3, t4 } }), { mode: 0o600 });
  console.log(`READY port=${port}`);
})().catch(async (e) => { console.error('FAILED', e); await shutdown(1); });
