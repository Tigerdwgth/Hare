// packages/server/tests/agent-messaging.test.js
// relay 侧会话间消息的协议与权限（docs/session-messaging.md 7.2 节里不需要 zmx 的那些）：
// 真 HTTP + 真 WebSocket 握手 + 真 sql.js 临时库。开发机一端由测试扮演 —— 它就是一条带 x-machine-token 的
// WS 连接，收发的都是线上同一套 agent_* / msg_* 协议（与 relay-security.test.js 同一做法）。
// 真 daemon + 真 zmx + 真 CLI 的整条链路在根目录 tests/messaging-e2e.test.js。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-agent-msg-'));
process.env.DB_PATH = path.join(TMP, 'users.db');
process.env.JWT_SECRET = 'agent-messaging-test-secret';

const WebSocket = require('ws');

let server, port, relay, owners, machineTokens;
const tokens = {};       // machineId → machine token
const jwts = {};         // username → JWT
const sockets = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(list, pred, what, ms = 2000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = list.find(pred);
    if (hit) return hit;
    await sleep(5);
  }
  throw new Error(`超时：${what}`);
}

function track(ws) {
  ws.msgs = [];
  ws.on('message', (d) => ws.msgs.push(JSON.parse(d)));
  ws.on('error', () => {});
  sockets.push(ws);
  return ws;
}

/** 扮演一台开发机：握手 → register（带不带 messaging 能力）→ active_sessions。 */
async function machine(machineId, sessions, { capable = true, capabilities = capable ? ['messaging/1'] : undefined } = {}) {
  const ws = track(new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { 'x-machine-token': tokens[machineId], 'x-machine-id': machineId },
  }));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('close', reject); });
  ws.send(JSON.stringify({ type: 'register', machineId, capabilities }));
  ws.send(JSON.stringify({ type: 'active_sessions', sessions }));
  await waitFor([relay.machines.get(machineId)].filter(Boolean), (m) => m.sessionsKnown && m.ws.readyState === 1 && m.sessions.length === sessions.length, `${machineId} 上线`);
  ws.machineId = machineId;
  let seq = 0;
  /** 以某个会话的身份发一条 agent_* 请求，等它的 agent_result。 */
  ws.call = async (fromSessionId, type, body = {}, { ms = 2000 } = {}) => {
    const requestId = `${machineId}-${fromSessionId}-${++seq}`;
    ws.send(JSON.stringify({ type, requestId, fromSessionId, ...body }));
    return waitFor(ws.msgs, (m) => m.type === 'agent_result' && m.requestId === requestId, `${type} 回执`, ms);
  };
  ws.receipt = (type, messageId, extra = {}) => ws.send(JSON.stringify({ type, messageId, ...extra }));
  return ws;
}

async function browser(username) {
  const ws = track(new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(jwts[username])}`));
  await waitFor(ws.msgs, (m) => m.type === 'whoami', `${username} 握手`);
  return ws;
}

function closeAll() {
  for (const ws of sockets.splice(0)) ws.terminate();
}

const S = (sessionId, extra = {}) => ({ sessionId, cwd: `/w/${sessionId}`, mtime: 1, tool: 'claude', phase: 'idle', agent: 'claude', ...extra });
const to = (machineId, sessionId) => ({ machineId, sessionId });

function request(method, pathname, { token, body } = {}) {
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
  for (const id of ['mA', 'mB', 'mOld', 'mS', 'mC']) {
    tokens[id] = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: id }).code).machineToken;
  }
  server = http.createServer(app);
  relay = new RelayServer();
  global.relayServer = relay;
  relay.attachToHttpServer(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  for (const [u, p] of [['admin', 'admin-pass'], ['alice', 'alice-pass'], ['bob', 'bob-pass']]) {
    jwts[u] = (await request('POST', '/api/login', { body: { username: u, password: p } })).body.token;
  }
  // 归属：mA 上 a1/a2/a3/a4 是 alice 的，b1 是 bob 的，free 无主；mB 上 a9 是 alice 的；admin 在 mB 有 ad
  for (const id of ['a1', 'a2', 'a3', 'a4', 'sh']) owners.setOwner('mA', id, 'alice');
  owners.setOwner('mA', 'b1', 'bob');
  owners.setOwner('mB', 'a9', 'alice');
  owners.setOwner('mB', 'ad', 'admin');
  owners.setOwner('mOld', 'o1', 'alice');
  owners.setOwner('mS', 'sa', 'alice');
  owners.setOwner('mS', 'sb', 'bob');
  owners.setOwner('mC', 'c1', 'alice');
});

after(async () => {
  closeAll();
  relay._agents.stop();
  await new Promise((r) => server.close(r));
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('dashboard message is seen by its author while queued', async () => {
  owners.setOwner('workbox', 'queued', 'alice');
  const alice = await browser('alice');
  try {
    const res = await request('POST', '/api/messages/send', { token: jwts.alice, body: { to: ['workbox/queued'], text: 'hello' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.messages[0].status, 'queued');
    const id = res.body.messages[0].id;
    const pushed = await waitFor(alice.msgs, m => m.type === 'session_message' && m.message.id === id, 'dashboard message');
    assert.equal(pushed.message.seen, true);
  } finally { closeAll(); }
});

test('源码约束：浏览器出口仍只有 _sendTo；daemon 会发的每个 agent_* 都在 AGENT_POLICY 里登记', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'relay.js'), 'utf8');
  const sendCalls = src.split('\n').filter((l) => l.includes('browser.ws.send('));
  assert.equal(sendCalls.length, 2, 'browser.ws.send 只出现在 _sendTo 的两处（无投影 / 有投影）');
  const sendToBody = src.slice(src.indexOf('  _sendTo(browser'), src.indexOf('  /** @param only'));
  for (const l of sendCalls) assert.ok(sendToBody.includes(l.trim()), `出现在 _sendTo 之外: ${l}`);
  const agentSrc = fs.readFileSync(path.join(__dirname, '..', 'agent-messaging.js'), 'utf8');
  assert.ok(!agentSrc.includes('.ws.send('), 'agent-messaging 不直接写 socket');

  const { AGENT_POLICY } = require('../agent-messaging.js');
  const { BUILDERS } = require('../../../lib/messaging/daemon-endpoint.js');
  const sent = new Set(await Promise.all(Object.entries(BUILDERS).map(async ([method, b]) => {
    if (method === 'show') return (await b({ target: 'https://relay.example.com/report', cwd: TMP })).type;
    if (method === 'docs') return (await b({ action: 'list' })).type;
    if (method === 'annotation') return b({ action:'list', machine:'workbox', path:'/notes.md' }).type;
    // action：migrate 必须带动作（plan 用得上 session），其余 builder 忽略它
    try { return b({ to: ['m/s'], text: 'x', id: 'm_x', target: 'm/s', session: 'm/s', action: 'plan', question: 'x' }).type; } catch { return null; }
  })));
  sent.add('agent_cancel');
  for (const type of sent) assert.ok(Object.hasOwn(AGENT_POLICY, type), `${type} 没在 AGENT_POLICY 登记`);
});

test('身份：机器连上就收到 relay_hello；调用方会话必须在上报的列表里；无主会话无 defaultOwner 拒绝', async () => {
  const mA = await machine('mA', [S('a1'), S('a2'), S('b1'), S('free')]);
  try {
    assert.ok(mA.msgs.some((m) => m.type === 'relay_hello' && m.capabilities.includes('messaging/1')));
    const who = await mA.call('a1', 'agent_whoami');
    const { SHARED_ACCOUNT_HINT } = require('../agent-identity.js');
    assert.deepEqual(who.result, {
      ref: 'mA/a1', machineId: 'mA', sessionId: 'a1', principal: 'alice', ownerSource: 'ledger',
      sharedAccount: true, sharedAccountHint: SHARED_ACCOUNT_HINT,
    });
    assert.equal((await mA.call('ghost', 'agent_whoami')).error.code, 'not_in_session');
    const free = await mA.call('free', 'agent_whoami');
    assert.equal(free.error.code, 'no_owner');
    assert.match(free.error.hint, /default-owner/);
    // 请求体里自报的机器名不作数：machineId 永远是连接上的那台
    const spoof = await mA.call('a1', 'agent_whoami', { machineId: 'mB' });
    assert.equal(spoof.result.machineId, 'mA');
  } finally { closeAll(); }
});

test('判权：管理员的 agent 也按 ownOnly —— 够得着自己的和无主的，够不着别人的；共享给主人的可以', async () => {
  const mA = await machine('mA', [S('a1'), S('b1'), S('free')]);
  // 只放管理员自己的会话：否则 mB 上有两个人的会话，会被判成共用账号、只能触达本机
  const mB = await machine('mB', [S('ad')]);
  const mC = await machine('mC', [S('c1')]);
  try {
    const ls = await mB.call('ad', 'agent_list_sessions', { filter: {} });
    const refs = ls.result.sessions.map((s) => s.ref).sort();
    assert.deepEqual(refs, ['mA/free', 'mB/ad'], '管理员主人：自己的 + 无主的，看不到 alice / bob 的');
    const denied = await mB.call('ad', 'agent_send', { to: [to('mA', 'b1')], text: 'x' });
    assert.deepEqual(denied.result.messages, [{ id: null, to: 'mA/b1', status: 'denied' }]);

    owners.addShare('mA', 'b1', 'alice');
    try {
      const lsAlice = await mC.call('c1', 'agent_list_sessions', { filter: {} });
      assert.ok(lsAlice.result.sessions.some((s) => s.ref === 'mA/b1'), '共享给 alice 的 bob 会话可达');
    } finally { owners.removeShare('mA', 'b1', 'alice'); }
  } finally { closeAll(); }
});

test('共用 Unix 账号的机器：会话主人不止一个人时，从它发起的请求只能触达本机', async () => {
  const mS = await machine('mS', [S('sa'), S('sb')]);
  const mB = await machine('mB', [S('a9')]);
  try {
    const who = await mS.call('sa', 'agent_whoami');
    assert.equal(who.result.sharedAccount, true);
    const cross = await mS.call('sa', 'agent_send', { to: [to('mB', 'a9')], text: '跨机' });
    assert.equal(cross.result.messages[0].status, 'denied');
    const ls = await mS.call('sa', 'agent_list_sessions', { filter: {} });
    assert.deepEqual(ls.result.sessions.map((s) => s.ref), ['mS/sa']);
    // 反方向（从独占账号的机器）照常可达
    const fromB = await mB.call('a9', 'agent_send', { to: [to('mS', 'sa')], text: '可达' });
    assert.equal(fromB.result.messages[0].status, 'queued');
  } finally { closeAll(); }
});

test('投递：queued → msg_deliver 下发 → delivering → delivered；回执只认目标机器', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  const mB = await machine('mB', [S('a9')]);
  try {
    const r = await mB.call('a9', 'agent_send', { to: [to('mA', 'a1')], text: '你好' });
    const id = r.result.messages[0].id;
    const deliver = await waitFor(mA.msgs, (m) => m.type === 'msg_deliver' && m.messageId === id, 'msg_deliver');
    assert.deepEqual({ ...deliver }, {
      type: 'msg_deliver', messageId: id, sessionId: 'a1', text: '你好', from: { machineId: 'mB', sessionId: 'a9' },
      threadId: relay._agents.store.get(id).threadId, expectReply: true,
    });
    mB.receipt('msg_delivered', id, { sessionId: 'a1', via: 'zmx' });      // 不是目标机，不作数
    await sleep(50);
    assert.equal(relay._agents.store.get(id).status, 'queued');
    mA.receipt('msg_delivering', id, { sessionId: 'a1' });
    await waitFor([1], () => relay._agents.store.get(id).status === 'delivering', 'delivering');
    mA.receipt('msg_delivered', id, { sessionId: 'a1', via: 'zmx' });
    await waitFor([1], () => relay._agents.store.get(id).status === 'delivered', 'delivered');
    assert.ok(relay._agents.store.get(id).readAt, '粘贴进窗格 = 收件方已读');
  } finally { closeAll(); }
});

test('至多一次：重连后只重发 queued，delivering 的不重发；delivering 超时没回执记 unknown', async () => {
  const { AgentMessaging } = require('../agent-messaging.js');
  const saved = relay._agents;
  relay._agents = new AgentMessaging(relay, { deliveringTimeoutMs: 150 });
  try {
    let mA = await machine('mA', [S('a1'), S('a2')]);
    const q = (await mA.call('a2', 'agent_send', { to: [to('mA', 'a1')], text: '排队的' })).result.messages[0].id;
    const d = (await mA.call('a2', 'agent_send', { to: [to('mA', 'a1')], text: '投递中的' })).result.messages[0].id;
    mA.receipt('msg_delivering', d, { sessionId: 'a1' });
    await waitFor([1], () => relay._agents.store.get(d).status === 'delivering', 'delivering');
    mA.terminate();
    await waitFor([1], () => !relay.machines.has('mA'), '断线');
    mA = await machine('mA', [S('a1'), S('a2')]);
    await waitFor(mA.msgs, (m) => m.type === 'msg_deliver' && m.messageId === q, '重连后重发 queued');
    await sleep(30);
    assert.ok(!mA.msgs.some((m) => m.type === 'msg_deliver' && m.messageId === d), 'delivering 的不重发');
    await waitFor([1], () => relay._agents.store.get(d)?.status === 'unknown', 'delivering 超时 → unknown', 1000);
    assert.equal(relay._agents.store.get(d).reason, 'no_receipt');
  } finally {
    closeAll();
    relay._agents.stop();
    relay._agents = saved;
  }
});

test('旧 daemon（register 不带 messaging 能力）作为目标：send 立即 undeliverable(unsupported_daemon)，read 回 unsupported', async () => {
  const mOld = await machine('mOld', [S('o1')], { capable: false });
  const mA = await machine('mA', [S('a1')]);
  try {
    const r = await mA.call('a1', 'agent_send', { to: [to('mOld', 'o1')], text: 'x' });
    assert.equal(r.result.messages[0].status, 'undeliverable');
    assert.equal(r.result.messages[0].reason, 'unsupported_daemon');
    assert.ok(!mOld.msgs.some((m) => m.type === 'msg_deliver'));
    assert.equal(relay._agents.store.get(r.result.messages[0].id), null, '当场就把结果给了发送方：终态即删');
    const read = await mA.call('a1', 'agent_read_output', { target: to('mOld', 'o1'), lines: 10, pane: 'agent' });
    assert.equal(read.error.code, 'unsupported');
    const ls = await mA.call('a1', 'agent_list_sessions', { filter: {} });
    assert.deepEqual(ls.result.machines.find((m) => m.machineId === 'mOld'), { machineId: 'mOld', online: true, messaging: false });
  } finally { closeAll(); }
});

test('shell 会话：relay 直接回 undeliverable(not_agent)，不下发给目标机', async () => {
  const mA = await machine('mA', [S('a1'), S('sh', { agent: 'shell', tool: 'zsh', phase: 'unknown' })]);
  try {
    const r = await mA.call('a1', 'agent_send', { to: [to('mA', 'sh')], text: 'rm -rf /' });
    assert.equal(r.result.messages[0].status, 'undeliverable');
    assert.equal(r.result.messages[0].reason, 'not_agent');
    await sleep(30);
    assert.ok(!mA.msgs.some((m) => m.type === 'msg_deliver'));
  } finally { closeAll(); }
});

test('限流：每个发送会话每分钟 20 条，第 21 条被拒', async () => {
  const mA = await machine('mA', [S('a1'), S('a2'), S('a3')]);
  try {
    for (let i = 0; i < 20; i++) {
      const r = await mA.call('a3', 'agent_send', { to: [to('mA', 'a1')], text: `#${i}`, expectReply: false });
      assert.ok(r.result, `第 ${i + 1} 条应成功`);
    }
    const over = await mA.call('a3', 'agent_send', { to: [to('mA', 'a2')], text: '#21' });
    assert.equal(over.error.code, 'rate_limited');
  } finally { closeAll(); }
});

test('排队上限：同一目标排队 20 条后，第 21 条 rejected(target_queue_full)', async () => {
  const mA = await machine('mA', [S('a1'), S('a2'), S('a3'), S('a4')]);
  try {
    // a1 在上一个用例里已经排了 20 条（a3 发的）
    const queued = relay._agents.store.to('mA', 'a1').filter((m) => m.status === 'queued').length;
    assert.equal(queued, 20);
    const r = await mA.call('a4', 'agent_send', { to: [to('mA', 'a1')], text: '第 21 条' });
    assert.deepEqual(r.result.messages, [{ id: null, to: 'mA/a1', status: 'rejected', reason: 'target_queue_full' }]);
    // 收件方从 inbox 读走：排队的变成 delivered(via inbox)，并通知目标机撤回粘贴
    const inbox = await mA.call('a1', 'agent_inbox', { unread: true, limit: 200 });
    assert.equal(inbox.result.messages.length, 20);
    await waitFor(mA.msgs, (m) => m.type === 'msg_cancel' && m.messageId === inbox.result.messages[0].id, 'msg_cancel');
    assert.equal(relay._agents.store.to('mA', 'a1').filter((m) => m.status === 'queued').length, 0);
  } finally { closeAll(); }
});

test('hop 上限：一轮里处理着投递消息时再发出的消息 hop + 1，第 7 跳被拒', async () => {
  const mC = await machine('mC', [S('c1'), S('c2')]);
  owners.setOwner('mC', 'c2', 'alice');
  try {
    let turn = [];
    let from = 'c1';
    for (let hop = 0; hop <= 6; hop++) {
      const r = await mC.call(from, 'agent_send', { to: [to('mC', from === 'c1' ? 'c2' : 'c1')], text: `hop ${hop}`, turnMessageIds: turn });
      assert.ok(r.result, `hop ${hop} 应成功: ${JSON.stringify(r.error)}`);
      const id = r.result.messages[0].id;
      assert.equal(relay._agents.store.get(id).hop, hop);
      turn = [id];
      from = from === 'c1' ? 'c2' : 'c1';
    }
    const over = await mC.call(from, 'agent_send', { to: [to('mC', 'c1')], text: 'hop 7', turnMessageIds: turn });
    assert.equal(over.error.code, 'hop_limit');
    // 别人的消息 id 混进 turnMessageIds 不算（只认发给调用方自己的）
    assert.equal(from, 'c2');
    const forged = await mC.call('c1', 'agent_send', { to: [to('mC', 'c2')], text: '伪造', turnMessageIds: turn });
    assert.equal(relay._agents.store.get(forged.result.messages[0].id).hop, 0);
  } finally { closeAll(); }
});

test('wait：超时回 timeout；agent_cancel 与发起机断线都清掉挂起表', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  try {
    const id = (await mA.call('a2', 'agent_send', { to: [to('mA', 'a1')], text: 'wait me' })).result.messages[0].id;
    const t = await mA.call('a2', 'agent_wait', { messages: [id], until: 'reply', timeoutMs: 100 });
    assert.deepEqual(t.result, { status: 'timeout', messages: [{ id, status: 'queued' }] });
    assert.equal(relay._agents._waits.size, 0);

    mA.send(JSON.stringify({ type: 'agent_wait', requestId: 'w-cancel', fromSessionId: 'a2', messages: [id], until: 'reply', timeoutMs: 60_000 }));
    await waitFor([1], () => relay._agents._waits.has('w-cancel'), '挂起');
    mA.send(JSON.stringify({ type: 'agent_cancel', requestId: 'w-cancel' }));
    await waitFor([1], () => !relay._agents._waits.has('w-cancel'), '取消后清掉');

    mA.send(JSON.stringify({ type: 'agent_wait', requestId: 'w-drop', fromSessionId: 'a2', messages: [id], until: 'reply', timeoutMs: 60_000 }));
    await waitFor([1], () => relay._agents._waits.has('w-drop'), '挂起');
    mA.terminate();
    await waitFor([1], () => !relay._agents._waits.has('w-drop'), '发起机断线后清掉');
  } finally { closeAll(); }
});

test('回复：只能回复发给自己的；显式回复优先，随后的自动回复丢弃；wait 拿到回复后两条都删', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  const mB = await machine('mB', [S('a9')]);
  try {
    const id = (await mB.call('a9', 'agent_send', { to: [to('mA', 'a1')], text: '问' })).result.messages[0].id;
    mA.receipt('msg_delivered', id, { sessionId: 'a1', via: 'zmx' });
    await waitFor([1], () => relay._agents.store.get(id).status === 'delivered', 'delivered');
    const notMine = await mA.call('a2', 'agent_send', { replyTo: id, text: '冒名回复' });
    assert.equal(notMine.error.code, 'denied');
    const ok = await mA.call('a1', 'agent_send', { replyTo: id, text: '答' });
    assert.equal(ok.result.messages[0].replyTo, id);
    mA.receipt('msg_auto_reply', id, { sessionId: 'a1', text: '自动的' });
    await sleep(30);
    const waited = await mB.call('a9', 'agent_wait', { messages: [id], until: 'reply', timeoutMs: 1000 });
    assert.equal(waited.result.status, 'replied');
    assert.equal(waited.result.reply.text, '答');
    assert.equal(waited.result.reply.auto, false);
    assert.equal(relay._agents.store.get(id), null);
    assert.equal(relay._agents.store.get(ok.result.messages[0].id), null);
    // 消息没了再 wait：unknown（relay 重启后丢失的消息也是这个结果）
    const again = await mB.call('a9', 'agent_wait', { messages: [id], until: 'reply', timeoutMs: 100 });
    assert.deepEqual(again.result, { status: 'failed', message: { id, status: 'unknown' } });
  } finally { closeAll(); }
});

test('读输出：pty_capture 转给目标机，结果只认目标机；目标机断线回 target_offline', async () => {
  const mA = await machine('mA', [S('a1')]);
  const mB = await machine('mB', [S('a9')]);
  try {
    mB.send(JSON.stringify({ type: 'agent_read_output', requestId: 'r1', fromSessionId: 'a9', target: to('mA', 'a1'), lines: 999, pane: 'bogus' }));
    const cap = await waitFor(mA.msgs, (m) => m.type === 'pty_capture', 'pty_capture');
    assert.equal(cap.sessionId, 'a1');
    assert.equal(cap.lines, 400, '行数上限 400');
    assert.equal(cap.pane, 'agent');
    mB.send(JSON.stringify({ type: 'pty_capture_result', requestId: cap.requestId, text: '伪造' }));   // 不是被问的机器
    mA.send(JSON.stringify({ type: 'pty_capture_result', requestId: cap.requestId, text: 'ok\n[REDACTED:jwt]', pane: '%3', redactions: 1, phase: 'idle' }));
    const res = await waitFor(mB.msgs, (m) => m.type === 'agent_result' && m.requestId === 'r1', '读输出回执');
    assert.equal(res.result.text, 'ok\n[REDACTED:jwt]');
    assert.equal(res.result.lines, 2);
    assert.equal(res.result.pane, '%3');

    mB.send(JSON.stringify({ type: 'agent_read_output', requestId: 'r2', fromSessionId: 'a9', target: to('mA', 'a1'), lines: 5, pane: 'agent' }));
    await waitFor(mA.msgs, (m) => m.type === 'pty_capture' && m.requestId !== cap.requestId, '第二次 pty_capture');
    mA.terminate();
    const off = await waitFor(mB.msgs, (m) => m.type === 'agent_result' && m.requestId === 'r2', 'target_offline');
    assert.equal(off.error.code, 'target_offline');
  } finally { closeAll(); }
});

test('未登记的 agent_* 一律丢弃（不回任何东西）；坏参数回 bad_request', async () => {
  const mA = await machine('mA', [S('a1')]);
  try {
    mA.send(JSON.stringify({ type: 'agent_unregistered', requestId: 'x1', fromSessionId: 'a1' }));
    await sleep(50);
    assert.ok(!mA.msgs.some((m) => m.requestId === 'x1'));
    assert.equal((await mA.call('a1', 'agent_send', { to: [{ machineId: 1 }], text: 'x' })).error.code, 'bad_request');
    assert.equal((await mA.call('a1', 'agent_send', { to: [to('mA', 'a1')], text: 'x'.repeat(8001) })).error.code, 'bad_request');
    assert.equal((await mA.call('a1', 'agent_wait', { until: 'reply', timeoutMs: 10 })).error.code, 'bad_request');
  } finally { closeAll(); }
});

test('会话改名：消息跟到新 sessionId；浏览器推送按可见性过滤、带当前用户的 seen', async () => {
  const mA = await machine('mA', [S('a1'), S('a2'), S('b1')]);
  const alice = await browser('alice');
  const bob = await browser('bob');
  try {
    const id = (await mA.call('a2', 'agent_send', { to: [to('mA', 'a1')], text: '改名前发的' })).result.messages[0].id;
    const push = await waitFor(alice.msgs, (m) => m.type === 'session_message' && m.message.id === id, 'alice 收到推送');
    assert.equal(push.message.seen, false);
    assert.equal('_seenBy' in push.message, false);
    await sleep(30);
    assert.ok(!bob.msgs.some((m) => m.type === 'session_message'), 'bob 看不到 alice 会话之间的消息');

    mA.send(JSON.stringify({ type: 'msg_deferred', messageId: id, sessionId: 'a1', reason: 'busy' }));
    mA.send(JSON.stringify({ type: 'session_renamed', oldSessionId: 'a1', newSessionId: 'a1-new' }));
    await waitFor([1], () => relay._agents.store.get(id).to.sessionId === 'a1-new', '迁移');
    await waitFor(mA.msgs, m => m.type === 'msg_deliver' && m.messageId === id && m.sessionId === 'a1-new', '改名后重投');
    assert.deepEqual(mA.msgs.filter(m => m.messageId === id).map(m => [m.type, m.sessionId]), [
      ['msg_deliver', 'a1'], ['msg_cancel', undefined], ['msg_deliver', 'a1-new'],
    ]);
    mA.send(JSON.stringify({ type: 'msg_undeliverable', messageId: id, sessionId: 'a1', reason: 'session_gone' }));
    mA.send(JSON.stringify({ type: 'msg_delivered', messageId: id, sessionId: 'a1-new', via: 'zmx' }));
    await waitFor([1], () => relay._agents.store.get(id).status === 'delivered', '新名上的送达回执生效');
    owners.renameSession('mA', 'a1-new', 'a1');   // 还原归属，免得影响后面的用例
    relay._agents.onSessionRenamed('mA', 'a1-new', 'a1');

    alice.send(JSON.stringify({ type: 'list_session_messages', machineId: 'mA', sessionId: 'a1' }));
    const opened = await waitFor(alice.msgs, m => m.type === 'session_messages' && m.sessionId === 'a1' && m.messages.some(x => x.id === id), '展开会话消息');
    const messageIds = opened.messages.filter(m => m.to.machineId === 'mA' && m.to.sessionId === 'a1' && !m.seen).map(m => m.id);
    alice.send(JSON.stringify({ type: 'mark_messages_seen', machineId: 'mA', sessionId: 'a1', messageIds }));
    const list = await waitFor(alice.msgs, (m) => m.type === 'session_messages' && m.messages.some((x) => x.id === id && x.seen), '已读后列表');
    assert.ok(!list.unread.some((u) => u.sessionId === 'a1'));
  } finally { closeAll(); }
});

test('defaultOwner：只有管理员能设置；设置后无主会话按它认定身份并按它判权，清除后恢复 no_owner', async () => {
  const mA = await machine('mA', [S('a1'), S('free'), S('free2')]);
  try {
    assert.equal((await request('PUT', '/api/machines/mA/default-owner', { token: jwts.alice, body: { owner: 'alice' } })).status, 403);
    assert.equal((await request('PUT', '/api/machines/mA/default-owner', { token: jwts.admin, body: { owner: 'nobody' } })).status, 404);
    assert.equal((await request('PUT', '/api/machines/nope/default-owner', { token: jwts.admin, body: { owner: 'alice' } })).status, 404);
    assert.equal((await request('PUT', '/api/machines/mA/default-owner', { token: jwts.admin, body: { owner: 'alice' } })).status, 200);
    const who = await mA.call('free', 'agent_whoami');
    assert.equal(who.result.principal, 'alice');
    assert.equal(who.result.ownerSource, 'defaultOwner');
    const r = await mA.call('free', 'agent_send', { to: [to('mA', 'free2'), to('mA', 'b1')], text: 'x' });
    assert.equal(r.result.messages[0].status, 'queued', '同机另一个无主会话也按默认主人归 alice');
    assert.equal(r.result.messages[1].status, 'denied');
    const machines = (await request('GET', '/api/machines', { token: jwts.admin })).body.machines;
    assert.equal(machines.find((m) => m.machineId === 'mA').defaultOwner, 'alice');
  } finally {
    await request('PUT', '/api/machines/mA/default-owner', { token: jwts.admin, body: { owner: null } });
    closeAll();
  }
  const again = await machine('mA', [S('free')]);
  try {
    assert.equal((await again.call('free', 'agent_whoami')).error.code, 'no_owner');
  } finally { closeAll(); }
});

test('relay 主动重推的列表按上限取：标已读后不会从 500 条缩成默认的 100 条；管理员切「隐藏他人会话」立刻重推并滤掉别人的线程', async () => {
  const mA = await machine('mA', [S('a1'), S('a2'), S('b1')]);
  const alice = await browser('alice');
  const admin = await browser('admin');
  const added = [];
  try {
    // 用真收件箱直接灌 120 条（协议入口有限流 20 条/分钟，测不到 100 条以上）
    for (let i = 0; i < 120; i++) {
      added.push(relay._agents.store.add({
        from: to('mA', 'a2'), to: to('mA', 'a1'), principal: 'alice', text: `第 ${i} 条`, status: 'delivered',
      }).message.id);
    }
    alice.send(JSON.stringify({ type: 'list_session_messages', limit: 500 }));
    const first = await waitFor(alice.msgs, (m) => m.type === 'session_messages' && m.messages.length >= 120, '拉到 120 条');
    assert.equal(first.hasMore, false);

    alice.msgs.length = 0;
    alice.send(JSON.stringify({ type: 'mark_messages_seen', machineId: 'mA', sessionId: 'a1', messageIds: [added[0], null] }));
    alice.send(JSON.stringify({ type: 'mark_messages_seen', machineId: 'mA', sessionId: 'a2', messageIds: [added[0]] }));
    alice.send(JSON.stringify({ type: 'list_session_messages', machineId: 'mA', sessionId: 'a1', limit: 500 }));
    const unchanged = await waitFor(alice.msgs, m => m.type === 'session_messages' && m.sessionId === 'a1', '核对回执接收会话与字段');
    assert.equal(unchanged.messages.find(m => m.id === added[0]).seen, false);
    alice.msgs.length = 0;
    alice.send(JSON.stringify({ type: 'mark_messages_seen', machineId: 'mA', sessionId: 'a1', messageIds: [added.at(-1)] }));
    const repush = await waitFor(alice.msgs, (m) => m.type === 'session_messages', '已读后重推');
    assert.equal(repush.messages.filter((m) => added.includes(m.id)).length, 120);
    assert.deepEqual(repush.messages.filter(m => added.includes(m.id) && m.seen).map(m => m.id), [added.at(-1)]);
    assert.equal(repush.hasMore, false);

    // 管理员默认看全部：alice 会话间的消息在列表里；切成只看自己的之后重推的列表里没有了
    admin.send(JSON.stringify({ type: 'list_session_messages', limit: 500 }));
    await waitFor(admin.msgs, (m) => m.type === 'session_messages' && m.messages.some((x) => added.includes(x.id)), '管理员看得到');
    admin.msgs.length = 0;
    admin.send(JSON.stringify({ type: 'set_visibility_scope', ownOnly: true }));
    const scoped = await waitFor(admin.msgs, (m) => m.type === 'session_messages', '切范围后重推');
    assert.ok(!scoped.messages.some((x) => added.includes(x.id)), '隐藏他人会话后看不到 alice 的线程');
  } finally {
    for (const id of added) relay._agents.store.remove?.(id);
    closeAll();
  }
});

// ── 回信推送（msg-push/1，docs/session-messaging.md 3.6 节） ─────────────────────

/** 声明了 msg-push/1 的开发机（新 daemon）。 */
async function pushMachine(machineId, sessions) {
  const ws = await machine(machineId, sessions, { capable: false });
  ws.send(JSON.stringify({ type: 'register', machineId, capabilities: ['messaging/1', 'msg-push/1'] }));
  await waitFor([1], () => relay.machines.get(machineId)?.capabilities?.includes('msg-push/1'), `${machineId} 声明 msg-push/1`);
  return ws;
}

/** a9 → a1 发一条并让 mA 回执已粘贴，返回消息 id。 */
async function sendDelivered(mA, mB, text = '问') {
  const id = (await mB.call('a9', 'agent_send', { to: [to('mA', 'a1')], text })).result.messages[0].id;
  mA.receipt('msg_delivered', id, { sessionId: 'a1', via: 'zmx' });
  await waitFor([1], () => relay._agents.store.get(id).status === 'delivered', 'delivered');
  return id;
}

test('回信推送：发送方没挂 wait 时回信排队并粘回它的窗格（带 replyTo / 原文开头）；粘完回信与原消息都回收', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  const mB = await pushMachine('mB', [S('a9')]);
  try {
    const id = await sendDelivered(mA, mB, '训练用哪张卡？');
    const ok = await mA.call('a1', 'agent_send', { replyTo: id, text: '用 L20' });
    const rid = ok.result.messages[0].id;
    assert.equal(ok.result.messages[0].status, 'queued');
    const deliver = await waitFor(mB.msgs, (m) => m.type === 'msg_deliver' && m.messageId === rid, '回信下发给发送机');
    assert.equal(deliver.sessionId, 'a9');
    assert.equal(deliver.replyTo, id);
    assert.equal(deliver.auto, false);
    assert.equal(deliver.replyToText, '训练用哪张卡？');
    assert.equal(deliver.expectReply, false);
    mB.receipt('msg_delivering', rid, { sessionId: 'a9' });
    mB.receipt('msg_delivered', rid, { sessionId: 'a9', via: 'zmx' });
    await waitFor([1], () => relay._agents.store.get(rid) === null && relay._agents.store.get(id) === null, '两条都回收');
    // 回信不期待回复：随后 Stop 的自动回复丢弃，不会来回弹
    mB.receipt('msg_auto_reply', rid, { sessionId: 'a9', text: '收到' });
    await sleep(30);
    assert.ok(!mA.msgs.some((m) => m.type === 'msg_deliver' && m.replyTo === rid));
  } finally { closeAll(); }
});

test('回信推送：发送方挂着 wait 时 wait 直接拿走，不下发；排队中被 inbox 读走的撤回目标机队列', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  const mB = await pushMachine('mB', [S('a9')]);
  try {
    const id = await sendDelivered(mA, mB);
    const waiting = mB.call('a9', 'agent_wait', { messages: [id], until: 'reply', timeoutMs: 2000 });
    await sleep(30);
    const rid = (await mA.call('a1', 'agent_send', { replyTo: id, text: '答' })).result.messages[0].id;
    const got = await waiting;
    assert.equal(got.result.status, 'replied');
    assert.equal(got.result.reply.text, '答');
    await sleep(50);
    assert.ok(!mB.msgs.some((m) => m.type === 'msg_deliver' && m.messageId === rid), 'wait 拿走了就不粘');
    assert.equal(relay._agents.store.get(rid), null);

    const id2 = await sendDelivered(mA, mB, '第二个问题');
    const rid2 = (await mA.call('a1', 'agent_send', { replyTo: id2, text: '答二' })).result.messages[0].id;
    await waitFor(mB.msgs, (m) => m.type === 'msg_deliver' && m.messageId === rid2, '回信下发');
    const inbox = await mB.call('a9', 'agent_inbox', {});
    assert.deepEqual(inbox.result.messages.map((m) => m.id), [rid2]);
    await waitFor(mB.msgs, (m) => m.type === 'msg_cancel' && m.messageId === rid2, '撤回粘贴');
    assert.equal(relay._agents.store.get(rid2), null, '读走即终态，回收');
  } finally { closeAll(); }
});

test('回信推送的退路：发送机没声明 msg-push/1 → 只进收件箱；粘贴报 undeliverable → 退回收件箱（未读），wait 仍拿得到', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  const mB = await machine('mB', [S('a9')]);
  try {
    const id = await sendDelivered(mA, mB);
    const rid = (await mA.call('a1', 'agent_send', { replyTo: id, text: '老 daemon' })).result.messages[0].id;
    await sleep(50);
    assert.ok(!mB.msgs.some((m) => m.type === 'msg_deliver' && m.messageId === rid));
    assert.equal(relay._agents.store.get(rid).via, 'inbox');
  } finally { closeAll(); }
  const mA2 = await machine('mA', [S('a1'), S('a2')]);
  const mB2 = await pushMachine('mB', [S('a9')]);
  try {
    const id = await sendDelivered(mA2, mB2);
    const rid = (await mA2.call('a1', 'agent_send', { replyTo: id, text: '粘不进去' })).result.messages[0].id;
    await waitFor(mB2.msgs, (m) => m.type === 'msg_deliver' && m.messageId === rid, '回信下发');
    mB2.receipt('msg_undeliverable', rid, { sessionId: 'a9', reason: 'not_agent' });
    await waitFor([1], () => relay._agents.store.get(rid)?.status === 'delivered', '退回收件箱');
    assert.equal(relay._agents.store.get(rid).via, 'inbox');
    assert.equal(relay._agents.store.get(rid).readAt, null);
    const waited = await mB2.call('a9', 'agent_wait', { messages: [id], until: 'reply', timeoutMs: 500 });
    assert.equal(waited.result.reply.text, '粘不进去');
  } finally { closeAll(); }
});

/** 这台机器断线（relay 那边已经注销）。 */
async function offline(ws) {
  ws.terminate();
  await waitFor([1], () => !relay.machines.has(ws.machineId), `${ws.machineId} 离线`);
}

/** 连上、可选地 register，但还不报会话列表。 */
async function connecting(machineId, capabilities) {
  const ws = track(new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { 'x-machine-token': tokens[machineId], 'x-machine-id': machineId },
  }));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('close', reject); });
  ws.machineId = machineId;
  ws.receipt = (type, messageId, extra = {}) => ws.send(JSON.stringify({ type, messageId, ...extra }));
  if (capabilities) {
    ws.send(JSON.stringify({ type: 'register', machineId, capabilities }));
    await waitFor([1], () => relay.machines.get(machineId)?.capabilities.length === capabilities.length, `${machineId} register`);
  }
  return ws;
}

const PUSH_CAPS = ['messaging/1', 'msg-push/1'];

test('回信推送：发送方的机器断线期间来的回信先排队，机器回来就粘；回来的 daemon 不认推送时退回收件箱', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  let mB = await pushMachine('mB', [S('a9')]);
  try {
    const [first, second, third] = [await sendDelivered(mA, mB, '问一'), await sendDelivered(mA, mB, '问二'), await sendDelivered(mA, mB, '问三')];
    await offline(mB);
    const reply = async (id, text) => (await mA.call('a1', 'agent_send', { replyTo: id, text })).result.messages[0];
    const offlineReply = await reply(first, '断线时答的');
    assert.deepEqual([offlineReply.status, offlineReply.reason], ['queued', 'target_offline']);

    // 连上了还没 register、register 了还没报列表：都不能当成「会话没了」
    mB = await connecting('mB');
    const early = await reply(second, '还没 register 时答的');
    assert.deepEqual([early.status, early.reason], ['queued', 'target_offline']);
    mB.send(JSON.stringify({ type: 'register', machineId: 'mB', capabilities: PUSH_CAPS }));
    for (const r of [offlineReply, early]) await waitFor(mB.msgs, (m) => m.type === 'msg_deliver' && m.messageId === r.id, '机器回来后下发');
    assert.equal(relay._agents.store.get(offlineReply.id).reason, null);
    const late = await reply(third, '还没报列表时答的');
    await waitFor(mB.msgs, (m) => m.type === 'msg_deliver' && m.messageId === late.id, '当场下发');
    mB.send(JSON.stringify({ type: 'active_sessions', sessions: [S('a9')] }));
    await waitFor([1], () => relay.machines.get('mB').sessionsKnown, '列表到了');
    await sleep(30);
    for (const r of [offlineReply, early, late]) {
      assert.equal(mB.msgs.filter((m) => m.type === 'msg_deliver' && m.messageId === r.id).length, 1, '只下发一次');
    }
    for (const r of [offlineReply, early, late]) mB.receipt('msg_delivered', r.id, { sessionId: 'a9', via: 'zmx' });
    await waitFor([1], () => !relay._agents.store.get(late.id), '粘完回收');

    // 断线期间排的队，回来的是旧 daemon（register 不带能力）：register 之前、之后排进来的都退回收件箱
    mB.send(JSON.stringify({ type: 'agent_send', requestId: 'again', fromSessionId: 'a9', to: [to('mA', 'a1')], text: '问四' }));
    const fourth = (await waitFor(mB.msgs, (m) => m.requestId === 'again', '再发一条')).result.messages[0].id;
    mA.receipt('msg_delivered', fourth, { sessionId: 'a1', via: 'zmx' });
    await waitFor([1], () => relay._agents.store.get(fourth).status === 'delivered', 'delivered');
    await offline(mB);
    mB = await connecting('mB', []);
    const old = await reply(fourth, '旧 daemon 收不了推送');
    mB.send(JSON.stringify({ type: 'active_sessions', sessions: [S('a9')] }));
    await waitFor([1], () => relay._agents.store.get(old.id).via === 'inbox', '退回收件箱');
    assert.equal(relay._agents.store.get(old.id).readAt, null);
  } finally { closeAll(); }
});

test('回信推送：机器断线期间排队的回信，回来先被 wait 拿走的不再粘', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  let mB = await pushMachine('mB', [S('a9')]);
  try {
    const id = await sendDelivered(mA, mB);
    await offline(mB);
    const rid = (await mA.call('a1', 'agent_send', { replyTo: id, text: '答' })).result.messages[0].id;
    mB = await machine('mB', [S('a9')], { capabilities: PUSH_CAPS });
    await waitFor(mB.msgs, (m) => m.type === 'msg_deliver' && m.messageId === rid, '回来就下发');
    const waited = await mB.call('a9', 'agent_wait', { messages: [id], until: 'reply', timeoutMs: 500 });
    assert.equal(waited.result.reply.text, '答');
    await waitFor(mB.msgs, (m) => m.type === 'msg_cancel' && m.messageId === rid, '撤回还没粘的那份');
    assert.equal(relay._agents.store.get(rid), null);
  } finally { closeAll(); }
});

test('发给刚连上、还没报会话列表的机器：有主人、够得着的会话排队，其余 denied，不透露会话在不在', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  try {
    const mB = await connecting('mB', ['messaging/1']);
    const r = (await mA.call('a1', 'agent_send', { to: [to('mB', 'a9'), to('mB', 'ad'), to('mB', 'no-such')], text: '在吗' })).result.messages;
    assert.deepEqual(r.map((m) => m.status), ['queued', 'denied', 'denied']);
    await waitFor(mB.msgs, (m) => m.type === 'msg_deliver' && m.messageId === r[0].id, '下发');
  } finally { closeAll(); }
});

// ── 向人提问（agent-questions.js，docs/session-messaging.md 3.7 节） ─────────────

test('提问：参数校验；问题推给看得见提问会话的浏览器（别人收不到），会话带 askOpen；别人答不了；主人点选项后回答粘回提问会话、问题撤下', async () => {
  const mB = await pushMachine('mB', [S('a9')]);
  const alice = await browser('alice');
  const bob = await browser('bob');
  try {
    assert.equal((await mB.call('a9', 'agent_ask', { question: '' })).error.code, 'bad_request');
    assert.equal((await mB.call('a9', 'agent_ask', { question: '选', options: ['只有一个'] })).error.code, 'bad_request');
    assert.equal((await mB.call('a9', 'agent_ask', { question: '选', options: ['重', '重'] })).error.code, 'bad_request');
    const r = await mB.call('a9', 'agent_ask', { question: '先跑哪个实验？', options: ['A：基线', 'B：新方法'] });
    const q = r.result.question;
    assert.match(q.id, /^q_/);
    assert.equal(q.status, 'open');
    const pushed = await waitFor(alice.msgs, (m) => m.type === 'session_question' && m.question.id === q.id, 'alice 收到提问');
    assert.deepEqual(pushed.question.from, to('mB', 'a9'));
    assert.deepEqual(pushed.question.options, ['A：基线', 'B：新方法']);
    await waitFor(alice.msgs, (m) => m.type === 'active_sessions' && m.machineId === 'mB' && m.sessions.find((s) => s.sessionId === 'a9')?.askOpen === true, '会话带 askOpen');
    await sleep(50);
    assert.ok(!bob.msgs.some((m) => m.type === 'session_question'), 'bob 看不见 alice 的会话，也收不到问题');
    alice.send(JSON.stringify({ type: 'list_session_questions' }));
    const list = await waitFor(alice.msgs, (m) => m.type === 'session_questions', '问题列表');
    assert.deepEqual(list.questions.map((x) => x.id), [q.id]);
    bob.send(JSON.stringify({ type: 'list_session_questions' }));
    assert.deepEqual((await waitFor(bob.msgs, (m) => m.type === 'session_questions', 'bob 的列表')).questions, []);

    // bob 越权答：relay 按会话归属拒绝（pty_error），问题仍开着
    bob.send(JSON.stringify({ type: 'answer_session_question', machineId: 'mB', sessionId: 'a9', questionId: q.id, choice: 0 }));
    await waitFor(bob.msgs, (m) => m.type === 'pty_error' && m.action === 'answer_session_question', 'bob 被拒');
    assert.equal(relay._agents.questions.questions.get(q.id).status, 'open');
    // 选项下标越界
    alice.send(JSON.stringify({ type: 'answer_session_question', requestId: 'r0', machineId: 'mB', sessionId: 'a9', questionId: q.id, choice: 5 }));
    assert.equal((await waitFor(alice.msgs, (m) => m.type === 'session_question_result' && m.requestId === 'r0', '越界回执')).error, 'bad_choice');

    alice.send(JSON.stringify({ type: 'answer_session_question', requestId: 'r1', machineId: 'mB', sessionId: 'a9', questionId: q.id, choice: 1 }));
    const res = await waitFor(alice.msgs, (m) => m.type === 'session_question_result' && m.requestId === 'r1', '回答回执');
    assert.equal(res.error, undefined);
    const deliver = await waitFor(mB.msgs, (m) => m.type === 'msg_deliver' && m.questionId === q.id, '回答粘回提问会话');
    assert.equal(deliver.sessionId, 'a9');
    assert.equal(deliver.from, null);
    assert.equal(deliver.fromUser, 'alice');
    const answer = await waitFor(alice.msgs, m => m.type === 'session_message' && m.message.id === deliver.messageId, 'answer message');
    assert.equal(answer.message.seen, true);
    assert.equal(deliver.expectReply, false);
    assert.equal(deliver.text, '问题：先跑哪个实验？\n回答：B：新方法');
    await waitFor(alice.msgs, (m) => m.type === 'session_question' && m.question.id === q.id && m.removed && m.question.status === 'answered', '问题撤下');
    assert.equal(relay._agents.questions.hasOpen('mB', 'a9'), false);
    // 再答一次：已经答过
    alice.send(JSON.stringify({ type: 'answer_session_question', requestId: 'r2', machineId: 'mB', sessionId: 'a9', questionId: q.id, text: '晚了' }));
    assert.equal((await waitFor(alice.msgs, (m) => m.type === 'session_question_result' && m.requestId === 'r2', '重复回执')).error, 'not_found');
    mB.receipt('msg_delivered', deliver.messageId, { sessionId: 'a9', via: 'zmx' });
    await waitFor([1], () => relay._agents.store.get(deliver.messageId) === null, '回答粘完即回收');
  } finally { closeAll(); }
});

test('提问挂着等（timeoutMs）：期间人写了一句话 → ask 直接拿到回答、不再粘；超时回 timeout，之后答了照样粘回；每会话最多 3 个没人答的；会话停止撤掉问题', async () => {
  const mB = await pushMachine('mB', [S('a9')]);
  const alice = await browser('alice');
  try {
    const asking = mB.call('a9', 'agent_ask', { question: '要不要重跑？', timeoutMs: 3000 }, { ms: 4000 });
    const pushed = await waitFor(alice.msgs, (m) => m.type === 'session_question' && m.question.question === '要不要重跑？', '提问推送');
    alice.send(JSON.stringify({ type: 'answer_session_question', machineId: 'mB', sessionId: 'a9', questionId: pushed.question.id, text: '先别，等我看下日志' }));
    const got = await asking;
    assert.equal(got.result.status, 'answered');
    assert.equal(got.result.question.answer, '先别，等我看下日志');
    assert.equal(got.result.question.answeredBy, 'alice');
    await sleep(50);
    assert.ok(!mB.msgs.some((m) => m.type === 'msg_deliver' && m.questionId === pushed.question.id), '等着的拿走了就不粘');

    const late = await mB.call('a9', 'agent_ask', { question: '晚点答', options: ['好', '不好'], timeoutMs: 100 });
    assert.equal(late.result.status, 'timeout');
    alice.send(JSON.stringify({ type: 'answer_session_question', machineId: 'mB', sessionId: 'a9', questionId: late.result.question.id, choice: 0 }));
    await waitFor(mB.msgs, (m) => m.type === 'msg_deliver' && m.questionId === late.result.question.id, '超时之后的回答粘回去');

    for (let i = 0; i < 3; i++) assert.ok((await mB.call('a9', 'agent_ask', { question: `第 ${i} 个` })).result);
    assert.equal((await mB.call('a9', 'agent_ask', { question: '第 4 个' })).error.code, 'rate_limited');
    relay._agents.onSessionGone('mB', 'a9');
    assert.equal(relay._agents.questions.size(), 0);
    await waitFor(alice.msgs, (m) => m.type === 'session_question' && m.removed && m.question.status === 'canceled', '会话停止撤掉问题');
  } finally { closeAll(); }
});

test('提问：提问的机器断线期间主人答了，机器回来后回答粘回提问会话，只粘一次', async () => {
  owners.setOwner('mB', 'a8', 'alice');
  const mB = await pushMachine('mB', [S('a8')]);
  const alice = await browser('alice');
  try {
    const q = (await mB.call('a8', 'agent_ask', { question: '断线前问的' })).result.question;
    await offline(mB);
    alice.send(JSON.stringify({ type: 'answer_session_question', requestId: 'off', machineId: 'mB', sessionId: 'a8', questionId: q.id, text: '重跑' }));
    const res = await waitFor(alice.msgs, (m) => m.type === 'session_question_result' && m.requestId === 'off', '回答回执');
    assert.equal(res.error, undefined);
    const back = await connecting('mB', PUSH_CAPS);
    const deliver = await waitFor(back.msgs, (m) => m.type === 'msg_deliver' && m.questionId === q.id, '机器回来后粘回');
    assert.equal(deliver.sessionId, 'a8');
    assert.equal(deliver.text, '问题：断线前问的\n回答：重跑');
    back.send(JSON.stringify({ type: 'active_sessions', sessions: [S('a8')] }));
    await waitFor([1], () => relay.machines.get('mB').sessionsKnown, '列表到了');
    await sleep(30);
    assert.equal(back.msgs.filter((m) => m.type === 'msg_deliver' && m.questionId === q.id).length, 1);
  } finally { closeAll(); }
});

test('提问：提问的机器是旧 daemon（不认 msg-push/1）时回答进收件箱，agent 用 inbox 读到', async () => {
  const mB = await machine('mB', [S('a9')]);
  const alice = await browser('alice');
  try {
    const q = (await mB.call('a9', 'agent_ask', { question: '旧 daemon 问' })).result.question;
    await waitFor(alice.msgs, (m) => m.type === 'session_question' && m.question.id === q.id, '提问推送');
    alice.send(JSON.stringify({ type: 'answer_session_question', machineId: 'mB', sessionId: 'a9', questionId: q.id, text: '收到' }));
    await waitFor(alice.msgs, (m) => m.type === 'session_question' && m.question.id === q.id && m.removed, '问题撤下');
    assert.ok(!mB.msgs.some((m) => m.type === 'msg_deliver' && m.questionId === q.id));
    const inbox = await mB.call('a9', 'agent_inbox', {});
    const answers = inbox.result.messages.filter((m) => m.questionId === q.id);
    assert.equal(answers.length, 1);
    assert.equal(answers[0].fromUser, 'alice');
    assert.equal(answers[0].text, '问题：旧 daemon 问\n回答：收到');
  } finally { closeAll(); }
});
