// packages/server/tests/session-messages.test.js
// 会话间消息的内存收件箱（session-messages.js）：不落盘，终态 + 已取走即删，24 小时 / 每会话 200 条兜底。
// 时钟注入，其余都是真模块。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMessageStore, isTerminal } = require('../session-messages');

const A = { machineId: 'm1', sessionId: 'a' };
const B = { machineId: 'm1', sessionId: 'b' };

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('新建消息：默认 queued、expectReply、带 thread；同一条同时挂在收发两个会话上', () => {
  const store = createMessageStore();
  const { message: m } = store.add({ from: A, to: B, principal: 'alice', text: 'hi' });
  assert.match(m.id, /^m_/);
  assert.match(m.threadId, /^t_/);
  assert.equal(m.status, 'queued');
  assert.equal(m.expectReply, true);
  assert.deepEqual(store.forSession('m1', 'a').map((x) => x.id), [m.id]);
  assert.deepEqual(store.to('m1', 'b').map((x) => x.id), [m.id]);
  assert.deepEqual(store.to('m1', 'a'), []);
});

test('会话键用 \\0 分隔：(m1, "a:b") 与 ("m1:a", "b") 不会撞到同一个桶', () => {
  const store = createMessageStore();
  store.add({ from: { machineId: 'm1', sessionId: 'a:b' }, to: B, principal: 'alice', text: '1' });
  store.add({ from: { machineId: 'm1:a', sessionId: 'b' }, to: B, principal: 'alice', text: '2' });
  assert.equal(store.forSession('m1', 'a:b').length, 1);
  assert.equal(store.forSession('m1:a', 'b').length, 1);
});

test('终态判定：replied / undeliverable / expired / unknown 是终态；delivered 只在无需回复且已读时才是', () => {
  for (const status of ['replied', 'undeliverable', 'expired', 'unknown']) assert.equal(isTerminal({ status }), true);
  assert.equal(isTerminal({ status: 'queued' }), false);
  assert.equal(isTerminal({ status: 'delivered', expectReply: true, readAt: 1 }), false);
  assert.equal(isTerminal({ status: 'delivered', expectReply: false, readAt: null }), false);
  assert.equal(isTerminal({ status: 'delivered', expectReply: false, readAt: 1 }), true);
});

test('collectGarbage：终态且发送方已取走的才删，其余留着', () => {
  const store = createMessageStore();
  const keep1 = store.add({ from: A, to: B, principal: 'alice', text: '1' }).message;              // queued
  const keep2 = store.add({ from: A, to: B, principal: 'alice', text: '2', status: 'undeliverable' }).message; // 没取走
  const gone = store.add({ from: A, to: B, principal: 'alice', text: '3', status: 'undeliverable', collected: true }).message;
  const removed = store.collectGarbage();
  assert.deepEqual(removed.map((m) => m.id), [gone.id]);
  assert.ok(store.get(keep1.id));
  assert.ok(store.get(keep2.id));
  assert.equal(store.get(gone.id), null);
  assert.deepEqual(store.forSession('m1', 'b').map((m) => m.id), [keep1.id, keep2.id], '索引同步摘掉');
});

test('24 小时兜底：到点还没终结的记 expired 再删，终态的直接删；没到点的不动', () => {
  const c = clock();
  const store = createMessageStore({ now: c.now });
  const old = store.add({ from: A, to: B, principal: 'alice', text: 'old' }).message;
  const oldDone = store.add({ from: A, to: B, principal: 'alice', text: 'done', status: 'replied' }).message;
  c.advance(23 * 3600_000);
  const young = store.add({ from: A, to: B, principal: 'alice', text: 'young' }).message;
  c.advance(3600_000 + 1);
  const { expired, removed } = store.sweep();
  assert.deepEqual(expired.map((m) => m.id), [old.id]);
  assert.equal(expired[0].status, 'expired');
  assert.deepEqual(removed.map((m) => m.id).sort(), [old.id, oldDone.id].sort());
  assert.ok(store.get(young.id));
  assert.equal(store.size(), 1);
});

test('每会话最多 200 条：超出丢最旧的并返回给调用方（排队中的要通知目标机撤回）', () => {
  const store = createMessageStore({ perSessionLimit: 3 });
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push(store.add({ from: A, to: B, principal: 'alice', text: String(i) }).message.id);
  const { message, evicted } = store.add({ from: A, to: B, principal: 'alice', text: '3' });
  assert.deepEqual(evicted.map((m) => m.id), [ids[0]]);
  assert.equal(store.get(ids[0]), null);
  assert.deepEqual(store.forSession('m1', 'b').map((m) => m.id), [ids[1], ids[2], message.id]);
});

test('会话改名：消息跟到新 id（发送方与接收方两侧都迁）', () => {
  const store = createMessageStore();
  const m1 = store.add({ from: A, to: B, principal: 'alice', text: '1' }).message;
  const m2 = store.add({ from: B, to: A, principal: 'alice', text: '2' }).message;
  const moved = store.renameSession('m1', 'b', 'b2');
  assert.deepEqual(moved.map((m) => m.id).sort(), [m1.id, m2.id].sort());
  assert.deepEqual(store.get(m1.id).to, { machineId: 'm1', sessionId: 'b2' });
  assert.deepEqual(store.get(m2.id).from, { machineId: 'm1', sessionId: 'b2' });
  assert.deepEqual(store.forSession('m1', 'b'), []);
  assert.equal(store.forSession('m1', 'b2').length, 2);
});

test('update：状态真的变了才更新 statusAt；queuedFor 只回发往该机器且仍在 queued 的', () => {
  const c = clock();
  const store = createMessageStore({ now: c.now });
  const m = store.add({ from: A, to: B, principal: 'alice', text: 'x' }).message;
  store.add({ from: A, to: { machineId: 'm2', sessionId: 'z' }, principal: 'alice', text: 'y' });
  c.advance(10);
  assert.equal(store.update(m.id, { status: 'queued' }), false);
  assert.equal(store.get(m.id).statusAt, 1_000_000);
  assert.deepEqual(store.queuedFor('m1').map((x) => x.id), [m.id]);
  assert.equal(store.update(m.id, { status: 'delivering' }), true);
  assert.equal(store.get(m.id).statusAt, 1_000_010);
  assert.deepEqual(store.queuedFor('m1'), []);
});

test('自己发给自己：只占一个桶位，删除时不出错', () => {
  const store = createMessageStore();
  const m = store.add({ from: A, to: A, principal: 'alice', text: 'self', status: 'unknown', collected: true }).message;
  assert.equal(store.forSession('m1', 'a').length, 1);
  store.collectGarbage();
  assert.equal(store.get(m.id), null);
  assert.deepEqual(store.forSession('m1', 'a'), []);
});
