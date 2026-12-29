// packages/server/tests/relay-security.test.js
// relay 安全边界的端到端行为：真 HTTP 服务、真 WebSocket 握手（浏览器 JWT / 开发机 token）、
// 真 sql.js 临时库，没有 mock。开发机一端由测试自己扮演 —— 它就是一条带 x-machine-token 的 WS 连接，
// 收到什么、回什么都走线上同一套协议。

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-relay-security-'));
// auth.js / relay.js 在模块顶层读这几个变量，必须在 require 之前设好
process.env.DB_PATH = path.join(TMP, 'users.db');
process.env.JWT_SECRET = 'relay-security-test-secret';
process.env.MACHINE_TOKENS = 'legacy-token';

const WebSocket = require('ws');
const jwt = require('jsonwebtoken');

let server, port, relay, owners, machineTokens;
let tokens = {};          // username → JWT
let boundToken;           // 台账机器 bound1 的 token
const sockets = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等到 list 里出现满足 pred 的消息；超时报错而不是挂死。 */
async function waitFor(list, pred, what, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = list.find(pred);
    if (hit) return hit;
    await sleep(10);
  }
  throw new Error(`超时：${what}`);
}

/** 等连接关闭并返回关闭码；该断没断时报错而不是让整个测试文件挂死。 */
function closedWithin(ws, what, ms = 2000) {
  return Promise.race([ws.closed, sleep(ms).then(() => { throw new Error(`超时：${what}`); })]);
}

function rejectedWithin(ws, what, ms = 2000) {
  return Promise.race([ws.rejected, sleep(ms).then(() => { throw new Error(`超时：${what}`); })]);
}

function track(ws) {
  ws.msgs = [];
  ws.closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
  // 握手就被拒（relay 在升级前验凭据，回 HTTP 401）：ws 报 Unexpected server response: 401
  ws.rejected = new Promise((resolve) => ws.on('error', (e) => {
    const m = /Unexpected server response: (\d+)/.exec(e.message);
    if (m) resolve(Number(m[1]));
  }));
  ws.on('message', (d) => ws.msgs.push(JSON.parse(d)));
  sockets.push(ws);
  return ws;
}

async function openBrowser(username) {
  const ws = track(new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(tokens[username])}`));
  await waitFor(ws.msgs, (m) => m.type === 'whoami', `${username} 握手`);
  return ws;
}

/** 扮演开发机：握手后像 daemon 一样先报一轮 active_sessions。sessions = null 表示还没报。 */
async function openMachine(token, machineId, sessions = []) {
  const ws = track(new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { 'x-machine-token': token, 'x-machine-id': machineId },
  }));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('close', reject); });
  if (sessions) ws.send(JSON.stringify({ type: 'active_sessions', sessions }));
  await sleep(50);
  return ws;
}

const send = (ws, msg) => ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));

function request(method, pathname, { token, body, raw } = {}) {
  return new Promise((resolve, reject) => {
    const payload = raw !== undefined ? Buffer.from(raw) : body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {};
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
        resolve({ status: res.statusCode, body: json });
      });
    });
    r.on('error', reject);
    // 处理器挂掉不回响应时要报错，而不是让测试文件一直等下去
    r.setTimeout(2000, () => r.destroy(new Error(`超时：${method} ${pathname} 无响应`)));
    if (payload) r.write(payload);
    r.end();
  });
}

before(async () => {
  const { app } = require('../index.js');
  const { RelayServer } = require('../relay.js');
  const auth = require('../auth.js');
  owners = require('../session-owners.js');
  machineTokens = require('../machine-tokens.js');
  await auth.createUser('admin', 'admin-pass', 'admin');
  await auth.createUser('alice', 'alice-pass');
  await auth.createUser('bob', 'bob-pass');
  await owners.init();
  await machineTokens.init();
  const invite = machineTokens.createInvite({ machineId: 'bound1' });
  boundToken = machineTokens.redeemInvite(invite.code).machineToken;

  server = http.createServer(app);
  relay = new RelayServer();
  global.relayServer = relay;
  relay.attachToHttpServer(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  for (const [u, p] of [['admin', 'admin-pass'], ['alice', 'alice-pass'], ['bob', 'bob-pass']]) {
    const res = await request('POST', '/api/login', { body: { username: u, password: p } });
    tokens[u] = res.body.token;
  }
});

after(() => {
  for (const s of sockets) s.terminate();
  server?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ── 1. open_terminal 认领 ───────────────────────────────────

test('the first inventory attaches restored tabs and forwards only the pending form submission for a missing session', async () => {
  const machineId = 'workbox';
  const machine = await openMachine('legacy-token', machineId, null);
  const viewer = await openBrowser('admin');
  const creator = await openBrowser('alice');
  const open = (sessionId, extra) => ({ type: 'open_terminal', machineId, sessionId, command: ['/bin/sh'], cwd: '/tmp', ...extra });
  send(viewer, open('restored', { cols: 100, rows: 32 }));
  send(viewer, open('gone', { cols: 100, rows: 32 }));
  send(creator, open('cancelled', { create: true }));
  send(creator, { type: 'close_terminal', machineId, sessionId: 'cancelled' });
  send(creator, open('new-shell', { create: true }));
  for (const browser of [viewer, creator]) {
    const pong = once(browser, 'pong');
    browser.ping();
    await pong;
  }
  assert.equal(machine.msgs.some(m => m.type === 'pty_open'), false);
  assert.equal(owners.getOwner(machineId, 'new-shell'), null);
  await waitFor(creator.msgs, m => m.type === 'terminal_launch_wait' && m.sessionId === 'new-shell' && m.waiting, 'form waits for inventory');
  assert.equal(creator.msgs.some(m => m.type === 'pty_error' && m.sessionId === 'cancelled'), false);
  send(machine, { type: 'active_sessions', sessions: [{ sessionId: 'restored' }] });
  const attached = await waitFor(machine.msgs, m => m.type === 'pty_open' && m.sessionId === 'restored', 'restored viewer');
  assert.equal(attached.command, undefined);
  assert.equal(attached.cwd, undefined);
  assert.equal(attached.rows, 32);
  const created = await waitFor(machine.msgs, m => m.type === 'pty_open' && m.sessionId === 'new-shell', 'explicit launch');
  assert.deepEqual(created.command, ['/bin/sh']);
  assert.equal(created.cwd, '/tmp');
  assert.equal(attached.attachOnly, true);
  assert.equal(created.create, true);
  assert.equal(machine.msgs.some(m => m.type === 'pty_open' && m.sessionId === 'cancelled'), false);
  assert.equal(owners.getOwner(machineId, 'new-shell'), 'alice');
  const isLaunchWait = m => m.type === 'terminal_launch_wait' && m.sessionId === 'new-shell';
  await waitFor(creator.msgs, m => isLaunchWait(m) && m.waiting === false, 'forwarded launch deadline starts');
  const waits = creator.msgs.filter(isLaunchWait);
  assert.deepEqual(waits.map(m => m.waiting), [true, false]);
  const receipt = { type: 'terminal_launch_wait', sessionId: 'new-shell', browserId: created.browserId };
  const mark = creator.msgs.length;
  send(machine, { ...receipt, waiting: 'yes' });
  send(machine, { ...receipt, waiting: true });
  await waitFor(creator.msgs, (m, i) => i >= mark && isLaunchWait(m) && m.waiting === true, 'daemon deferred creation');
  assert.deepEqual(creator.msgs.slice(mark).filter(isLaunchWait).map(m => m.waiting), [true]);
  assert.equal(viewer.msgs.some(isLaunchWait), false);
  assert.equal(machine.msgs.some(m => m.type === 'pty_open' && m.sessionId === 'gone'), false);
  // A saved tab can finish mounting immediately after the first report as well.
  send(viewer, open('gone', { cols: 100, rows: 32 }));
  send(viewer, open('restored', { cols: 101, rows: 32 }));
  await waitFor(machine.msgs, m => m.type === 'pty_open' && m.cols === 101, 'second live attachment');
  assert.equal(machine.msgs.some(m => m.type === 'pty_open' && m.sessionId === 'gone'), false);
  viewer.close(); creator.close(); machine.close();
});

test('已有主人的会话：机器离线时别人 open_terminal 被拒绝，归属不变，机器回来后仍是原主', async () => {
  owners.setOwner('off1', 'bob-uuid-1', 'bob');
  const alice = await openBrowser('alice');
  send(alice, { type: 'open_terminal', machineId: 'off1', sessionId: 'bob-uuid-1', cols: 100, rows: 30 });
  await waitFor(alice.msgs, (m) => m.type === 'pty_error' && m.sessionId === 'bob-uuid-1', 'alice 被拒');
  assert.equal(owners.getOwner('off1', 'bob-uuid-1'), 'bob');

  const machine = await openMachine('legacy-token', 'off1', [{ sessionId: 'bob-uuid-1' }]);
  send(alice, { type: 'terminal_input', machineId: 'off1', sessionId: 'bob-uuid-1', data: 'eA==' });
  await sleep(100);
  assert.equal(machine.msgs.some((m) => m.type === 'pty_input'), false, 'alice 的输入不能到达 bob 的会话');
  alice.close(); machine.close();
});

test('机器刚连上、还没报 active_sessions 时不认领：普通用户被拒，台账不落', async () => {
  const machine = await openMachine('legacy-token', 'fresh1', null);
  const alice = await openBrowser('alice');
  send(alice, { type: 'open_terminal', machineId: 'fresh1', sessionId: 'main', cols: 100, rows: 30 });
  await waitFor(alice.msgs, (m) => m.type === 'pty_error' && m.sessionId === 'main', 'alice 被拒');
  assert.equal(owners.getOwner('fresh1', 'main'), null);
  assert.equal(machine.msgs.some((m) => m.type === 'pty_open'), false);

  // 报过列表之后，同一个 id 才按新建会话认领
  send(machine, { type: 'active_sessions', sessions: [] });
  await sleep(50);
  send(alice, { type: 'open_terminal', create: true, machineId: 'fresh1', sessionId: 'new-claude-1', cols: 100, rows: 30 });
  await waitFor(machine.msgs, (m) => m.type === 'pty_open' && m.sessionId === 'new-claude-1', '新建会话下发');
  assert.equal(owners.getOwner('fresh1', 'new-claude-1'), 'alice');
  alice.close(); machine.close();
});

test('会落到别人 zmx 窗口上的新 sessionId（cc- 前缀 / 清洗后会变的字符 / 超长）不认领', async () => {
  owners.setOwner('alias1', 'bob-uuid-2', 'bob');
  const machine = await openMachine('legacy-token', 'alias1', [{ sessionId: 'bob-uuid-2' }]);
  const alice = await openBrowser('alice');
  const aliases = ['cc-bob-uuid-2', 'bob-uuid-2.', 'bob-uuid-2 ', 'bob-uuid-2-', 'x'.repeat(49)];
  for (const sessionId of aliases) {
    send(alice, { type: 'open_terminal', create: true, machineId: 'alias1', sessionId, cols: 100, rows: 30 });
    await waitFor(alice.msgs, (m) => m.type === 'pty_error' && m.sessionId === sessionId, `拒绝 ${sessionId}`);
    assert.equal(owners.getOwner('alias1', sessionId), null);
  }
  assert.equal(machine.msgs.some((m) => m.type === 'pty_open'), false);
  alice.close(); machine.close();
});

test('认领新会话时清掉该 key 上残留的共享名单', async () => {
  owners.addShare('claim1', 'new-codex-9', 'bob');   // 管理员共享过一个后来消失的无主会话
  const machine = await openMachine('legacy-token', 'claim1', []);
  const alice = await openBrowser('alice');
  send(alice, { type: 'open_terminal', create: true, machineId: 'claim1', sessionId: 'new-codex-9', cols: 100, rows: 30 });
  await waitFor(machine.msgs, (m) => m.type === 'pty_open', '新建会话下发');
  assert.equal(owners.getOwner('claim1', 'new-codex-9'), 'alice');
  assert.deepEqual(owners.getShares('claim1', 'new-codex-9'), []);
  alice.close(); machine.close();
});

// ── 2. 文件浏览回执定向 ─────────────────

test('read_file / list_dir 的回执只发给发起请求的浏览器', async () => {
  const machine = await openMachine('legacy-token', 'fs1', []);
  const alice = await openBrowser('alice');
  const bob = await openBrowser('bob');
  const admin = await openBrowser('admin');

  send(bob, { type: 'read_file', machineId: 'fs1', path: '/home/bob/notes.md' });
  send(bob, { type: 'list_dir', machineId: 'fs1', path: '/home/bob' });
  await waitFor(machine.msgs, (m) => m.type === 'list_dir', '请求下发');
  const read = machine.msgs.find((m) => m.type === 'read_file');
  const dir = machine.msgs.find((m) => m.type === 'list_dir');
  assert.equal(read.path, '/home/bob/notes.md');
  assert.ok(read.requestId);
  send(machine, { type: 'file_content', requestId: read.requestId, path: read.path, content: 'BOB-SECRET' });
  send(machine, { type: 'dir_entries', requestId: dir.requestId, path: dir.path, entries: [{ name: 'private', path: '/home/bob/private' }] });

  await waitFor(bob.msgs, (m) => m.type === 'file_content' && m.content === 'BOB-SECRET', 'bob 收到文件');
  await waitFor(bob.msgs, (m) => m.type === 'dir_entries' && m.machineId === 'fs1', 'bob 收到目录');
  await sleep(50);
  for (const other of [alice, admin]) {
    assert.equal(other.msgs.some((m) => m.type === 'file_content' || m.type === 'dir_entries'), false);
  }
  // 没人在等的重复回执直接丢弃
  bob.msgs.length = 0;
  send(machine, { type: 'file_content', requestId: read.requestId, path: read.path, content: 'again' });
  await sleep(50);
  assert.equal(bob.msgs.some((m) => m.type === 'file_content'), false);
  alice.close(); bob.close(); admin.close(); machine.close();
});

// ── 3. JWT 密钥 ─────────────────────────────────────────────

test('没设 JWT_SECRET：首次生成 0600 密钥文件并跨进程复用，旧的公开默认串签的票无效', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-jwt-secret-'));
  try {
    const env = { ...process.env, DB_PATH: path.join(dir, 'users.db') };
    delete env.JWT_SECRET;
    const run = (code) => execFileSync(process.execPath, ['-e', code], { cwd: path.join(__dirname, '..'), env, encoding: 'utf8' }).trim();
    const signed = run(`const a=require('./auth');a.createUser('alice','test-password').then(user=>console.log(a.generateToken(user)))`);
    const secretFile = path.join(dir, 'jwt-secret');
    assert.equal(fs.statSync(secretFile).mode & 0o777, 0o600);
    assert.ok(fs.readFileSync(secretFile, 'utf8').trim().length >= 64);

    const forged = jwt.sign({ id: 9, username: 'u', role: 'admin', tv: 0 }, 'change-me-in-production');
    const verdict = JSON.parse(run(`const a=require('./auth');a.getDb().then(()=>console.log(JSON.stringify({
      own: !!a.verifyToken(${JSON.stringify(signed)}), forged: !!a.verifyToken(${JSON.stringify(forged)}) })))`));
    assert.deepEqual(verdict, { own: true, forged: false });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── 4. HTTP 字段类型 + async 异常兜底 ────────────────────────

test('登录等接口字段类型不对回 400，async 处理器抛错回 500，进程不退出', async () => {
  for (const body of [{ username: {}, password: 'x' }, { username: 'alice', password: 123 }, { username: ['alice'], password: 'alice-pass' }]) {
    assert.equal((await request('POST', '/api/login', { body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await request('POST', '/api/change-password', { token: tokens.alice, body: { oldPassword: 1, newPassword: 'abcdefg' } })).status, 400);
  assert.equal((await request('POST', '/api/admin/users', { token: tokens.admin, body: { username: { $: 1 }, password: 'abcdefg' } })).status, 400);
  assert.equal((await request('POST', '/api/session-owners', { token: tokens.admin, body: { machineId: 'm', sessionId: ['s'], owner: 'bob' } })).status, 400);

  // 认证只接受当前库中的用户。
  const odd = jwt.sign({ id: 1, username: {}, role: 'user' }, process.env.JWT_SECRET);
  assert.equal((await request('GET', '/api/me', { token: odd })).status, 401);

  const tmp = `${process.env.DB_PATH}.${process.pid}.tmp`;
  fs.mkdirSync(tmp);
  try {
    assert.equal((await request('PATCH', '/api/profile', { token: tokens.alice, body: { nickname: 'Alice' } })).status, 500);
  } finally {
    fs.rmdirSync(tmp);
  }

  assert.equal((await request('POST', '/api/login', { body: { username: 'alice', password: 'alice-pass' } })).status, 200, '服务还活着');
});

// ── 5. WS 畸形消息 ──────────────────────────────────────────

test('畸形 WS 消息被丢弃：非对象、关键字段非字符串都不会打崩 relay，连接照常可用', async () => {
  const machine = await openMachine('legacy-token', 'junk1', []);
  const alice = await openBrowser('alice');
  for (const raw of ['null', '[]', '"x"', '7', '{"type":{}}', '{"type":"constructor","machineId":"junk1"}']) send(alice, raw);
  send(alice, { type: 'open_terminal', machineId: {}, sessionId: 'x' });
  send(alice, { type: 'open_terminal', machineId: 'junk1', sessionId: ['x'] });
  send(alice, { type: 'create_folder', parentId: { a: 1 }, name: 'f' });
  send(alice, { type: 'create_folder', parentId: null, name: ['f'] });
  send(alice, { type: 'move_session', machineId: 'junk1', sessionId: 'x', folderId: { a: 1 } });
  send(machine, 'null');
  send(machine, '[1]');
  await sleep(100);
  assert.equal(machine.msgs.some((m) => m.type === 'pty_open'), false);
  assert.deepEqual(require('../session-folders.mts').listFolders('alice'), [], '畸形的 create_folder 没有建出文件夹');

  send(alice, { type: 'open_terminal', create: true, machineId: 'junk1', sessionId: 'new-claude-2', cols: 100, rows: 30 });
  await waitFor(machine.msgs, (m) => m.type === 'pty_open' && m.sessionId === 'new-claude-2', '合法消息照常转发');
  send(alice, { type: 'terminal_input', machineId: 'junk1', sessionId: 'new-claude-2', data: { evil: true } });
  send(alice, { type: 'terminal_input', machineId: 'junk1', sessionId: 'new-claude-2', data: 'aGk=' });
  await waitFor(machine.msgs, (m) => m.type === 'pty_input', '合法输入到达');
  assert.deepEqual(machine.msgs.filter((m) => m.type === 'pty_input').map((m) => m.data), ['aGk=']);
  alice.close(); machine.close();
});

// ── 6. 旧全局 token 冒充已登记机器 ───────────────────────────

test('旧全局 token 报已登记机器的名字被拒绝，真机连接不受影响', async () => {
  const real = await openMachine(boundToken, 'whatever', []);
  const fake = track(new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { 'x-machine-token': 'legacy-token', 'x-machine-id': 'bound1' },
  }));
  assert.equal(await rejectedWithin(fake, '冒充连接被拒'), 401);
  assert.equal(relay.getMachine('bound1')?.ws.readyState, 1);
  assert.equal(real.readyState, WebSocket.OPEN);

  const admin = await openBrowser('admin');
  send(admin, { type: 'open_terminal', create: true, machineId: 'bound1', sessionId: 'new-claude-3', cols: 100, rows: 30 });
  await waitFor(real.msgs, (m) => m.type === 'pty_open', '真机收到下发');
  admin.close(); real.close();
});

// ── 7. 换 token 后踢掉旧连接 ─────────────────────────────────

test('用邀请码给已登记机器换 token：旧凭据建立的连接被踢下线，旧 token 再也连不上', async () => {
  const old = await openMachine(boundToken, 'bound1', []);
  const invite = await request('POST', '/api/machines/invite', { token: tokens.admin, body: { machineId: 'bound1' } });
  const joined = await request('POST', '/api/machines/join', { body: { code: invite.body.code } });
  assert.equal(joined.status, 200);
  assert.equal(await closedWithin(old, '旧连接被踢'), 4003);

  const retry = track(new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { 'x-machine-token': boundToken } }));
  assert.equal(await rejectedWithin(retry, '旧 token 被拒'), 401);
  const fresh = await openMachine(joined.body.machineToken, 'bound1', []);
  assert.equal(relay.getMachine('bound1')?.ws.readyState, 1);
  fresh.close();
});

test('移除一台开发机（在线、离线都一样）：见过它的人都知道它不会回来，之后才连上的也知道，没见过的人不会得知它的名字；换 token 不算移除，重新装机后撤回', async () => {
  const join = async () => {
    const invite = await request('POST', '/api/machines/invite', { token: tokens.admin, body: { machineId: 'retired' } });
    return (await request('POST', '/api/machines/join', { body: { code: invite.body.code } })).body.machineToken;
  };
  const remove = async () => assert.equal((await request('DELETE', '/api/machines/retired', { token: tokens.admin })).status, 200);
  const alice = await openBrowser('alice');
  /** 从现在起等一份符合的 machine_list */
  const listed = (online, removed, what) => waitFor(alice.msgs, m => m.type === 'machine_list'
    && m.machines.some(x => x.machineId === 'retired') === online && m.removed.includes('retired') === removed, what);

  await openMachine(await join(), 'retired', []);
  await listed(true, false, '连上');
  alice.msgs.length = 0;
  const token = await join();
  await listed(false, false, '换 token：断开了，但没有移除');
  await openMachine(token, 'retired', []);
  await remove();
  await listed(false, true, '在线时移除');

  alice.msgs.length = 0;
  const again = await openMachine(await join(), 'retired', []);
  await listed(true, false, '重新装机');
  again.close();
  await listed(false, false, '离线');
  await remove();
  await listed(false, true, '离线时移除');
  for (const [name, removed] of [['alice', ['retired']], ['admin', ['retired']], ['bob', []]]) {
    const late = await openBrowser(name);
    assert.deepEqual((await waitFor(late.msgs, m => m.type === 'machine_list', '后来的页面')).removed, removed, name);
    late.close();
  }
  alice.close();
});

// ── 8. Hook 事件与会话归属 ─────────────────────

test('hook 的窗口名关联 UUID，只有主人收到后续仅带 UUID 的事件', async () => {
  const machine = await openMachine('legacy-token', 'workbox', []);
  const alice = await openBrowser('alice');
  const bob = await openBrowser('bob');
  send(alice, { type: 'open_terminal', create: true, machineId: 'workbox', sessionId: 'new-claude-100', cols: 100, rows: 30 });
  await waitFor(machine.msgs, (m) => m.type === 'pty_open', '新建会话下发');
  const sessionId = 'aaaa0000-0000-4000-8000-000000000001';

  // claude 在 alice 的会话里跑起来，hook 报出 UUID 与它所在的 zmx 窗口（dashboard 建的带 cc- 前缀）
  send(machine, { type: 'hook_event', hookEvent: 'UserPromptSubmit', hookState: 'running', sessionId, tmuxSession: 'cc-new-claude-100' });
  await waitFor(alice.msgs, m => m.type === 'hook_event' && m.sessionId === sessionId, 'alice 收到 hook');
  assert.equal(owners.getOwner('workbox', sessionId), 'alice');

  send(machine, { type: 'hook_event', hookEvent: 'Stop', hookState: 'done', sessionId });
  await waitFor(alice.msgs, m => m.type === 'hook_event' && m.hookEvent === 'Stop', '按 UUID 投递');
  owners.setOwner('workbox', 'main', 'bob');
  send(machine, { type: 'active_sessions', sessions: [{ sessionId: 'main' }] });
  await waitFor(bob.msgs, m => m.type === 'active_sessions' && m.sessions.some(s => s.sessionId === 'main'), 'bob 收到后续列表');
  assert.equal(bob.msgs.some((m) => m.type === 'hook_event'), false);
  alice.close(); bob.close(); machine.close();
});

test('开发机连上了、还没报会话：状态变化照常到，但不替它发一份空列表（页面会把它的会话全清掉）；报过之后带着这个状态', async () => {
  owners.setOwner('early', 'work', 'alice');
  const alice = await openBrowser('alice');
  const machine = await openMachine('legacy-token', 'early', null);
  const lists = () => alice.msgs.filter(m => m.type === 'active_sessions' && m.machineId === 'early');
  send(machine, { type: 'hook_event', hookEvent: 'UserPromptSubmit', hookState: 'running', sessionId: 'work', tmuxSession: 'work' });
  send(machine, { type: 'hook_event', hookEvent: 'PermissionRequest', hookState: 'done', sessionId: 'work', tmuxSession: 'work' });
  await waitFor(alice.msgs, m => m.type === 'hook_event' && m.hookEvent === 'PermissionRequest', '状态变化');
  global.relayServer.refreshSessionLists();
  send(alice, { type: 'suggest_machines', requestId: 'after' });
  await waitFor(alice.msgs, m => m.type === 'machine_suggestions' && m.requestId === 'after', '前面的都到了');
  assert.deepEqual(lists(), []);

  send(machine, { type: 'active_sessions', sessions: [{ sessionId: 'work' }] });
  await waitFor(alice.msgs, m => m.type === 'active_sessions' && m.machineId === 'early', '第一份列表');
  assert.deepEqual(lists()[0].sessions.map(x => x.sessionId), ['work']);
  alice.close(); machine.close();
});

test('hook_event 推断不改已有归属、不凭空认领，手动建的 zmx 名（无 cc-）也能对上', async (t) => {
  owners.setOwner('hook2', 'main', 'bob');              // 手动建的 zmx 会话，sessionId 就是 zmx 名
  owners.setOwner('hook2', 'uuid-owned', 'admin');
  const machine = await openMachine('legacy-token', 'hook2', [{ sessionId: 'main' }]);
  send(machine, { type: 'hook_event', hookState: 'running', sessionId: 'uuid-main', tmuxSession: 'main' });
  send(machine, { type: 'hook_event', hookState: 'running', sessionId: 'uuid-owned', tmuxSession: 'main' });
  send(machine, { type: 'hook_event', hookState: 'running', sessionId: 'uuid-ghost', tmuxSession: 'cc-nobody-registered' });
  send(machine, { type: 'hook_event', hookState: 'running', sessionId: 'uuid-other-machine', tmuxSession: 'main', machineId: 'hook1' });
  // The relay handles one connection's messages in order, so the last one taking effect means all were handled
  await t.waitFor(() => assert.equal(owners.getOwner('hook2', 'uuid-other-machine'), 'bob'), { timeout: 5000 });
  assert.equal(owners.getOwner('hook2', 'uuid-main'), 'bob');
  assert.equal(owners.getOwner('hook2', 'uuid-owned'), 'admin', '已有主的 UUID 不改归属');
  assert.equal(owners.getOwner('hook2', 'uuid-ghost'), null, 'zmx 对不上台账就不认领');
  // machineId 以连接为准，消息里自报的不作数：登记在 hook2，不会落到 hook1
  assert.equal(owners.getOwner('hook1', 'uuid-other-machine'), null);
  assert.equal(owners.getOwner('hook2', 'uuid-other-machine'), 'bob');
  machine.close();
});

test('浏览器发来的 hook_event 被丢弃，不能借它认领别人的 UUID', async () => {
  owners.setOwner('hook3', 'new-claude-7', 'alice');
  const machine = await openMachine('legacy-token', 'hook3', [{ sessionId: 'new-claude-7' }]);
  const bob = await openBrowser('bob');
  send(bob, { type: 'hook_event', machineId: 'hook3', sessionId: 'uuid-victim', tmuxSession: 'cc-new-claude-7' });
  owners.setOwner('hook3', 'new-bob-1', 'bob');
  send(bob, { type: 'hook_event', machineId: 'hook3', sessionId: 'uuid-victim', tmuxSession: 'cc-new-bob-1' });
  await sleep(100);
  assert.equal(owners.getOwner('hook3', 'uuid-victim'), null);
  assert.equal(machine.msgs.some((m) => m.type === 'hook_event'), false);
  bob.close(); machine.close();
});

// ── 第二轮审核：不需要凭据的崩溃、错误信息、未知发起者的回执 ──────────

/** 用裸 TCP 发一个 WS 升级请求，返回 socket（升级响应读完之后）。 */
function rawUpgrade(requestTarget) {
  const net = require('node:net');
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => {
      s.write(`GET ${requestTarget} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    s.on('error', () => {});
    s.once('data', () => resolve(s));
    s.once('close', () => resolve(s));
  });
}

test('非法 WS 帧、解析不了的升级 URL 都打不崩 relay（无需任何凭据）', async () => {
  // 保留 opcode 3 的帧（带掩码）：ws 会 emit 'error'，没有监听者时进程直接退出
  const badFrame = Buffer.from([0x83, 0x80, 0, 0, 0, 0]);
  const unauthed = await rawUpgrade('/ws?token=bad');
  unauthed.write(badFrame);
  const authed = await rawUpgrade(`/ws?token=${encodeURIComponent(tokens.alice)}`);
  authed.write(badFrame);
  const machineSock = await rawUpgrade('/ws');   // 没带机器 token，按浏览器处理
  machineSock.write(badFrame);
  const badUrl = await rawUpgrade('http://[/ws');
  await sleep(150);
  for (const s of [unauthed, authed, machineSock, badUrl]) s.destroy();

  // 进程还活着，连接表里也没有残留
  assert.equal((await request('POST', '/api/login', { body: { username: 'alice', password: 'alice-pass' } })).status, 200);
  const alice = await openBrowser('alice');
  assert.equal([...relay.browsers.values()].filter((b) => b.user.username === 'alice').length, 1);
  alice.close();
});

test('HTTP 出错不回堆栈：坏 JSON、join 传对象都回 JSON 错误且不含服务器路径', async () => {
  for (const [method, pathname, opts, status] of [
    ['POST', '/api/login', { raw: '{bad' }, 400],
    ['POST', '/api/machines/join', { body: { code: { toString: 1 } } }, 400],
    ['POST', '/api/machines/join', { body: { code: 'vai_X', machineId: { a: 1 } } }, 400],
    ['GET', '/api/usage/summary?since=2026-01-01&since=2026-02-01', { token: tokens.alice }, 400],
  ]) {
    const res = await new Promise((resolve, reject) => {
      const payload = opts.raw !== undefined ? Buffer.from(opts.raw) : opts.body ? Buffer.from(JSON.stringify(opts.body)) : null;
      const headers = payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {};
      if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
      const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (resp) => {
        let text = '';
        resp.on('data', (c) => { text += c; });
        resp.on('end', () => resolve({ status: resp.statusCode, type: resp.headers['content-type'], text }));
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
    assert.equal(res.status, status, `${method} ${pathname}`);
    assert.match(res.type, /application\/json/);
    assert.doesNotMatch(res.text, /node_modules|packages\/server|\bat \w/, '响应里没有堆栈');
  }
});

test('gzip 请求体带尾巴、隔一会儿再来一块：relay 不解压、不退出（GHSA-27r3-jxmh-p828）', async () => {
  const zlib = require('node:zlib');
  const socket = require('node:net').connect(port, '127.0.0.1');
  socket.on('error', () => {});
  let text = '';
  socket.on('data', (d) => { text += d; });
  await once(socket, 'connect');
  const chunk = (buf) => Buffer.concat([Buffer.from(`${buf.length.toString(16)}\r\n`), buf, Buffer.from('\r\n')]);
  socket.write('POST /api/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n\r\n');
  // 多出的 0 字节让 Gunzip 等下一段；下一段到的时候 body-parser 已经摘掉了自己的监听
  socket.write(chunk(Buffer.concat([zlib.gzipSync('{"username":"x","password":"y"}'), Buffer.from([0])])));
  await sleep(150);
  socket.write(chunk(Buffer.from('garbage')));
  await sleep(150);
  socket.destroy();
  assert.match(text, /^HTTP\/1\.1 415 /);
  assert.equal((await request('POST', '/api/login', { body: { username: 'alice', password: 'wrong' } })).status, 401, '进程还在服务');
});

test('开发机回的 pty_error 不带 browserId 时只发给看得见该会话的人', async () => {
  owners.setOwner('perr1', 'new-alice-err', 'alice');
  const machine = await openMachine('legacy-token', 'perr1', [{ sessionId: 'new-alice-err' }]);
  const alice = await openBrowser('alice');
  const bob = await openBrowser('bob');
  const admin = await openBrowser('admin');
  send(machine, { type: 'pty_error', action: 'pty_input', sessionId: 'new-alice-err', error: 'zmx: /home/alice/secret-proj' });
  send(machine, { type: 'pty_error', action: 'list_dir', error: 'EACCES /home/alice' });
  await waitFor(admin.msgs, (m) => m.type === 'pty_error' && m.action === 'list_dir', 'admin 收到无会话的报错');
  await waitFor(alice.msgs, (m) => m.type === 'pty_error' && m.sessionId === 'new-alice-err', '主人收到');
  assert.ok(admin.msgs.some((m) => m.type === 'pty_error' && m.sessionId === 'new-alice-err'));
  assert.equal(bob.msgs.some((m) => m.type === 'pty_error'), false, '别人什么都收不到');
  assert.equal(alice.msgs.some((m) => m.action === 'list_dir'), false, '发起者未知的报错不给普通用户');
  alice.close(); bob.close(); admin.close(); machine.close();
});

test('create_folder：由 relay 自己处理 —— 不转给开发机、不碰旧文件夹台账；只有本人收到新树', async () => {
  const folders = require('../session-folders.mts');
  const alice = await openBrowser('alice');
  const bob = await openBrowser('bob');
  const machine = await openMachine('legacy-token', 'fold1', []);
  const before = owners.folderLedgerSize();
  send(alice, { type: 'create_folder', parentId: null, name: 'mine' });
  const pushed = await waitFor(alice.msgs, (m) => m.type === 'project_folders' && m.folders.some((f) => f.name === 'mine'), '新树推给本人');
  assert.deepEqual(pushed.folders.map((f) => f.name), ['mine']);
  await sleep(100);
  assert.equal(owners.folderLedgerSize(), before, '旧文件夹的归属台账不再增长');
  assert.equal(machine.msgs.some((m) => m.type === 'create_folder'), false, '不转给开发机');
  assert.equal(bob.msgs.some((m) => m.type === 'project_folders' && m.folders.length > 0), false, '别人收不到');
  folders.deleteFolder('alice', pushed.folders[0].id);
  alice.close(); bob.close(); machine.close();
});

test('旧页面（项目文件夹上线前的前端，请求里带 machineId）建文件夹：不替它建，回一条它能显示的「请刷新」', async () => {
  // 旧页面只认按机器下发的旧树（folders），新 relay 不再发它 —— 替它建了它也看不见，用户每点一次就多一个看不见的文件夹
  const folders = require('../session-folders.mts');
  const alice = await openBrowser('alice');
  const machine = await openMachine('legacy-token', 'fold2', []);
  const treesBefore = alice.msgs.filter((m) => m.type === 'project_folders').length;
  for (const msg of [
    { type: 'create_folder', machineId: 'fold2', parentId: null, name: '旧页面建的' },
    { type: 'rename_folder', machineId: 'fold2', folderId: 'old-1', newName: '旧页面改的' },
  ]) send(alice, msg);
  await waitFor(alice.msgs, (m) => m.type === 'folder_error' && m.action === 'rename_folder', '第二条也被拒');
  const errors = alice.msgs.filter((m) => m.type === 'folder_error');
  assert.deepEqual(errors.map((m) => m.action), ['create_folder', 'rename_folder']);
  // 旧页面把它显示成「文件夹操作失败：<error>」
  assert.match(errors[0].error, /刷新页面/);
  await sleep(50);
  assert.equal(folders.listFolders('alice').length, 0, '没有替旧页面建文件夹');
  assert.equal(alice.msgs.filter((m) => m.type === 'project_folders').length, treesBefore, '树没变，不重推');
  assert.equal(machine.msgs.some((m) => m.type === 'create_folder' || m.type === 'rename_folder'), false, '不转给开发机');
  alice.close(); machine.close();
});

test('等不到回执的 list_dir 登记超时清掉，不随长开的标签页无限累积', async () => {
  const machine = await openMachine('legacy-token', 'ttl1', []);
  const alice = await openBrowser('alice');
  relay._replyTtlMs = 40;
  try {
    for (const p of ['/a', '/b', '/c']) send(alice, { type: 'list_dir', machineId: 'ttl1', path: p });
    await waitFor(machine.msgs, (m) => m.type === 'list_dir' && m.path === '/c', '请求下发');
    assert.equal([...relay._pendingReplies.keys()].filter((k) => k.startsWith('ttl1\0')).length, 3);
    await sleep(80);
    send(alice, { type: 'list_dir', machineId: 'ttl1', path: '/d' });
    const read = await waitFor(machine.msgs, (m) => m.type === 'list_dir' && m.path === '/d', '新请求下发');
    assert.deepEqual([...relay._pendingReplies.keys()].filter((k) => k.startsWith('ttl1\0')),
      [`ttl1\0dir_entries\0${read.requestId}`], '过期登记已清，新登记仍在');
    send(machine, { type: 'dir_entries', requestId: read.requestId, path: '/d', entries: [] });
    await waitFor(alice.msgs, (m) => m.type === 'dir_entries' && m.path === '/d', '新回执照常送达');
  } finally {
    relay._replyTtlMs = 5 * 60_000;
  }
  alice.close(); machine.close();
});

test('开发机重连后（daemon 重启）：还开着终端的浏览器被重新接回去；会话没了的不接，也绝不带 command 新建', async () => {
  const sessions = [{ sessionId: 'keep-1' }, { sessionId: 'gone-1' }];
  let machine = await openMachine('legacy-token', 'reattach1', sessions);
  const admin = await openBrowser('admin');
  send(admin, { type: 'open_terminal', machineId: 'reattach1', sessionId: 'keep-1', cols: 120, rows: 40 });
  send(admin, { type: 'open_terminal', machineId: 'reattach1', sessionId: 'gone-1', cols: 120, rows: 40 });
  const first = await waitFor(machine.msgs, (m) => m.type === 'pty_open' && m.sessionId === 'keep-1', '第一次打开');
  await waitFor(machine.msgs, (m) => m.type === 'pty_open' && m.sessionId === 'gone-1', '第一次打开另一个');

  machine.close();
  await closedWithin(machine, '旧连接关闭');
  // daemon 起来了，但还没报会话列表：这时不知道哪些会话还在，不能补发
  machine = await openMachine('legacy-token', 'reattach1', null);
  await sleep(100);
  assert.equal(machine.msgs.some((m) => m.type === 'pty_open'), false, '列表没到之前不补发');

  send(machine, { type: 'active_sessions', sessions: [{ sessionId: 'keep-1' }] });
  const again = await waitFor(machine.msgs, (m) => m.type === 'pty_open' && m.sessionId === 'keep-1', '重连后补发 pty_open');
  assert.equal(again.browserId, first.browserId, '补屏快照要回给原来那个浏览器');
  assert.deepEqual({ cols: again.cols, rows: again.rows }, { cols: 120, rows: 40 });
  assert.equal(again.command, undefined, '不带 command：只附着，不新建');
  await sleep(100);
  assert.equal(machine.msgs.some((m) => m.type === 'pty_open' && m.sessionId === 'gone-1'), false, '已经不在的会话不接');

  // 之后的列表更新不再补发（只在重连后的第一份列表补一次）
  const count = machine.msgs.filter((m) => m.type === 'pty_open').length;
  send(machine, { type: 'active_sessions', sessions: [{ sessionId: 'keep-1' }] });
  await sleep(100);
  assert.equal(machine.msgs.filter((m) => m.type === 'pty_open').length, count);

  // 浏览器已经关掉的终端不接
  send(admin, { type: 'close_terminal', machineId: 'reattach1', sessionId: 'keep-1' });
  await sleep(50);
  machine.close();
  await closedWithin(machine, '第二次关闭');
  machine = await openMachine('legacy-token', 'reattach1', [{ sessionId: 'keep-1' }]);
  await sleep(100);
  assert.equal(machine.msgs.some((m) => m.type === 'pty_open'), false, '没人在看就不接');
  admin.close(); machine.close();
});
