// 菜单栏状态灯的端到端测试：真 relay（packages/server 的 index.js + relay.js，临时 DB_PATH / JWT_SECRET，随机端口）
// + 一条扮演开发机的带 machine token 的 WS 连接推 active_sessions / hook_event（与 packages/server/tests/agent-messaging.test.js
// 同一做法）+ hare-menubar-probe（菜单栏应用的同一套核心：登录 → relay 连接 → 灯色状态机 → 归属过滤）。
// probe 可以跑在另一台机器上（ssh 过去），relay 那头监听 0.0.0.0，probe 走 tailnet 连回来。
//
//   E2E_PROBE_BIN   probe 可执行文件路径（在 probe 所在机器上）—— 必填
//   E2E_PROBE_SSH   probe 在别的机器上时填 ssh 目标（如 kai@192.0.2.20）；不填就在本机跑
//   E2E_RELAY_HOST  probe 连 relay 用的地址（跨机时填本机 tailnet IP）；默认 127.0.0.1
//
//   E2E_PROBE_SSH=kai@192.0.2.20 E2E_RELAY_HOST=192.0.2.10 \
//   E2E_PROBE_BIN=/tmp/vmb-build/debug/hare-menubar-probe node --test packages/menubar-macos/e2e/relay-e2e.test.js
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const PROBE_BIN = process.env.E2E_PROBE_BIN;
const PROBE_SSH = process.env.E2E_PROBE_SSH || '';
const RELAY_HOST = process.env.E2E_RELAY_HOST || '127.0.0.1';
if (!PROBE_BIN) throw new Error('需要 E2E_PROBE_BIN（hare-menubar-probe 的路径）');

// 必须先设临时库再 require 服务端模块，否则 auth.js 会在源码目录建 users.db（LESSONS_LEARNED 11-25）
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-menubar-e2e-'));
process.env.DB_PATH = path.join(TMP, 'users.db');
process.env.JWT_SECRET = crypto.randomBytes(24).toString('hex');

const SERVER_DIR = path.join(__dirname, '..', '..', 'server');
const WebSocket = require(require.resolve('ws', { paths: [SERVER_DIR] }));

const ADMIN_PASS = crypto.randomBytes(12).toString('hex');
let server, port, relay, owners, machineTokens;
const tokens = {};
const sockets = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function request(method, pathname, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {};
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    if (token) headers.Authorization = `Bearer ${token}`;
    // agent:false —— Node 19+ 默认 keep-alive，空闲连接撞上服务端 keepAliveTimeout 会 ECONNRESET（LESSONS_LEARNED 11-25）
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/** 扮演一台开发机：握手 → register → active_sessions */
async function machine(machineId, sessions) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { 'x-machine-token': tokens[machineId], 'x-machine-id': machineId },
  });
  ws.on('error', () => {});
  sockets.push(ws);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('close', reject); });
  ws.send(JSON.stringify({ type: 'register', machineId, capabilities: ['messaging/1'] }));
  ws.sessions = sessions;
  ws.push = (list = ws.sessions) => { ws.sessions = list; ws.send(JSON.stringify({ type: 'active_sessions', sessions: list })); };
  ws.hook = (evt) => ws.send(JSON.stringify({ type: 'hook_event', cwd: '/x', ...evt }));
  // 新浏览器连上时 relay 不回放缓存的列表，而是让各机器重扫（relay.js _addBrowser → scan_active）：照真 daemon 重推
  ws.on('message', (d) => { if (JSON.parse(d).type === 'scan_active') ws.push(); });
  ws.push();
  return ws;
}

// 开发机 lib/ws-client.js _enrichedActiveSessions 的形状
const S = (sessionId, cwd, extra = {}) => ({
  sessionId, cwd, mtime: Date.now(), tool: 'claude', folderId: null, isRunning: false, phase: 'idle', agent: 'claude', ...extra,
});

// 菜单栏这一头的排除规则（~/Library/Application Support/HareMenuBar/config.json 的形状）：
// workbox 上 /Users/kai/robin 之下的无主会话不算我的。serverURL 由 --server 给。
const PROBE_CONFIG = {
  excludeOwners: ['robin'],
  excludeCwdPrefixes: [{ machineId: 'workbox', prefix: '/Users/kai/robin' }],
};

/** probe 进程：stdout 每行一个 JSON 事件 */
class Probe {
  constructor({ relayPort = port, args = '' } = {}) {
    this.events = [];
    this.exited = null;
    const server = `http://${RELAY_HOST}:${relayPort}/`;
    // 默认配置不排除任何人，排除规则由这份配置显式给。probe 可能在另一台机器上，配置文件就在 probe 那头现写
    // （JSON 里没有单引号，可以直接放进单引号里），probe 退出后删掉。
    const cfg = `\${TMPDIR:-/tmp}/hare-menubar-e2e-config-${crypto.randomBytes(6).toString('hex')}.json`;
    const cmd = `printf '%s' '${JSON.stringify(PROBE_CONFIG)}' > "${cfg}" && `
      + `HARE_PROBE_PASSWORD=${ADMIN_PASS} ${PROBE_BIN} --server ${server} --username admin --config "${cfg}" ${args}; rc=$?; rm -f "${cfg}"; exit $rc`;
    this.proc = PROBE_SSH
      ? spawn('ssh', ['-T', '-o', 'BatchMode=yes', PROBE_SSH, cmd], { stdio: ['pipe', 'pipe', 'inherit'] })
      : spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'inherit'] });
    let buf = '';
    this.proc.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim()) this.events.push(JSON.parse(line));
      }
    });
    this.proc.on('exit', (code) => { this.exited = code; });
  }

  send(cmd) { this.proc.stdin.write(`${cmd}\n`); }

  /** 从 from 起找第一条满足 pred 的事件 */
  async waitFor(pred, what, { from = 0, ms = 10000 } = {}) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = this.events.slice(from).find(pred);
      if (hit) return hit;
      if (this.exited !== null) break;
      await sleep(20);
    }
    throw new Error(`超时：${what}\n最近事件：${JSON.stringify(this.events.slice(-3))}`);
  }

  /** 等灯稳定成 light（且 check 通过），返回那条事件 */
  waitLight(light, what, check = () => true, opts = {}) {
    return this.waitFor((e) => e.event === 'light' && e.light === light && check(e), what, opts);
  }

  mark() { return this.events.length; }
  lastLight() { return [...this.events].reverse().find((e) => e.event === 'light'); }
}

const names = (e) => e.sessions.map((s) => `${s.name}=${s.phase}`);

before(async () => {
  const { app } = require(path.join(SERVER_DIR, 'index.js'));
  const { RelayServer } = require(path.join(SERVER_DIR, 'relay.js'));
  const auth = require(path.join(SERVER_DIR, 'auth.js'));
  owners = require(path.join(SERVER_DIR, 'session-owners.js'));
  machineTokens = require(path.join(SERVER_DIR, 'machine-tokens.js'));
  await auth.createUser('admin', ADMIN_PASS, 'admin');
  await auth.createUser('robin', crypto.randomBytes(12).toString('hex'));
  await owners.init();
  await machineTokens.init();
  for (const id of ['workbox', 'gpu-e2e']) {
    tokens[id] = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: id }).code).machineToken;
  }
  server = http.createServer(app);
  relay = new RelayServer();
  global.relayServer = relay;
  relay.attachToHttpServer(server);
  // 跨机时 probe 走 tailnet 连进来，必须监听所有地址
  await new Promise((r) => server.listen(0, RELAY_HOST === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0', r));
  port = server.address().port;
  // 归属：mine 是 admin 的；robin-owned 是 robin 的；robin-free / free 无主
  owners.setOwner('workbox', 'mine', 'admin');
  owners.setOwner('workbox', 'robin-owned', 'robin');
});

after(async () => {
  for (const ws of sockets.splice(0)) ws.terminate();
  relay?._agents?.stop();
  server?.closeAllConnections();
  await new Promise((r) => (server ? server.close(() => r()) : r()));
  fs.rmSync(TMP, { recursive: true, force: true });
});

/** 转发到 relay 的 TCP 代理。freeze()：已有的连接留着、但不再送任何数据（对端机器消失、relay 卡死时就是这样）；新连接照常。 */
async function startProxy() {
  const pairs = [];
  const proxy = net.createServer((client) => {
    const upstream = net.connect(port, '127.0.0.1');
    pairs.push({ client, upstream });
    for (const [from, to] of [[client, upstream], [upstream, client]]) {
      from.pipe(to);
      from.on('error', () => {});
      from.on('close', () => to.destroy());
    }
  });
  await new Promise((r) => proxy.listen(0, RELAY_HOST === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0', r));
  return {
    port: proxy.address().port,
    freeze() {
      for (const { client, upstream } of pairs.splice(0)) {
        for (const s of [client, upstream]) { s.unpipe(); s.pause(); s.removeAllListeners('close'); }
      }
    },
    close() { proxy.close(); for (const { client, upstream } of pairs) { client.destroy(); upstream.destroy(); } },
  };
}

test('连接无声断掉：ping 等不到回应就判断线并重连，不会一直停在旧状态', { timeout: 60_000 }, async (t) => {
  const mini = await machine('workbox', [S('mine', '/Users/kai/Hare')]);
  const proxy = await startProxy();
  const probe = new Probe({ relayPort: proxy.port, args: '--ping-interval 1' });
  t.after(() => { if (probe.exited === null) probe.proc.kill(); proxy.close(); mini.close(); });
  await probe.waitLight('idle', '连上', (e) => e.sessions.length === 1);
  await sleep(3500);
  assert.ok(!probe.events.some((e) => e.state === 'retrying'), '安静但活着的连接不会被断开');
  const m = probe.mark();
  proxy.freeze();
  await probe.waitFor((e) => e.event === 'state' && e.state === 'retrying', '发现连接已死', { from: m, ms: 5000 });
  await probe.waitFor((e) => e.event === 'state' && e.state === 'connected', '重连成功', { from: m });
});

test('岛只在刚发生时展开或弹一下：启动、重连、开发机掉线又回来都不算', { timeout: 60_000 }, async (t) => {
  const waiting = [S('deploy', '/home/sam/deploy', { phase: 'waiting' })];
  let gpu = await machine('gpu-e2e', [S('deploy', '/home/sam/deploy')]);
  const hook = (hookEvent, hookState) => gpu.hook({ hookEvent, hookState, sessionId: 'deploy', tmuxSession: 'deploy', timestamp: Date.now() });
  const probe = new Probe();
  t.after(() => { if (probe.exited === null) probe.proc.kill(); gpu.close(); });
  const island = (from) => probe.events.slice(from).filter((e) => e.event === 'island').map((e) => `${e.kind} ${e.key}`);
  await probe.waitLight('idle', '连上', (e) => e.sessions.length === 1);

  let m = probe.mark();
  hook('UserPromptSubmit', 'running');
  await probe.waitLight('working', '开工', () => true, { from: m });
  gpu.push(waiting);
  hook('PermissionRequest', 'done');
  await probe.waitFor((e) => e.event === 'island', '等你确认', { from: m });
  await sleep(300);
  assert.deepEqual(island(0), ['waiting gpu-e2e::deploy'], '启动时的列表不算，等你确认只算一次');

  m = probe.mark();
  probe.send('reconnect');
  await probe.waitFor((e) => e.event === 'state' && e.state === 'connected', '重连成功', { from: m });
  await sleep(500);
  gpu.close();
  await probe.waitFor((e) => e.event === 'light' && e.sessions.length === 0, '开发机掉线', { from: m });
  gpu = await machine('gpu-e2e', waiting);
  await probe.waitLight('permission', '开发机回来', () => true, { from: probe.mark() - 1 });
  await sleep(500);
  assert.deepEqual(island(m), [], '重连和开发机回来都不算');

  m = probe.mark();
  hook('UserPromptSubmit', 'running');
  gpu.push([S('deploy', '/home/sam/deploy', { isRunning: true, phase: 'running' })]);
  await probe.waitLight('working', '接着干', () => true, { from: m });
  hook('Stop', 'done');
  await probe.waitFor((e) => e.event === 'island', '做完', { from: m });
  assert.deepEqual(island(m), ['finished gpu-e2e::deploy']);
});

test('会话里的标题只在菜单里：岛自己展开时用会话名', { timeout: 60_000 }, async (t) => {
  const titled = (extra) => S('new-claude-1', '/home/sam/api', { title: 'Fix login', titleSource: 'auto', agentTitle: 'Fix login', ...extra });
  const gpu = await machine('gpu-e2e', [titled()]);
  const probe = new Probe();
  t.after(() => { if (probe.exited === null) probe.proc.kill(); gpu.close(); });
  await probe.waitLight('idle', '连上', (e) => e.sessions.length === 1);
  const m = probe.mark();
  gpu.push([titled({ phase: 'waiting' })]);
  gpu.hook({ hookEvent: 'PermissionRequest', hookState: 'done', sessionId: 'new-claude-1', tmuxSession: 'new-claude-1' });
  await probe.waitFor((e) => e.event === 'island' && e.kind === 'waiting', '岛自己展开', { from: m });
  const { sessions: [row] } = probe.lastLight();
  assert.equal(row.islandName, 'api');
  assert.equal(row.name, 'Fix login');
});

test('菜单栏收到我开着的页面在哪些网址上：页面开、关后更新，菜单栏自己不算', { timeout: 60_000 }, async (t) => {
  const { body: { token } } = await request('POST', '/api/login', { body: { username: 'admin', password: ADMIN_PASS } });
  const page = async (origin) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`, { origin });
    sockets.push(ws);
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return ws;
  };
  await page('https://workbox.example.ts.net:3443');
  const probe = new Probe();
  t.after(() => { if (probe.exited === null) probe.proc.kill(); });
  const pages = (origins) => probe.waitFor((e) => e.event === 'pages' && e.origins.join() === origins.join(), `页面 ${origins}`, { from: probe.mark() });
  await pages(['https://workbox.example.ts.net:3443']);
  const opened = pages(['http://100.64.0.10:3000', 'https://workbox.example.ts.net:3443']);
  const second = await page('http://100.64.0.10:3000');
  await opened;
  const closed = pages(['https://workbox.example.ts.net:3443']);
  second.close();
  await closed;
});

test('菜单栏核心连真 relay：灯色、排除规则、做完未看、换机、断线重连、票失效', { timeout: 120_000 }, async () => {
  const mini = await machine('workbox', [
    S('mine', '/Users/kai/Hare'),
    S('robin-free', '/Users/kai/robin/paper', { isRunning: true, phase: 'running' }),
    S('robin-owned', '/Users/kai/x', { isRunning: true, phase: 'running' }),
    S('free', '/Users/kai/other', { tool: 'codex', agent: 'codex' }),
  ]);
  const probe = new Probe();
  try {
    await probe.waitFor((e) => e.event === 'login' && e.username === 'admin', '登录');
    // 1. 排除规则：robin 名下的由 relay（ownOnly=1）挡掉，robin 目录下的无主会话由菜单栏按 cwd 排除
    let e = await probe.waitLight('idle', '初始空闲', (x) => x.sessions.length === 2);
    assert.deepEqual(names(e), ['free=idle', 'mine=idle'], '默认只显示会话名，不带机器');
    assert.equal(e.summary, 'idle (permission 0 · question 0 · done 0 · working 0 · idle 2)');
    assert.equal(e.user, 'admin');

    // 2. hook 点亮：relay 用消息里的终端会话名把助手的 UUID 对到 zmx 会话。
    const uuid = crypto.randomUUID();
    let m = probe.mark();
    mini.hook({ hookEvent: 'UserPromptSubmit', hookState: 'running', sessionId: uuid, tmuxSession: 'mine' });
    e = await probe.waitLight('working', 'UserPromptSubmit → 工作中', () => true, { from: m });
    assert.deepEqual(names(e), ['free=idle', 'mine=working']);

    // 3. robin 的会话干完了：不闪、不变
    m = probe.mark();
    mini.hook({ hookEvent: 'Stop', hookState: 'done', sessionId: crypto.randomUUID(), tmuxSession: 'robin-free' });
    mini.hook({ hookEvent: 'Stop', hookState: 'done', sessionId: 'robin-owned', tmuxSession: 'robin-owned' });
    // 4. 我的会话干完了：灯变「完成 · 等你」并闪
    mini.hook({ hookEvent: 'Stop', hookState: 'done', sessionId: uuid, tmuxSession: 'mine' });
    e = await probe.waitLight('done', 'Stop → 完成 · 等你', () => true, { from: m });
    assert.deepEqual(e.flash, ['workbox::mine']);
    assert.ok(!probe.events.slice(m).some((x) => x.event === 'light' && x.light !== 'working' && x.light !== 'done'),
      'robin 的 Stop 不应改变我的灯');
    // daemon 随后推的列表（灯已熄、phase=idle）不会把「完成」冲掉
    mini.push([S('mine', '/Users/kai/Hare'), ...mini.sessions.slice(1)]);
    await sleep(500);
    assert.equal(probe.lastLight().light, 'done');

    // Opening the menu leaves the event unread. Opening its session acknowledges that exact event.
    m = probe.mark();
    probe.send('menu');
    e = await probe.waitLight('done', 'menu preserves unread completion', () => true, { from: m });
    assert.deepEqual(e.needsYou, ['workbox::mine']);
    m = probe.mark();
    probe.send('open workbox::mine');
    e = await probe.waitLight('done', 'read receipt removes only the reminder', x => x.needsYou.length === 0, { from: m });
    assert.deepEqual(e.flash, []);

    // 6. 等权限：列表里 daemon phase = waiting（新开的菜单栏 / 断线期间也认得出）
    m = probe.mark();
    mini.hook({ hookEvent: 'UserPromptSubmit', hookState: 'running', sessionId: 'free', tmuxSession: 'free' });
    await probe.waitFor(x => x.event === 'light' && names(x).includes('free=working'), 'free 开工', { from: m });
    mini.push([S('mine', '/Users/kai/Hare'), mini.sessions[1], mini.sessions[2],
      S('free', '/Users/kai/other', { tool: 'codex', phase: 'waiting' })]);
    mini.hook({ hookEvent: 'PermissionRequest', hookState: 'done', sessionId: 'free', tmuxSession: 'free' });
    e = await probe.waitLight('permission', '等你确认', () => true, { from: m });
    assert.deepEqual(e.flash, ['workbox::free']);
    m = probe.mark();
    probe.send('menu');
    e = await probe.waitLight('permission', 'menu leaves approval pending', () => true, { from: m });
    assert.deepEqual(e.needsYou, ['workbox::free']);

    // 7. 第二台开发机：分区合并；跨机重名才加机器后缀；下线后它的会话摘掉
    m = probe.mark();
    const gpu = await machine('gpu-e2e', [
      S('cc-7d1f0c1e', '/home/sam/proj-z', { isRunning: true, phase: 'running' }),
      S('mine', '/home/sam/mine'),
    ]);
    e = await probe.waitFor((x) => x.event === 'light' && x.sessions.length === 4, '第二台机器上线', { from: m });
    assert.deepEqual(names(e).sort(), ['free=permission', 'mine · gpu-e2e=idle', 'mine · workbox=done', 'proj-z=working'].sort());
    m = probe.mark();
    gpu.close();
    e = await probe.waitFor((x) => x.event === 'light' && x.sessions.length === 2, '第二台机器下线', { from: m });
    assert.deepEqual(names(e), ['free=permission', 'mine=done'], '不再重名，后缀去掉');

    // 8. 断线重连（模拟睡眠唤醒）：阶段记忆保留；重连期间错过的 Stop 由 daemon phase 补上
    m = probe.mark();
    probe.send('reconnect');
    mini.push([S('mine', '/Users/kai/Hare'), mini.sessions[1], mini.sessions[2],
      S('free', '/Users/kai/other', { tool: 'codex', phase: 'idle' })]);
    mini.hook({ hookEvent: 'Stop', hookState: 'done', sessionId: 'free', tmuxSession: 'free' });
    await probe.waitFor((x) => x.event === 'state' && x.state === 'connected', '重连成功', { from: m });
    e = await probe.waitLight('done', '断线期间完成的会话', x => x.needsYou.includes('workbox::free'), { from: m });
    assert.deepEqual(names(e), ['free=done', 'mine=done']);

    // 9. 票失效（改密码让旧票全作废、踢掉已连上的设备）：probe 续期被 401 拒 → 判定登录失效
    const login = await request('POST', '/api/login', { body: { username: 'admin', password: ADMIN_PASS } });
    m = probe.mark();
    const changed = await request('POST', '/api/change-password', {
      token: login.body.token, body: { oldPassword: ADMIN_PASS, newPassword: `${ADMIN_PASS}x` },
    });
    assert.equal(changed.status, 200);
    await probe.waitFor((x) => x.event === 'state' && x.state === 'unauthorized', '票失效 → 未登录', { from: m, ms: 15000 });
    const end = Date.now() + 5000;
    while (probe.exited === null && Date.now() < end) await sleep(50);
    assert.equal(probe.exited, 3);
  } finally {
    if (probe.exited === null) probe.proc.kill();
  }
});
