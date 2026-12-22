// packages/server/tests/direct-terminal-relay.test.mts
// 终端直连在 relay 这一端（direct-terminal.mts + relay.js 的挂钩）：真 relay、真 HTTP 登录、真 WebSocket。
// 开发机一端由测试扮演（带 x-machine-token 的 WS 连接，register 里报直连地址），验 relay 的账：
// 发钥匙、签票只签给有权限的人、切到直连的观众不再经 relay 收输出、观众走了 / 断线 / 退回 relay 时收回订阅。
// 开发机上验票与推字节在 tests/direct-terminal.test.mts，整条真链路在 tests/zmx-e2e.test.mts。
import assert from 'node:assert/strict';
import { test, before, beforeEach, after } from 'node:test';
import WebSocket from 'ws';
import { verifyTicket } from '../../../lib/direct-ticket.mts';
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor } = taskRelay;
const URL_A = 'ws://100.64.0.7:41234/';

type Msg = Record<string, unknown> & { type: string };
interface Tracked extends WebSocket { msgs: Msg[] }

let h: Awaited<ReturnType<typeof startTaskRelay>>;

before(async () => {
  h = await startTaskRelay({ users: [['admin', 'admin-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']], machines: ['workbox', 'laptop-a'] });
  await h.login('alice', 'alice-pass');
  await h.login('bob', 'bob-pass');
});

after(() => h.stop());

beforeEach(() => {
  h.closeAll();
  h.owners.setOwner('workbox', 'build', 'alice');
  h.owners.setOwner('workbox', 'other', 'alice');
  h.owners.setOwner('laptop-a', 'build', 'alice');
});

/** 扮演开发机：register 带不带直连由参数定。 */
async function machine(machineId: string, { direct = true, feed = false } = {}): Promise<Tracked> {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws`, {
    headers: { 'x-machine-token': h.tokens[machineId], 'x-machine-id': machineId },
  }) as Tracked;
  ws.msgs = [];
  ws.on('message', (d: Buffer) => ws.msgs.push(JSON.parse(d.toString()) as Msg));
  ws.on('error', () => {});
  h.sockets.push(ws);
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('close', reject); });
  ws.send(JSON.stringify({
    type: 'register', machineId,
    capabilities: ['stats/1', ...(direct ? ['direct-terminal/1'] : []), ...(feed ? ['relay-feed/1'] : [])],
    ...(direct ? { direct: { urls: [URL_A, 'http://evil.example/'] } } : {}),
  }));
  ws.send(JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'build' }, { sessionId: 'other' }] }));
  await waitFor(() => h.relay.machines.get(machineId)?.sessionsKnown, `${machineId} 上线`);
  return ws;
}

const send = (ws: WebSocket, m: object) => ws.send(JSON.stringify(m));
let seq = 0;
async function ticket(browser: Tracked, machineId: string, sessionId: string): Promise<Msg> {
  const requestId = `r${++seq}`;
  send(browser, { type: 'direct_ticket', machineId, sessionId, requestId });
  return waitFor(() => browser.msgs.find(m => m.type === 'direct_ticket' && m.requestId === requestId), 'direct_ticket 回执') as Promise<Msg>;
}
const closes = (m: Tracked) => m.msgs.filter(x => x.type === 'direct_close');
const ptyFor = (b: Tracked, sessionId: string) => b.msgs.filter(m => m.type === 'pty_data' && m.sessionId === sessionId);

test('开发机报了直连：relay 发一把钥匙，machine_list 带上合法地址（非 ws 地址丢掉），whoami 声明 direct-terminal/1', async () => {
  const m = await machine('workbox');
  const key = await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key') as Msg;
  assert.equal(typeof key.key, 'string');
  assert.equal(key.instance, h.relay.direct.instance);
  const alice = await h.browser('alice') as Tracked;
  const whoami = alice.msgs.find(x => x.type === 'whoami') as Msg & { features: string[] };
  assert.ok(whoami.features.includes('direct-terminal/1'));
  const list = alice.msgs.findLast(x => x.type === 'machine_list') as Msg & { machines: { machineId: string; direct?: { urls: string[] } }[] };
  assert.deepEqual(list.machines.find(x => x.machineId === 'workbox')?.direct, { urls: [URL_A] });
});

test('没报直连的开发机：不发钥匙、列表里没有 direct、要票回 direct_unavailable', async () => {
  const m = await machine('laptop-a', { direct: false });
  const alice = await h.browser('alice') as Tracked;
  const list = alice.msgs.findLast(x => x.type === 'machine_list') as Msg & { machines: { machineId: string; direct?: unknown }[] };
  assert.equal(list.machines.find(x => x.machineId === 'laptop-a')?.direct, undefined);
  assert.equal((await ticket(alice, 'laptop-a', 'build')).code, 'direct_unavailable');
  assert.equal(m.msgs.some(x => x.type === 'direct_key'), false);
});

test('票只签给看得见这个会话的人；签出来的票用下发的钥匙验得过、内容对', async () => {
  const m = await machine('workbox');
  const key = (await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key') as Msg).key as string;
  const alice = await h.browser('alice') as Tracked;
  const bob = await h.browser('bob') as Tracked;
  const granted = await ticket(alice, 'workbox', 'build');
  assert.equal(typeof granted.subId, 'string');
  const parsed = verifyTicket(key, granted.ticket);
  assert.deepEqual(parsed && { ...parsed, exp: 0 }, { machineId: 'workbox', sessionId: 'build', subId: granted.subId, exp: 0 });
  assert.equal((await ticket(bob, 'workbox', 'build')).code, 'session_forbidden', '别人的会话不签');
  assert.equal((await ticket(alice, 'workbox', 'missing')).code, 'session_forbidden', '无主的（不存在的）会话不签给普通用户');
  await h.login('admin', 'admin-pass');
  const admin = await h.browser('admin') as Tracked;
  assert.equal((await ticket(admin, 'workbox', 'missing')).code, 'direct_unavailable', '机器上没有这个会话：管理员也不签');
});

test('带着订阅号打开：relay 不再把输出转给这个观众，别的观众照常收；关标签收回订阅', async () => {
  const m = await machine('workbox');
  await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const alice = await h.browser('alice') as Tracked;
  const admin2 = await (async () => { await h.login('admin', 'admin-pass'); return h.browser('admin') as Promise<Tracked>; })();
  const granted = await ticket(alice, 'workbox', 'build');
  send(alice, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30, direct: granted.subId });
  send(admin2, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30 });
  await waitFor(() => m.msgs.filter(x => x.type === 'pty_open').length >= 2, '两次 pty_open');

  send(m, { type: 'pty_data', sessionId: 'build', data: Buffer.from('out-1').toString('base64') });
  await waitFor(() => ptyFor(admin2, 'build').length === 1, '经 relay 的观众收到输出');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(ptyFor(alice, 'build').length, 0, '直连的观众不再经 relay 收（否则一份输出到两次）');
  assert.equal(closes(m).length, 0);

  send(alice, { type: 'close_terminal', machineId: 'workbox', sessionId: 'build' });
  const closed = await waitFor(() => closes(m)[0], 'direct_close') as Msg;
  assert.equal(closed.subId, granted.subId);
});

test('直连断了退回 relay（不带订阅号再开）：旧订阅收回，输出重新经 relay 转给他', async () => {
  const m = await machine('workbox');
  await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const alice = await h.browser('alice') as Tracked;
  const granted = await ticket(alice, 'workbox', 'build');
  send(alice, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30, direct: granted.subId });
  await waitFor(() => m.msgs.find(x => x.type === 'pty_open'), 'pty_open');
  send(alice, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30 });
  assert.equal((await waitFor(() => closes(m)[0], 'direct_close') as Msg).subId, granted.subId);
  send(m, { type: 'pty_data', sessionId: 'build', data: Buffer.from('back').toString('base64') });
  await waitFor(() => ptyFor(alice, 'build').length === 1, '退回 relay 后照常收');
});

test('冒用订阅号（别人的 / 编的）打开：不算直连，照常经 relay 收输出', async () => {
  const m = await machine('workbox');
  await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const alice = await h.browser('alice') as Tracked;
  const alice2 = await h.browser('alice') as Tracked;
  const granted = await ticket(alice, 'workbox', 'build');
  send(alice2, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30, direct: granted.subId });
  await waitFor(() => m.msgs.find(x => x.type === 'pty_open'), 'pty_open');
  send(m, { type: 'pty_data', sessionId: 'build', data: Buffer.from('x').toString('base64') });
  await waitFor(() => ptyFor(alice2, 'build').length === 1, '另一个连接拿别人的订阅号不能让 relay 停发');
});

test('浏览器断线：签了还没用的票和在用的订阅都收回', async () => {
  const m = await machine('workbox');
  await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const alice = await h.browser('alice') as Tracked;
  const used = await ticket(alice, 'workbox', 'build');
  const unused = await ticket(alice, 'workbox', 'other');
  send(alice, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30, direct: used.subId });
  await waitFor(() => m.msgs.find(x => x.type === 'pty_open'), 'pty_open');
  alice.terminate();
  await waitFor(() => closes(m).length === 2, '两条都收回');
  assert.deepEqual(closes(m).map(x => x.subId).sort(), [used.subId, unused.subId].sort());
});

test('同一会话再要一张票：上一张（没用上的）收回，一个浏览器一个会话只留一条订阅', async () => {
  const m = await machine('workbox');
  await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const alice = await h.browser('alice') as Tracked;
  const first = await ticket(alice, 'workbox', 'build');
  await ticket(alice, 'workbox', 'build');
  assert.equal((await waitFor(() => closes(m)[0], 'direct_close') as Msg).subId, first.subId);
});

test('取消共享：只拿了票、没经 relay 打开的直连订阅也收回（code=revoked）', async () => {
  const m = await machine('workbox');
  await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const target = { machineId: 'workbox', sessionId: 'build' };
  const shared = await h.request('POST', '/api/session-shares', { token: h.jwts.alice, body: { ...target, username: 'bob' } });
  assert.equal(shared.status, 200);
  const bob = await h.browser('bob') as Tracked;
  const granted = await ticket(bob, 'workbox', 'build');
  assert.equal(typeof granted.subId, 'string', '共享后 bob 拿得到票');
  const unshared = await h.request('DELETE', '/api/session-shares', { token: h.jwts.alice, body: { ...target, username: 'bob' } });
  assert.equal(unshared.status, 200);
  const closed = await waitFor(() => closes(m).find(x => x.subId === granted.subId), 'bob 的 direct_close') as Msg;
  assert.equal(closed.code, 'revoked');
  assert.equal(bob.readyState, WebSocket.OPEN, '只收回订阅，不踢连接');
});

test('改密码踢人：不等关闭握手，直连订阅当场收回', async () => {
  const m = await machine('workbox');
  await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const alice = await h.browser('alice') as Tracked;
  const granted = await ticket(alice, 'workbox', 'build');
  h.relay.disconnectUser('alice');
  // 等连接真断开再收回的话 code 是 browser_left
  const closed = await waitFor(() => closes(m).find(x => x.subId === granted.subId), 'direct_close') as Msg;
  assert.equal(closed.code, 'revoked');
});

// ── relay_feed：没人经 relay 看的会话，daemon 不再往 relay 发输出 ──────────────

const feeds = (m: Tracked) => m.msgs.filter(x => x.type === 'relay_feed');
const out = (m: Tracked, text: string) => send(m, { type: 'pty_data', sessionId: 'build', data: Buffer.from(text).toString('base64') });

test('观众都走直连：一帧输出一份也没经 relay 送出，relay 让 daemon 停发（只说一次）；经 relay 重开时先恢复再附着；没人看的会话不管', async () => {
  const m = await machine('workbox', { feed: true });
  await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const alice = await h.browser('alice') as Tracked;
  const granted = await ticket(alice, 'workbox', 'build');
  send(alice, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30, direct: granted.subId });
  await waitFor(() => m.msgs.find(x => x.type === 'pty_open'), 'pty_open');
  assert.equal(feeds(m).length, 0, '打开时不停发');

  out(m, 'a');
  assert.deepEqual(await waitFor(() => feeds(m)[0], 'relay_feed off'), { type: 'relay_feed', sessionId: 'build', on: false });
  out(m, 'b');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(feeds(m).length, 1, '已经停了就不再重复说');

  // 直连断了退回 relay：relay_feed on 排在 pty_open 前面，附着时的整屏重放才能经 relay 到他
  const opensBefore = m.msgs.filter(x => x.type === 'pty_open').length;
  send(alice, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30 });
  await waitFor(() => m.msgs.filter(x => x.type === 'pty_open').length > opensBefore, '再次 pty_open');
  const on = m.msgs.findIndex(x => x.type === 'relay_feed' && x.on === true);
  const reopen = m.msgs.findLastIndex(x => x.type === 'pty_open');
  assert.ok(on >= 0 && on < reopen, 'relay_feed on 在 pty_open 之前');
  out(m, 'c');
  await waitFor(() => ptyFor(alice, 'build').length === 1, '恢复后经 relay 收到输出');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(feeds(m).length, 2, '有人经 relay 收着就不再停');

  // 一个观众也没有的会话（other）：不发 relay_feed，交给 pty_close
  send(m, { type: 'pty_data', sessionId: 'other', data: Buffer.from('z').toString('base64') });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(feeds(m).filter(x => x.sessionId === 'other').length, 0);
});

test('还有观众经 relay 看：照发；daemon 没声明 relay-feed/1：从不让它停', async () => {
  const m = await machine('workbox', { feed: true });
  await waitFor(() => m.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const alice = await h.browser('alice') as Tracked;
  await h.login('admin', 'admin-pass');
  const admin = await h.browser('admin') as Tracked;
  const granted = await ticket(alice, 'workbox', 'build');
  send(alice, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30, direct: granted.subId });
  send(admin, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build', cols: 100, rows: 30 });
  await waitFor(() => m.msgs.filter(x => x.type === 'pty_open').length >= 2, '两次 pty_open');
  out(m, 'x');
  await waitFor(() => ptyFor(admin, 'build').length === 1, 'admin 经 relay 收到');
  await new Promise(r => setTimeout(r, 50));
  assert.equal(feeds(m).length, 0);

  const old = await machine('laptop-a', { feed: false });
  await waitFor(() => old.msgs.find(x => x.type === 'direct_key'), 'direct_key');
  const g2 = await ticket(alice, 'laptop-a', 'build');
  send(alice, { type: 'open_terminal', machineId: 'laptop-a', sessionId: 'build', cols: 100, rows: 30, direct: g2.subId });
  await waitFor(() => old.msgs.find(x => x.type === 'pty_open'), 'pty_open');
  out(old, 'y');
  await new Promise(r => setTimeout(r, 80));
  assert.equal(feeds(old).length, 0, '旧 daemon 不认 relay_feed，不发');
});
