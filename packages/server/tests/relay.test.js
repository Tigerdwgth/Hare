// packages/server/tests/relay.test.js
const assert = require('node:assert');
const { test, beforeEach } = require('node:test');
const { RelayServer } = require('../relay');
const owners = require('../session-owners');
const projectFolders = require('../session-folders.mts');

const ADMIN = { username: 'admin', role: 'admin' };
const ALICE = { username: 'alice', role: 'user' };
const BOB = { username: 'bob', role: 'user' };

// 台账是模块单例，每个用例前清空，避免互相污染
beforeEach(() => { owners._resetForTest(); projectFolders._resetForTest(); });

/** 建一个记录所有下行消息的假浏览器连接 */
function fakeBrowser(relay, user = ADMIN) {
  const messages = [];
  const raw = [];
  const ws = { readyState: 1, send: (payload) => { raw.push(payload); messages.push(JSON.parse(payload)); } };
  const id = relay._addBrowser(ws, user);
  return { id, ws, messages, raw };
}

function fakeMachine(relay, machineId = 'm1') {
  const sent = [];
  const ws = { readyState: 1, send: (raw) => sent.push(JSON.parse(raw)) };
  relay.registerMachine(machineId, ws);
  return { ws, sent };
}

test('machine registration', () => {
  const relay = new RelayServer();
  relay.registerMachine('dev-a', { send: () => {}, readyState: 1 });
  assert.ok(relay.getMachine('dev-a'));
  relay.unregisterMachine('dev-a');
  assert.equal(relay.getMachine('dev-a'), undefined);
});

test('session list update', () => {
  const relay = new RelayServer();
  relay.registerMachine('dev-a', { send: () => {}, readyState: 1 });
  relay.updateSessions('dev-a', [{ id: 'sess1', cwd: '/project' }]);
  const sessions = relay.getAllSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].machineId, 'dev-a');
});

test('handleMachineMessage session_list', () => {
  const relay = new RelayServer();
  relay.registerMachine('dev-a', { send: () => {}, readyState: 1 });
  relay.handleMachineMessage('dev-a', JSON.stringify({
    type: 'session_list',
    sessions: [{ id: 'abc', cwd: '/home' }]
  }));
  const sessions = relay.getAllSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, 'abc');
});

test('pty_attach only updates watching, no pty_open sent', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 's1', 'admin');
  const browser = fakeBrowser(relay);
  machine.sent.length = 0;
  relay.handleBrowserMessage(browser.id, JSON.stringify({
    type: 'pty_attach', machineId: 'm1', sessionId: 's1'
  }));
  assert.strictEqual(machine.sent.length, 0, 'should NOT send pty_open to machine');
  assert.ok(relay.browsers.get(browser.id).watching.has('m1:s1'));
});

test('split_terminal forwards pty_split to machine', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'sess-1', 'admin');
  const browser = fakeBrowser(relay);
  machine.sent.length = 0;

  relay.handleBrowserMessage(browser.id, JSON.stringify({
    type: 'split_terminal',
    machineId: 'm1',
    sessionId: 'sess-1',
    direction: 'left',
    cwd: '/workspace/app',
    command: ['claude'],
  }));

  assert.deepStrictEqual(machine.sent, [{
    type: 'pty_split',
    browserId: browser.id,
    sessionId: 'sess-1',
    direction: 'left',
    cwd: '/workspace/app',
    command: ['claude'],
  }]);
});

test('close_terminal forwards pty_close to machine', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 's1', 'admin');
  const browser = fakeBrowser(relay);
  machine.sent.length = 0;
  relay.handleBrowserMessage(browser.id, JSON.stringify({
    type: 'close_terminal', machineId: 'm1', sessionId: 's1'
  }));
  assert.strictEqual(machine.sent.length, 1);
  assert.strictEqual(machine.sent[0].type, 'pty_close');
  assert.strictEqual(machine.sent[0].sessionId, 's1');
});

test('delete_session forwards to machine', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 's1', 'admin');
  const browser = fakeBrowser(relay);
  machine.sent.length = 0;
  relay.handleBrowserMessage(browser.id, JSON.stringify({
    type: 'delete_session', machineId: 'm1', sessionId: 's1'
  }));
  assert.strictEqual(machine.sent.length, 1);
  assert.strictEqual(machine.sent[0].type, 'delete_session');
  assert.strictEqual(machine.sent[0].sessionId, 's1');
});

test('split_terminal forwards pty_split to machine without command metadata', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 's1', 'admin');
  const browser = fakeBrowser(relay);
  machine.sent.length = 0;

  relay.handleBrowserMessage(browser.id, JSON.stringify({
    type: 'split_terminal',
    machineId: 'm1',
    sessionId: 's1',
    direction: 'left',
    cwd: '/tmp/project'
  }));

  assert.strictEqual(machine.sent.length, 1);
  assert.deepStrictEqual(machine.sent[0], {
    type: 'pty_split',
    browserId: browser.id,
    sessionId: 's1',
    direction: 'left',
    cwd: '/tmp/project',
  });
});

test('split pty_error is sent only to requesting browser', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  const browser1 = fakeBrowser(relay);
  const browser2 = fakeBrowser(relay);

  browser1.messages.length = 0;
  browser2.messages.length = 0;

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'pty_error',
    browserId: browser1.id,
    action: 'split',
    sessionId: 'sess-1',
    error: 'split failed'
  }));

  assert.strictEqual(browser1.messages.length, 1);
  assert.strictEqual(browser1.messages[0].type, 'pty_error');
  assert.strictEqual(browser2.messages.length, 0);
});

// ── 会话归属隔离 ────────────────────────────────────────────

test('session_list 按归属过滤：各人只看到自己的会话', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  owners.setOwner('m1', 'b-sess', 'bob');

  const alice = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  alice.messages.length = 0;
  bob.messages.length = 0;

  relay.updateSessions('m1', [{ id: 'a-sess' }, { id: 'b-sess' }]);

  const aliceList = alice.messages.find(m => m.type === 'session_list');
  const bobList = bob.messages.find(m => m.type === 'session_list');
  assert.deepStrictEqual(aliceList.sessions.map(s => s.id), ['a-sess']);
  assert.deepStrictEqual(bobList.sessions.map(s => s.id), ['b-sess']);
});

test('admin 看到全部会话，含无主会话', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');

  const admin = fakeBrowser(relay, ADMIN);
  admin.messages.length = 0;
  relay.updateSessions('m1', [{ id: 'a-sess' }, { id: 'orphan' }]);

  const list = admin.messages.find(m => m.type === 'session_list');
  assert.deepStrictEqual(list.sessions.map(s => s.id).sort(), ['a-sess', 'orphan']);
});

test('无主会话对普通用户不可见', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  const alice = fakeBrowser(relay, ALICE);
  relay.updateSessions('m1', [{ id: 'orphan' }]);

  // 列表内容没变时会被逐连接的 diff 去重跳过，所以断言「发出去的每一份都不含无主会话」
  const lists = alice.messages.filter(m => m.type === 'session_list');
  assert.ok(lists.length, '至少收到过一份会话列表');
  for (const list of lists) assert.deepStrictEqual(list.sessions, []);
});

test('active_sessions 逐浏览器过滤', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  owners.setOwner('m1', 'b-sess', 'bob');

  const alice = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  alice.messages.length = 0;
  bob.messages.length = 0;

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'active_sessions',
    sessions: [{ sessionId: 'a-sess', cwd: '/a' }, { sessionId: 'b-sess', cwd: '/b' }],
  }));

  const aliceMsg = alice.messages.find(m => m.type === 'active_sessions');
  const bobMsg = bob.messages.find(m => m.type === 'active_sessions');
  assert.deepStrictEqual(aliceMsg.sessions.map(s => s.sessionId), ['a-sess']);
  assert.deepStrictEqual(bobMsg.sessions.map(s => s.sessionId), ['b-sess']);
});

test('越权 terminal_input 被拦截，不下发给开发机', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  const bob = fakeBrowser(relay, BOB);
  machine.sent.length = 0;
  bob.messages.length = 0;

  relay.handleBrowserMessage(bob.id, JSON.stringify({
    type: 'terminal_input', machineId: 'm1', sessionId: 'a-sess', data: 'cm0gLXJmIC8=',
  }));

  assert.strictEqual(machine.sent.length, 0, '越权输入不能到达开发机');
  assert.strictEqual(bob.messages[0]?.type, 'pty_error');
});

test('越权 pty_attach 无法加入 watching（否则能偷看 pty_data）', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  const bob = fakeBrowser(relay, BOB);

  relay.handleBrowserMessage(bob.id, JSON.stringify({
    type: 'pty_attach', machineId: 'm1', sessionId: 'a-sess',
  }));

  assert.strictEqual(relay.browsers.get(bob.id).watching.has('m1:a-sess'), false);
});

test('越权 open_terminal（attach 他人已有会话）被拒绝且不改归属', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const bob = fakeBrowser(relay, BOB);
  machine.sent.length = 0;
  bob.messages.length = 0;

  relay.handleBrowserMessage(bob.id, JSON.stringify({
    type: 'open_terminal', machineId: 'm1', sessionId: 'a-sess', cols: 80, rows: 24,
  }));

  assert.strictEqual(machine.sent.length, 0);
  assert.strictEqual(owners.getOwner('m1', 'a-sess'), 'alice');
  assert.strictEqual(bob.messages[0]?.type, 'pty_error');
});

test('open_terminal 新建会话自动认领给创建者', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  // 机器报过真实会话列表之后，「列表里没有」才算新建
  relay.handleMachineMessage('m1', JSON.stringify({ type: 'active_sessions', sessions: [] }));
  const bob = fakeBrowser(relay, BOB);
  machine.sent.length = 0;

  relay.handleBrowserMessage(bob.id, JSON.stringify({
    type: 'open_terminal', machineId: 'm1', sessionId: 'brand-new', cols: 80, rows: 24,
  }));

  assert.strictEqual(owners.getOwner('m1', 'brand-new'), 'bob');
  assert.strictEqual(machine.sent[0]?.type, 'pty_open');
});

test('owner 本人 open_terminal 已有会话可通过', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const alice = fakeBrowser(relay, ALICE);
  machine.sent.length = 0;

  relay.handleBrowserMessage(alice.id, JSON.stringify({
    type: 'open_terminal', machineId: 'm1', sessionId: 'a-sess', cols: 80, rows: 24,
  }));

  assert.strictEqual(machine.sent[0]?.type, 'pty_open');
});

test('pty_data 只发给有权且在 watching 的浏览器', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);

  const alice = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  relay.handleBrowserMessage(alice.id, JSON.stringify({
    type: 'pty_attach', machineId: 'm1', sessionId: 'a-sess',
  }));
  relay.handleBrowserMessage(bob.id, JSON.stringify({
    type: 'pty_attach', machineId: 'm1', sessionId: 'a-sess',
  }));
  alice.messages.length = 0;
  bob.messages.length = 0;

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'pty_data', sessionId: 'a-sess', data: 'aGVsbG8=',
  }));

  assert.strictEqual(alice.messages.length, 1);
  assert.strictEqual(alice.messages[0].type, 'pty_data');
  assert.strictEqual(bob.messages.length, 0, 'bob 无权，不应收到任何 pty_data');
});

test('session_renamed 迁移归属台账', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'old-name', 'alice');

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'session_renamed', oldSessionId: 'old-name', newSessionId: 'new-name',
  }));

  assert.strictEqual(owners.getOwner('m1', 'new-name'), 'alice');
  assert.strictEqual(owners.getOwner('m1', 'old-name'), null);
});

// 改名撞名等失败回执：开发机的 rename_error 不带 browserId，relay 记下谁发起的改名，
// 只回给那个浏览器。以前是广播给所有看得见这个会话的人 —— 管理员每台设备都会弹一次报错。
test('rename_error 只回给发起改名的那个浏览器（同一用户的另一台设备、管理员都收不到）', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'sess-a', 'alice');
  const aliceLaptop = fakeBrowser(relay, ALICE);
  const alicePhone = fakeBrowser(relay, ALICE);
  const admin = fakeBrowser(relay, ADMIN);

  relay.handleBrowserMessage(aliceLaptop.id, JSON.stringify({
    type: 'rename_session', machineId: 'm1', sessionId: 'sess-a', newName: 'dup',
  }));
  assert.deepStrictEqual(machine.sent.filter(m => m.type === 'rename_session').map(m => m.newName), ['dup']);

  for (const b of [aliceLaptop, alicePhone, admin]) b.messages.length = 0;
  relay.handleMachineMessage('m1', JSON.stringify({ type: 'rename_error', sessionId: 'sess-a', error: '名称已存在' }));

  assert.deepStrictEqual(aliceLaptop.messages.map(m => [m.type, m.machineId, m.error]), [['rename_error', 'm1', '名称已存在']]);
  assert.deepStrictEqual(alicePhone.messages, []);
  assert.deepStrictEqual(admin.messages, []);

  // 回执送达即销账：开发机再回一条同名会话的报错，没人在等，谁也不发
  relay.handleMachineMessage('m1', JSON.stringify({ type: 'rename_error', sessionId: 'sess-a', error: 'again' }));
  assert.deepStrictEqual(aliceLaptop.messages.length, 1);
});

test('改名成功（session_renamed）后，旧名上的失败登记作废，不会串给之后同名会话的报错', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'old', 'alice');
  const laptop = fakeBrowser(relay, ALICE);
  const phone = fakeBrowser(relay, ALICE);
  relay.handleBrowserMessage(laptop.id, JSON.stringify({
    type: 'rename_session', machineId: 'm1', sessionId: 'old', newName: 'new',
  }));
  relay.handleMachineMessage('m1', JSON.stringify({ type: 'session_renamed', oldSessionId: 'old', newSessionId: 'new' }));

  // 之后又有了一个叫 old 的会话（还是 alice 的），这回是手机去改名并失败
  owners.setOwner('m1', 'old', 'alice');
  relay.handleBrowserMessage(phone.id, JSON.stringify({
    type: 'rename_session', machineId: 'm1', sessionId: 'old', newName: 'new',
  }));
  laptop.messages.length = 0;
  phone.messages.length = 0;
  relay.handleMachineMessage('m1', JSON.stringify({ type: 'rename_error', sessionId: 'old', error: '名称已存在' }));
  assert.deepStrictEqual(laptop.messages, []);
  assert.deepStrictEqual(phone.messages.map(m => m.type), ['rename_error']);
});

test('session_deleted 清理归属台账', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 's1', 'alice');

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'session_deleted', sessionId: 's1',
  }));

  assert.strictEqual(owners.getOwner('m1', 's1'), null);
});

test('refreshSessionLists 绕过 diff 缓存强制重推', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const alice = fakeBrowser(relay, ALICE);
  alice.messages.length = 0;

  relay.refreshSessionLists();

  assert.ok(alice.messages.some(m => m.type === 'session_list'));
});

test('active_sessions 同时填充 m.sessions（归属管理 API 的数据源）', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'active_sessions',
    sessions: [{ sessionId: 's1', cwd: '/a' }, { sessionId: 's2', cwd: '/b' }],
  }));
  const all = relay.getAllSessions();
  assert.deepStrictEqual(all.map(s => s.sessionId).sort(), ['s1', 's2']);
  assert.strictEqual(all[0].machineId, 'm1');
});

// ── 管理员「隐藏他人会话」（ownOnly 视图范围）────────────────

/** 让 admin 浏览器进入隐藏模式，返回切换过程中收到的消息 */
function hideOthers(relay, browser, ownOnly = true) {
  browser.messages.length = 0;
  relay.handleBrowserMessage(browser.id, JSON.stringify({
    type: 'set_visibility_scope', ownOnly,
  }));
  return browser.messages;
}

test('浏览器连上即下发 whoami，前端据此判断是否显示管理员开关', () => {
  const relay = new RelayServer();
  const admin = fakeBrowser(relay, ADMIN);
  const who = admin.messages.find(m => m.type === 'whoami');
  assert.strictEqual(who.username, 'admin');
  assert.strictEqual(who.role, 'admin');
});

test('隐藏后 session_list 去掉他人会话，保留自己的与无主的', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'alice-sess', 'alice');
  owners.setOwner('m1', 'admin-sess', 'admin');
  relay.updateSessions('m1', [{ id: 'alice-sess' }, { id: 'admin-sess' }, { id: 'orphan' }]);
  const admin = fakeBrowser(relay, ADMIN);

  const msgs = hideOthers(relay, admin);

  const list = msgs.filter(m => m.type === 'session_list').pop();
  assert.deepStrictEqual(list.sessions.map(s => s.id).sort(), ['admin-sess', 'orphan']);
});

test('隐藏后 active_sessions 只推自己的与无主的', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'alice-sess', 'alice');
  owners.setOwner('m1', 'admin-sess', 'admin');
  const admin = fakeBrowser(relay, ADMIN);
  hideOthers(relay, admin);
  admin.messages.length = 0;

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'active_sessions',
    sessions: [{ sessionId: 'alice-sess' }, { sessionId: 'admin-sess' }, { sessionId: 'orphan' }],
  }));

  const act = admin.messages.find(m => m.type === 'active_sessions');
  assert.deepStrictEqual(act.sessions.map(s => s.sessionId).sort(), ['admin-sess', 'orphan']);
});

test('切到隐藏时摘掉他人会话的 watching，并回 pty_error 让前端关掉窗口', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'alice-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'alice-sess' }]);
  const admin = fakeBrowser(relay, ADMIN);
  relay.handleBrowserMessage(admin.id, JSON.stringify({
    type: 'pty_attach', machineId: 'm1', sessionId: 'alice-sess',
  }));

  const msgs = hideOthers(relay, admin);

  assert.ok(msgs.some(m => m.type === 'pty_error' && m.sessionId === 'alice-sess' && m.action === 'scope'));
  admin.messages.length = 0;
  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'pty_data', sessionId: 'alice-sess', data: 'aGk=',
  }));
  assert.strictEqual(admin.messages.length, 0, '隐藏后不应再收到他人会话的 PTY 数据');
});

test('取消隐藏后恢复全量可见', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'alice-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'alice-sess' }]);
  const admin = fakeBrowser(relay, ADMIN);
  hideOthers(relay, admin);

  const msgs = hideOthers(relay, admin, false);

  const list = msgs.filter(m => m.type === 'session_list').pop();
  assert.deepStrictEqual(list.sessions.map(s => s.id), ['alice-sess']);
});

test('隐藏后 hook_event 不再被他人会话触发（红绿灯与提示音）', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'alice-sess', 'alice');
  owners.setOwner('m1', 'admin-sess', 'admin');
  const admin = fakeBrowser(relay, ADMIN);
  hideOthers(relay, admin);
  admin.messages.length = 0;

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'hook_event', hookEvent: 'Stop', hookState: 'done', sessionId: 'alice-sess',
  }));
  assert.strictEqual(admin.messages.filter(m => m.type === 'hook_event').length, 0);

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'hook_event', hookEvent: 'Stop', hookState: 'done', sessionId: 'admin-sess',
  }));
  assert.strictEqual(admin.messages.filter(m => m.type === 'hook_event').length, 1);
});

test('hook_event 用 tmuxSession 兜底匹配归属', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'cc-admin', 'admin');
  const admin = fakeBrowser(relay, ADMIN);
  hideOthers(relay, admin);
  admin.messages.length = 0;

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'hook_event', hookEvent: 'Stop', sessionId: 'uuid-未登记', tmuxSession: 'cc-admin',
  }));

  assert.strictEqual(admin.messages.filter(m => m.type === 'hook_event').length, 1);
});

test('hook_event 对普通用户同样按归属过滤', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'alice-sess', 'alice');
  const bob = fakeBrowser(relay, BOB);
  bob.messages.length = 0;

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'hook_event', hookEvent: 'Stop', sessionId: 'alice-sess',
  }));

  assert.strictEqual(bob.messages.filter(m => m.type === 'hook_event').length, 0);
});

test('open_terminal 回推的 session_list 也过滤（不绕过隔离）', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'alice-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'alice-sess' }]);
  const bob = fakeBrowser(relay, BOB);
  bob.messages.length = 0;
  machine.sent.length = 0;

  relay.handleBrowserMessage(bob.id, JSON.stringify({
    type: 'open_terminal', machineId: 'm1', sessionId: 'bob-new', cols: 80, rows: 24,
  }));

  // 内容与上一份相同的列表会被去重跳过，所以断言「发给 bob 的每一份都不含 alice 的会话」
  for (const list of bob.messages.filter(m => m.type === 'session_list')) {
    assert.deepStrictEqual(list.sessions.map(s => s.id), [], 'bob 不应在回推列表里看到 alice 的会话');
  }
});

// ── 开发机本地旧文件夹的归属反推 ────────────────────────────
// 文件夹现在是 relay 上按用户存的项目文件夹，它的鉴权、投影、导入见 session-folders.test.mts。
// 这里只留「旧文件夹是谁的」这一步：导入时靠它决定进谁的树。

test('存量文件夹按里面会话的归属自动补登，普通用户的分组不会消失', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'active_sessions', sessions: [{ sessionId: 'a-sess', folderId: 'legacy-fa' }],
  }));
  const alice = fakeBrowser(relay, ALICE);
  alice.messages.length = 0;

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'folders', folders: [
      { id: 'legacy-fa', name: '旧分组', parentId: null },
      { id: 'legacy-empty', name: '旧空分组', parentId: null },
    ],
  }));

  assert.strictEqual(owners.getFolderOwner('m1', 'legacy-fa'), 'alice');
  assert.strictEqual(owners.getFolderOwner('m1', 'legacy-empty'), null, '空文件夹判不出归属，留作无主');
  // 判出主人的那个随即导进 alice 的项目文件夹；旧树本身不再下发
  assert.strictEqual(alice.messages.some(m => m.type === 'folders'), false);
  assert.deepStrictEqual(alice.messages.findLast(m => m.type === 'project_folders').folders.map(f => f.name), ['旧分组']);
});

test('补登不覆盖已登记的归属', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  owners.setFolderOwner('m1', 'f', 'bob');   // 已是 bob 的，里面却有 alice 的会话
  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'active_sessions', sessions: [{ sessionId: 'a-sess', folderId: 'f' }],
  }));
  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'folders', folders: [{ id: 'f', name: 'x', parentId: null }],
  }));

  assert.strictEqual(owners.getFolderOwner('m1', 'f'), 'bob');
});

test('存量空子文件夹继承父文件夹已登记的归属（补登要看整棵树）', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setFolderOwner('m1', 'alice-root', 'alice');   // 已登记
  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'folders', folders: [
      { id: 'alice-root', name: 'alice的', parentId: null },
      { id: 'empty-child', name: '空子文件夹', parentId: 'alice-root' },
      { id: 'loose', name: '游离空文件夹', parentId: null },
    ],
  }));

  assert.strictEqual(owners.getFolderOwner('m1', 'empty-child'), 'alice');
  assert.strictEqual(owners.getFolderOwner('m1', 'loose'), null);
});

// ── 收口机制本身的防回归 ────────────────────────────────────

test('未在策略表登记的浏览器消息一律丢弃（默认拒绝，不是默认放行）', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  const bob = fakeBrowser(relay, BOB);
  machine.sent.length = 0;
  bob.messages.length = 0;

  relay.handleBrowserMessage(bob.id, JSON.stringify({
    type: '未来新增的消息类型', machineId: 'm1', sessionId: 'a-sess',
  }));

  assert.strictEqual(machine.sent.length, 0);
  assert.strictEqual(bob.messages.length, 0);
});

test('pty_data 带上来源机器，浏览器可以区分不同机器的同名会话', () => {
  const relay = new RelayServer();
  fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const alice = fakeBrowser(relay, ALICE);
  relay.handleBrowserMessage(alice.id, JSON.stringify({
    type: 'pty_attach', machineId: 'm1', sessionId: 'a-sess',
  }));
  alice.raw.length = 0;

  const raw = JSON.stringify({ type: 'pty_data', sessionId: 'a-sess', data: 'aGVsbG8=' });
  relay.handleMachineMessage('m1', raw);

  assert.deepStrictEqual(alice.raw.map(JSON.parse), [{ type: 'pty_data', machineId: 'm1', sessionId: 'a-sess', data: 'aGVsbG8=' }]);
});

test('发往浏览器的数据只有 _sendTo 一个出口（漏过滤就是从分支里漏的）', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(require.resolve('../relay.js'), 'utf-8');
  const start = src.indexOf('  _sendTo(browser');
  assert.ok(start > 0, '找不到 _sendTo 定义，本断言需要跟着改');
  const end = src.indexOf('\n  }\n', start);
  const outside = src.slice(0, start) + src.slice(end);
  assert.ok(!/browser\.ws\.send\(/.test(outside),
    '_sendTo 之外出现了直接发往浏览器的 ws.send —— 那里的投影/可见性一定会被漏掉');
});

// ── 终端尺寸协商 + 观众引用计数 ──────────────────────────────

/** 让某浏览器成为会话观众并声明尺寸 */
function viewSession(relay, browser, { cols, rows, sessionId = 'a-sess', machineId = 'm1' }) {
  relay.handleBrowserMessage(browser.id, JSON.stringify({
    type: 'open_terminal', machineId, sessionId, cols, rows,
  }));
}

function resizes(machine) {
  return machine.sent.filter(m => m.type === 'pty_resize').map(m => `${m.cols}x${m.rows}`);
}

test('容器没布局好时算出的假尺寸被丢弃，不会把 tmux 窗口压小', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const alice = fakeBrowser(relay, ALICE);
  viewSession(relay, alice, { cols: 180, rows: 45 });
  machine.sent.length = 0;

  relay.handleBrowserMessage(alice.id, JSON.stringify({
    type: 'terminal_resize', machineId: 'm1', sessionId: 'a-sess', cols: 10, rows: 6,
  }));

  assert.deepStrictEqual(resizes(machine), [], '10x6 这种假尺寸不该下发');
});

test('open_terminal 的假尺寸也不参与协商（退回默认，不压小别人）', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const alice = fakeBrowser(relay, ALICE);
  machine.sent.length = 0;

  viewSession(relay, alice, { cols: 10, rows: 6 });

  const open = machine.sent.find(m => m.type === 'pty_open');
  assert.strictEqual(open.cols, 220);
  assert.strictEqual(open.rows, 50);
});

test('多个观众看同一会话时取最小尺寸，不再谁后发谁生效', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const phone = fakeBrowser(relay, ALICE);
  const desktop = fakeBrowser(relay, ALICE);

  viewSession(relay, phone, { cols: 60, rows: 20 });
  machine.sent.length = 0;
  viewSession(relay, desktop, { cols: 200, rows: 50 });

  const open = machine.sent.find(m => m.type === 'pty_open');
  assert.deepStrictEqual([open.cols, open.rows], [60, 20], '后来的大窗口不能把手机端顶掉');

  machine.sent.length = 0;
  relay.handleBrowserMessage(desktop.id, JSON.stringify({
    type: 'terminal_resize', machineId: 'm1', sessionId: 'a-sess', cols: 240, rows: 60,
  }));
  assert.deepStrictEqual(resizes(machine), [], '大的一方变化不影响最小值，不必打断排版');
});

test('小尺寸观众离开后，窗口长回剩下观众的尺寸', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const phone = fakeBrowser(relay, ALICE);
  const desktop = fakeBrowser(relay, ALICE);
  viewSession(relay, phone, { cols: 60, rows: 20 });
  viewSession(relay, desktop, { cols: 200, rows: 50 });
  machine.sent.length = 0;

  relay.handleBrowserMessage(phone.id, JSON.stringify({
    type: 'close_terminal', machineId: 'm1', sessionId: 'a-sess',
  }));

  assert.deepStrictEqual(resizes(machine), ['200x50']);
  assert.strictEqual(machine.sent.filter(m => m.type === 'pty_close').length, 0,
    '还有人在看，不能断 PTY');
});

test('切到后台的面板撤销尺寸声明后，窗口长回前台观众的尺寸', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const phone = fakeBrowser(relay, ALICE);
  const desktop = fakeBrowser(relay, ALICE);
  viewSession(relay, phone, { cols: 60, rows: 20 });
  viewSession(relay, desktop, { cols: 200, rows: 50 });
  machine.sent.length = 0;

  // 手机那边切到别的 tab：面板还挂着（仍是观众），但不该再拿旧尺寸当天花板
  relay.handleBrowserMessage(phone.id, JSON.stringify({
    type: 'release_size', machineId: 'm1', sessionId: 'a-sess',
  }));

  assert.deepStrictEqual(resizes(machine), ['200x50']);
  assert.strictEqual(machine.sent.filter(m => m.type === 'pty_close').length, 0,
    'release_size 不是关闭，PTY 不能断');
  assert.strictEqual(relay._viewerCount('m1', 'a-sess'), 2, '观众身份必须保留');
});

test('release_size 之后前台观众放大能生效（缩小容易放大难的棘轮被打断）', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const bg = fakeBrowser(relay, ALICE);
  const fg = fakeBrowser(relay, ALICE);
  viewSession(relay, bg, { cols: 120, rows: 40 });
  viewSession(relay, fg, { cols: 120, rows: 40 });
  relay.handleBrowserMessage(bg.id, JSON.stringify({
    type: 'release_size', machineId: 'm1', sessionId: 'a-sess',
  }));
  machine.sent.length = 0;

  relay.handleBrowserMessage(fg.id, JSON.stringify({
    type: 'terminal_resize', machineId: 'm1', sessionId: 'a-sess', cols: 200, rows: 50,
  }));

  assert.deepStrictEqual(resizes(machine), ['200x50'], '后台面板不该再压着前台放大');
});

test('declare 重新宣告尺寸会穿透去重（切回 tab 一定把窗口拉正）', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const alice = fakeBrowser(relay, ALICE);
  viewSession(relay, alice, { cols: 180, rows: 45 });
  machine.sent.length = 0;

  const same = { machineId: 'm1', sessionId: 'a-sess', cols: 180, rows: 45 };
  relay.handleBrowserMessage(alice.id, JSON.stringify({ type: 'terminal_resize', ...same }));
  assert.deepStrictEqual(resizes(machine), [], '尺寸没变的普通 resize 仍然去重');

  relay.handleBrowserMessage(alice.id, JSON.stringify({ type: 'terminal_resize', ...same, declare: true }));
  assert.deepStrictEqual(resizes(machine), ['180x45'],
    'relay 记的值未必等于 tmux 窗口的真实值，重新宣告必须能强制下发');
});

test('open_terminal 不带尺寸（面板还没显示出来）时不参与协商', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const desktop = fakeBrowser(relay, ALICE);
  const unmeasured = fakeBrowser(relay, ALICE);
  viewSession(relay, desktop, { cols: 200, rows: 50 });
  machine.sent.length = 0;

  relay.handleBrowserMessage(unmeasured.id, JSON.stringify({
    type: 'open_terminal', machineId: 'm1', sessionId: 'a-sess',
  }));

  const open = machine.sent.find(m => m.type === 'pty_open');
  assert.deepStrictEqual([open.cols, open.rows], [200, 50],
    '没量到尺寸的观众不能把窗口拽到默认值上');
  assert.deepStrictEqual(resizes(machine), []);
});

test('最后一个观众关 tab 才断 PTY', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const a = fakeBrowser(relay, ALICE);
  const b = fakeBrowser(relay, ALICE);
  viewSession(relay, a, { cols: 100, rows: 30 });
  viewSession(relay, b, { cols: 100, rows: 30 });
  machine.sent.length = 0;

  relay.handleBrowserMessage(a.id, JSON.stringify({ type: 'close_terminal', machineId: 'm1', sessionId: 'a-sess' }));
  assert.strictEqual(machine.sent.filter(m => m.type === 'pty_close').length, 0);

  relay.handleBrowserMessage(b.id, JSON.stringify({ type: 'close_terminal', machineId: 'm1', sessionId: 'a-sess' }));
  assert.strictEqual(machine.sent.filter(m => m.type === 'pty_close').length, 1);
});

test('浏览器断线自动释放观众，不再留下永远挂着的 attach 客户端', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const alice = fakeBrowser(relay, ALICE);
  viewSession(relay, alice, { cols: 120, rows: 40 });
  machine.sent.length = 0;

  relay._removeBrowser(alice.id);

  assert.strictEqual(machine.sent.filter(m => m.type === 'pty_close').length, 1);
  assert.strictEqual(relay.browsers.size, 0);
});

test('管理员切到隐藏时，他人会话的 PTY 也随之释放', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'alice-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'alice-sess' }]);
  const admin = fakeBrowser(relay, ADMIN);
  viewSession(relay, admin, { cols: 120, rows: 40, sessionId: 'alice-sess' });
  machine.sent.length = 0;

  hideOthers(relay, admin);

  assert.strictEqual(machine.sent.filter(m => m.type === 'pty_close').length, 1);
});

test('补屏快照定向回请求方，不插进其他观众正在渲染的画面', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay);
  owners.setOwner('m1', 'a-sess', 'alice');
  relay.updateSessions('m1', [{ id: 'a-sess' }]);
  const first = fakeBrowser(relay, ALICE);
  const second = fakeBrowser(relay, ALICE);
  viewSession(relay, first, { cols: 120, rows: 40 });
  viewSession(relay, second, { cols: 120, rows: 40 });
  // 开发机在 pty_open 里收到了请求方的 browserId
  const open = machine.sent.filter(m => m.type === 'pty_open').pop();
  assert.strictEqual(open.browserId, second.id);
  first.messages.length = 0; second.messages.length = 0;

  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'pty_data', sessionId: 'a-sess', browserId: second.id, data: 'aGlzdG9yeQ==',
  }));

  assert.strictEqual(second.messages.filter(m => m.type === 'pty_data').length, 1);
  assert.strictEqual(first.messages.filter(m => m.type === 'pty_data').length, 0);
});

test('开发机周期性推送只在摘要变化时打日志，注册 / 改名等事件照常打', () => {
  const relay = new RelayServer();
  fakeMachine(relay, 'm1');
  const lines = [];
  const origLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    const active = (n) => JSON.stringify({ type: 'active_sessions', sessions: Array.from({ length: n }, (_, i) => ({ sessionId: `s${i}` })) });
    relay.handleMachineMessage('m1', active(2));
    relay.handleMachineMessage('m1', active(2));
    relay.handleMachineMessage('m1', JSON.stringify({ type: 'folders', folders: [] }));
    relay.handleMachineMessage('m1', JSON.stringify({ type: 'folders', folders: [] }));
    relay.handleMachineMessage('m1', JSON.stringify({ type: 'hook_event', sessionId: 'u1', hookState: 'running' }));
    relay.handleMachineMessage('m1', JSON.stringify({ type: 'hook_event', sessionId: 'u1', hookState: 'done' }));
    relay.handleMachineMessage('m1', active(3));
    relay.handleMachineMessage('m1', JSON.stringify({ type: 'session_renamed', oldSessionId: 'a', newSessionId: 'b' }));
    relay.handleMachineMessage('m1', JSON.stringify({ type: 'session_renamed', oldSessionId: 'b', newSessionId: 'c' }));
  } finally {
    console.log = origLog;
  }
  const machineLines = lines.filter(l => l.includes('machine m1 →'));
  assert.deepEqual(machineLines.map(l => l.replace(/\s+$/, '')), [
    '[relay] machine m1 → active_sessions (2 active)',
    '[relay] machine m1 → folders (0 folders)',
    '[relay] machine m1 → hook_event',
    '[relay] machine m1 → active_sessions (3 active)',
    '[relay] machine m1 → session_renamed',
    '[relay] machine m1 → session_renamed',
  ]);
  // 重新连上的机器从头记：第一条照常打
  lines.length = 0;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    fakeMachine(relay, 'm1');
    relay.handleMachineMessage('m1', JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 's0' }, { sessionId: 's1' }, { sessionId: 's2' }] }));
  } finally {
    console.log = origLog;
  }
  assert.ok(lines.some(l => l.includes('machine m1 → active_sessions (3 active)')));
});

test('广播会话列表时同一身份的多个连接共用一次投影，内容与逐个投影一致', () => {
  const relay = new RelayServer();
  fakeMachine(relay, 'm1');
  owners.setOwner('m1', 'a1', 'alice');
  owners.setOwner('m1', 'b1', 'bob');
  const alice1 = fakeBrowser(relay, ALICE);
  const alice2 = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  const admin = fakeBrowser(relay, ADMIN);
  const adminOwn = fakeBrowser(relay, ADMIN);
  relay._setVisibilityScope(adminOwn.id, true);
  for (const b of [alice1, alice2, bob, admin, adminOwn]) b.raw.length = 0;

  let projections = 0;
  const filter = relay._filterSessions.bind(relay);
  relay._filterSessions = (...args) => { projections++; return filter(...args); };
  relay.handleMachineMessage('m1', JSON.stringify({
    type: 'active_sessions', sessions: [{ sessionId: 'a1' }, { sessionId: 'b1' }, { sessionId: 'nobody' }],
  }));
  assert.equal(projections, 4, 'alice 两个连接只投影一次；admin 全量与隐藏视图各一次');

  const last = (b) => JSON.parse(b.raw.filter(r => r.includes('"active_sessions"')).at(-1));
  const ids = (b) => last(b).sessions.map(s => s.sessionId);
  assert.equal(alice1.raw.at(-1), alice2.raw.at(-1));
  assert.deepEqual(ids(alice1), ['a1']);
  assert.deepEqual(ids(bob), ['b1']);
  assert.deepEqual(ids(admin), ['a1', 'b1', 'nobody']);
  assert.deepEqual(ids(adminOwn), ['nobody']);
});
