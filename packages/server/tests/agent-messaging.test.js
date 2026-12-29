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
    try { return b({ to: ['m/s'], text: 'x', id: 'm_x', target: 'm/s', session: 'm/s', action: 'plan', name: 'x' }).type; } catch { return null; }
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
    assert.equal(relay._agents.store.get(id).via, 'zmx', '还可能被回复，先留着');
  } finally { closeAll(); }
});

test('至多一次：重连后只重发 queued，delivering 的不重发；delivering 超时没回执就不再等', async () => {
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
    await waitFor([1], () => !relay._agents.store.get(d), 'delivering 超时 → 状态未知，回收', 1000);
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
    assert.deepEqual(ls.result.machines.find((m) => m.machineId === 'mOld'), {
      machineId: 'mOld', online: true, messaging: false, agents: null,
      load: { agentSessions: 1, running: 0, idle: 1, waiting: 0, cpu: null, mem: null, gpus: null, gpuError: null, disk: null, at: null },
    });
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
    // 会话停止：排着的都撤掉，目标机也不再粘
    const waiting = relay._agents.sessionInbox('mA', 'a1').messages;
    relay._agents.onSessionGone('mA', 'a1');
    await waitFor([1], () => waiting.every(id => mA.msgs.some(m => m.type === 'msg_cancel' && m.messageId === id)), 'msg_cancel');
    assert.deepEqual(relay._agents.sessionInbox('mA', 'a1').messages, []);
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

test('回复：只能回复发给自己的；显式回复优先，随后的自动回复丢弃；发消息的会话不在了就告诉回复的人', async () => {
  const mA = await machine('mA', [S('a1'), S('a2')]);
  const mB = await pushMachine('mB', [S('a9')]);
  try {
    const id = await sendDelivered(mA, mB);
    const notMine = await mA.call('a2', 'agent_send', { replyTo: id, text: '冒名回复' });
    assert.equal(notMine.error.code, 'denied');
    const ok = await mA.call('a1', 'agent_send', { replyTo: id, text: '答' });
    assert.equal(ok.result.messages[0].replyTo, id);
    mA.receipt('msg_auto_reply', id, { sessionId: 'a1', text: '自动的' });
    await sleep(30);
    assert.deepEqual(mB.msgs.filter(m => m.type === 'msg_deliver').map(m => [m.text, m.auto]), [['答', false]]);
    assert.equal(relay._agents.store.get(id), null);

    const other = await sendDelivered(mA, mB, '再问');
    mB.send(JSON.stringify({ type: 'active_sessions', sessions: [] }));
    await waitFor([1], () => !relay.machines.get('mB').sessions.length, 'a9 没了');
    assert.equal((await mA.call('a1', 'agent_send', { replyTo: other, text: '晚了' })).error.code, 'undeliverable');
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

test('未登记的 agent_* 一律丢弃（不回任何东西）；去掉了的立刻说明，旧 daemon 不用等到超时；坏参数回 bad_request', async () => {
  const mA = await machine('mA', [S('a1')]);
  try {
    mA.send(JSON.stringify({ type: 'agent_unregistered', requestId: 'x1', fromSessionId: 'a1' }));
    await sleep(50);
    assert.ok(!mA.msgs.some((m) => m.requestId === 'x1'));
    assert.equal((await mA.call('a1', 'agent_send', { to: [{ machineId: 1 }], text: 'x' })).error.code, 'bad_request');
    assert.equal((await mA.call('a1', 'agent_send', { to: [to('mA', 'a1')], text: 'x'.repeat(8001) })).error.code, 'bad_request');
    for (const type of ['agent_ask', 'agent_inbox', 'agent_suggest_target', 'agent_task_create']) {
      assert.equal((await mA.call('a1', type)).error.code, 'unsupported', type);
    }
    const waited = (await mA.call('a1', 'agent_wait', { messages: ['m_x'], until: 'reply', timeoutMs: 45_000 })).error;
    assert.equal(waited.code, 'unsupported');
    assert.match(waited.message, /已经发出，不用重发/);
  } finally { closeAll(); }
});

test('会话改名：消息跟到新 sessionId，排队的改投新名字', async () => {
  const mA = await machine('mA', [S('a1'), S('a2'), S('b1')]);
  try {
    const id = (await mA.call('a2', 'agent_send', { to: [to('mA', 'a1')], text: '改名前发的' })).result.messages[0].id;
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

test('回信推送：回信排队并粘回发送方的窗格（带 replyTo / 原文开头）；粘完回信与原消息都回收', async () => {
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

test('回信推送：发送方的机器断线期间来的回信先排队，机器回来就粘；回来的 daemon 不认推送时不再留着', async () => {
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

    // 断线期间排的队，回来的是旧 daemon（register 不带能力）：register 之前、之后排进来的都判送不到
    mB.send(JSON.stringify({ type: 'agent_send', requestId: 'again', fromSessionId: 'a9', to: [to('mA', 'a1')], text: '问四' }));
    const fourth = (await waitFor(mB.msgs, (m) => m.requestId === 'again', '再发一条')).result.messages[0].id;
    mA.receipt('msg_delivered', fourth, { sessionId: 'a1', via: 'zmx' });
    await waitFor([1], () => relay._agents.store.get(fourth).status === 'delivered', 'delivered');
    await offline(mB);
    mB = await connecting('mB', []);
    const old = await reply(fourth, '旧 daemon 收不了推送');
    mB.send(JSON.stringify({ type: 'active_sessions', sessions: [S('a9')] }));
    await waitFor([1], () => !relay._agents.store.get(old.id), '判送不到并回收');
    assert.ok(!mB.msgs.some(m => m.type === 'msg_deliver'));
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

test('网页发给会话：没有发送会话、写用户名、不等回复；送到就回收', async () => {
  const mA = await machine('mA', [S('a1'), S('b1')]);
  try {
    const { body } = await request('POST', '/api/messages/send', { token: jwts.alice, body: { to: ['mA/a1', 'mA/b1'], text: '按这份做' } });
    const [sent, denied] = body.messages;
    assert.deepEqual([sent.status, denied.status], ['queued', 'denied']);
    const got = await waitFor(mA.msgs, m => m.type === 'msg_deliver' && m.messageId === sent.id, '下发');
    assert.deepEqual([got.from, got.fromUser, got.expectReply, got.text], [null, 'alice', false, '按这份做']);
    mA.receipt('msg_delivered', sent.id, { sessionId: 'a1', via: 'zmx' });
    await waitFor([1], () => !relay._agents.store.get(sent.id), '回收');
  } finally { closeAll(); }
});

test('网页发给会话：编号相同的只发一次，答复一样；别人的同一个编号、没发出去的不算', async () => {
  const mA = await machine('mA', [S('a1'), S('b1')]);
  const send = async (user, body) => (await request('POST', '/api/messages/send', { token: jwts[user], body })).body.messages;
  try {
    const first = await send('alice', { id: 'one', to: ['mA/a1'], text: '只做一遍' });
    assert.deepEqual(await send('alice', { id: 'one', to: ['mA/a1'], text: '只做一遍' }), first);
    assert.notEqual((await send('alice', { id: 'two', to: ['mA/a1'], text: '另一句' }))[0].id, first[0].id);
    assert.equal((await send('bob', { id: 'one', to: ['mA/b1'], text: '别人的' }))[0].status, 'queued');
    assert.equal((await send('alice', { id: 'three', to: ['mA/b1'], text: '发不了' }))[0].status, 'denied');
    assert.equal((await send('alice', { id: 'three', to: ['mA/a1'], text: '换一个' }))[0].status, 'queued');
    assert.deepEqual(relay._agents.store.to('mA', 'a1').map(m => m.text).filter(text => ['只做一遍', '另一句', '换一个'].includes(text)), ['只做一遍', '另一句', '换一个']);
  } finally { closeAll(); }
});

test('发消息的会话自己收不到回信时，发的时候就说', async () => {
  const mA = await pushMachine('mA', [S('a1'), S('sh', { agent: 'shell' })]);
  try {
    assert.match((await mA.call('sh', 'agent_send', { to: [to('mA', 'a1')], text: '在吗' })).result.note, /收不到回信/);
    assert.equal((await mA.call('sh', 'agent_send', { to: [to('mA', 'a1')], text: '知会一声', expectReply: false })).result.note, undefined);
  } finally { closeAll(); }
});

test('页面探连接：ping 有 pong；去掉提问之前的旧页面问 list_session_questions 也有回音，不会当成断线', async () => {
  try {
    const page = await browser('alice');
    assert.ok(page.msgs.find((m) => m.type === 'whoami').features.includes('ping/1'));
    page.send(JSON.stringify({ type: 'ping' }));
    await waitFor(page.msgs, (m) => m.type === 'pong', 'pong');
    page.send(JSON.stringify({ type: 'list_session_questions' }));
    assert.deepEqual((await waitFor(page.msgs, (m) => m.type === 'session_questions', 'session_questions')).questions, []);
  } finally { closeAll(); }
});
