// 会话间消息的纯逻辑（src/session-messages.js）：归并 relay 的列表 / 单条推送 / removed、分线程、徽标与未读。
// 消息对象的形状照 relay 的 wire() + projectOne()（packages/server/agent-messaging.js）。

import { describe, test, expect } from 'vitest';
import {
  EMPTY_MESSAGE_STATE, applyMessageEvent, sortedMessages, groupThreads, filterThreads,
  sessionBadges, totalUnread, readReceipts, hasUnseen, describeStatus, describeReason, threadState, statusTone,
} from '../src/session-messages.js';
import { sessionKey } from '../src/session-key.js';

let seq = 0;
function msg(over = {}) {
  seq += 1;
  return {
    id: `m${seq}`, threadId: `t${seq}`,
    from: { machineId: 'mA', sessionId: 'a1' }, to: { machineId: 'mB', sessionId: 'b1' },
    principal: 'alice', text: `第 ${seq} 条`, replyTo: null, hop: 0,
    createdAt: 1000 + seq, status: 'queued', statusAt: 1000 + seq, via: null, reason: null,
    auto: false, expectReply: true, replyId: null, seen: false,
    ...over,
  };
}

const list = (messages, extra = {}) => ({ type: 'session_messages', machineId: null, sessionId: null, messages, hasMore: false, unread: [], ...extra });
const push = (message, removed) => ({ type: 'session_message', message, ...(removed ? { removed: true } : {}) });
const all = () => true;

describe('applyMessageEvent', () => {
  test('群组消息在各目标会话的线程中显示登录用户', () => {
    const m = msg({ from: null, fromUser: 'alice', expectReply: false });
    const state = applyMessageEvent(EMPTY_MESSAGE_STATE, push(m));
    const threads = groupThreads(sortedMessages(state));
    expect(filterThreads(threads, { session: m.to })[0].first.fromUser).toBe('alice');
  });
  test('没收到过列表时 loaded 为假（旧 relay 不认 list_session_messages，界面据此不显示入口）', () => {
    expect(EMPTY_MESSAGE_STATE.loaded).toBe(false);
    const s = applyMessageEvent(EMPTY_MESSAGE_STATE, list([]));
    expect(s.loaded).toBe(true);
  });

  test('不认识的类型原样返回同一个对象', () => {
    expect(applyMessageEvent(EMPTY_MESSAGE_STATE, { type: 'active_sessions' })).toBe(EMPTY_MESSAGE_STATE);
  });

  test('全量列表整份替换；单条推送按 id 新建或覆盖；removed 删除', () => {
    const a = msg(); const b = msg();
    let s = applyMessageEvent(EMPTY_MESSAGE_STATE, list([a, b], { hasMore: true, unread: [{ machineId: 'mB', sessionId: 'b1', count: 7 }] }));
    expect(sortedMessages(s).map(m => m.id)).toEqual([a.id, b.id]);
    expect(s.hasMore).toBe(true);
    expect(s.serverUnread.get(sessionKey('mB', 'b1'))).toBe(7);

    s = applyMessageEvent(s, push({ ...a, status: 'delivered' }));
    expect(s.byId.get(a.id).status).toBe('delivered');
    const c = msg();
    s = applyMessageEvent(s, push(c));
    expect(s.byId.size).toBe(3);

    s = applyMessageEvent(s, push(b, true));
    expect([...s.byId.keys()]).toEqual([a.id, c.id]);
    // 删一条本来就没有的：原样返回
    expect(applyMessageEvent(s, push(b, true))).toBe(s);

    // 再来一份全量列表：以它为准（重连后、标已读后 relay 都会重推）
    s = applyMessageEvent(s, list([c]));
    expect([...s.byId.keys()]).toEqual([c.id]);
    expect(s.hasMore).toBe(false);
    expect(s.serverUnread.size).toBe(0);
  });

  test('只列一个会话：只换与它有关的消息和它的未读数，别的会话不动', () => {
    const other = msg({ from: { machineId: 'mC', sessionId: 'c1' }, to: { machineId: 'mC', sessionId: 'c2' } });
    const old = msg();
    let s = applyMessageEvent(EMPTY_MESSAGE_STATE, list([other, old], {
      unread: [{ machineId: 'mB', sessionId: 'b1', count: 1 }, { machineId: 'mC', sessionId: 'c2', count: 1 }],
    }));
    const fresh = msg();
    s = applyMessageEvent(s, list([fresh], { machineId: 'mB', sessionId: 'b1', unread: [] }));
    expect(new Set(s.byId.keys())).toEqual(new Set([other.id, fresh.id]));
    expect(s.serverUnread.has(sessionKey('mB', 'b1'))).toBe(false);
    expect(s.serverUnread.get(sessionKey('mC', 'c2'))).toBe(1);
  });

  test('坏数据（缺 from/to、id 不是字符串）不进状态', () => {
    const s = applyMessageEvent(EMPTY_MESSAGE_STATE, list([{ id: 1 }, { id: 'x', from: {} }, msg()]));
    expect(s.byId.size).toBe(1);
    expect(applyMessageEvent(s, push({ id: 'y' }))).toBe(s);
  });

  test('人的回答与系统任务通知进入会话筛选、未读和等待回复徽标', () => {
    const answer = msg({ from: null, fromUser: 'alice', questionId: 'Q', status: 'delivered' });
    const notice = msg({ from: null, taskKind: 'notify' });
    const state = applyMessageEvent(applyMessageEvent(EMPTY_MESSAGE_STATE, list([answer])), push(notice));
    const messages = sortedMessages(state);
    expect(messages.map(m => m.id)).toEqual([answer.id, notice.id]);
    expect(filterThreads(groupThreads(messages), { session: answer.to })).toHaveLength(2);
    expect(totalUnread(sessionBadges(messages, all))).toBe(2);
  });
});

describe('groupThreads / filterThreads', () => {
  test('按 threadId 归组；线程按最后一条倒序，线程内按时间正序；from/to 取第一条', () => {
    const q = msg({ threadId: 'T1', createdAt: 10, status: 'replied', replyId: 'r' });
    const r = msg({ threadId: 'T1', createdAt: 30, from: q.to, to: q.from, replyTo: q.id, status: 'delivered', expectReply: false, via: 'inbox' });
    const z = msg({ threadId: 'T2', createdAt: 20 });
    const threads = groupThreads([r, z, q]);
    expect(threads.map(t => t.threadId)).toEqual(['T1', 'T2']);
    expect(threads[0].messages.map(m => m.id)).toEqual([q.id, r.id]);
    expect(threads[0].from).toEqual(q.from);
    expect(threads[0].state).toBe('replied');
    expect(threads[1].state).toBe('pending');
  });

  test('线程状态按要紧程度：失败 > 排队 > 等回复 > 已回复', () => {
    expect(threadState([msg({ status: 'delivered' }), msg({ status: 'undeliverable' }), msg()])).toBe('failed');
    expect(threadState([msg({ status: 'expired' }), msg({ status: 'unknown' })])).toBe('failed');
    expect(threadState([msg({ status: 'delivered' }), msg({ status: 'expired' })])).toBe('expired');
    expect(threadState([msg({ status: 'delivered' }), msg({ status: 'delivering' })])).toBe('pending');
    expect(threadState([msg({ status: 'delivered' })])).toBe('awaiting');
    expect(threadState([msg({ status: 'delivered', expectReply: false })])).toBe('delivered');
  });

  test('筛选：某会话 / 等回复的 / 失败的', () => {
    const waiting = msg({ status: 'delivered' });
    const failed = msg({ status: 'expired', from: { machineId: 'mC', sessionId: 'c1' }, to: { machineId: 'mC', sessionId: 'c2' } });
    const queued = msg();
    const threads = groupThreads([waiting, failed, queued]);
    expect(filterThreads(threads, { kind: 'awaiting' }).map(t => t.first.id)).toEqual([waiting.id]);
    expect(filterThreads(threads, { kind: 'failed' }).map(t => t.first.id)).toEqual([failed.id]);
    expect(filterThreads(threads, { session: { machineId: 'mC', sessionId: 'c2' } }).map(t => t.first.id)).toEqual([failed.id]);
    expect(filterThreads(threads, { session: { machineId: 'mA', sessionId: 'a1' }, kind: 'awaiting' }).map(t => t.first.id)).toEqual([waiting.id]);
    expect(filterThreads(threads, {})).toHaveLength(3);
  });
});

describe('sessionBadges / totalUnread / readReceipts', () => {
  test('未读只算「发给这个会话、还没看过」的；接收会话不在自己列表里的不算', () => {
    const mine = msg();                                              // 发给 mB/b1
    const seen = msg({ seen: true });
    const toOthers = msg({ to: { machineId: 'mX', sessionId: 'theirs' } }); // 自己 agent 发给别人会话的
    const canSee = (mid, sid) => mid !== 'mX' || sid !== 'theirs';
    const badges = sessionBadges([mine, seen, toOthers], canSee);
    expect(badges.get(sessionKey('mB', 'b1')).unread).toBe(1);
    expect(badges.has(sessionKey('mX', 'theirs'))).toBe(false);
    expect(totalUnread(badges)).toBe(1);
  });

  test('等回复（⇄）在收发两端都亮；排队中（⏸）记在接收会话上并带上原因的人话', () => {
    const waiting = msg({ status: 'delivered', seen: true });
    const queued = msg({ to: { machineId: 'mB', sessionId: 'b2' }, reason: 'target_running' });
    const queued2 = msg({ to: { machineId: 'mB', sessionId: 'b2' }, status: 'delivering', reason: 'human_typing' });
    const badges = sessionBadges([waiting, queued, queued2], all);
    expect(badges.get(sessionKey('mA', 'a1')).awaiting).toBe(true);
    expect(badges.get(sessionKey('mB', 'b1')).awaiting).toBe(true);
    const b2 = badges.get(sessionKey('mB', 'b2'));
    expect(b2.queued).toBe(2);
    expect(b2.queuedReasons).toEqual(['对方在忙，排队中', '有人正在对方终端里打字，排队中']);
    expect(badges.get(sessionKey('mA', 'a1')).queued).toBe(0);
  });

  test('列表被截断时取 relay 的未读数（本地只见到一页，数不全）', () => {
    const badges = sessionBadges([msg()], all, new Map([[sessionKey('mB', 'b1'), 5], [sessionKey('mB', 'zz'), 2]]));
    expect(badges.get(sessionKey('mB', 'b1')).unread).toBe(5);
    expect(badges.get(sessionKey('mB', 'zz')).unread).toBe(2);
    expect(totalUnread(badges)).toBe(7);
  });

  test('已读回执只含实际展开的未读消息 ID，按可见接收会话归组', () => {
    const a = msg({ createdAt: 50 });
    const b = msg({ createdAt: 70 });
    const c = msg({ createdAt: 90, seen: true });
    const d = msg({ createdAt: 60, to: { machineId: 'mB', sessionId: 'b2' } });
    const hidden = msg({ to: { machineId: 'mX', sessionId: 'x' } });
    const receipts = readReceipts([a, b, c, d, hidden], (mid) => mid !== 'mX');
    expect(receipts).toEqual([
      { machineId: 'mB', sessionId: 'b1', messageIds: [a.id, b.id] },
      { machineId: 'mB', sessionId: 'b2', messageIds: [d.id] },
    ]);
  });
});

describe('hasUnseen', () => {
  test('线程里有发给自己会话、还没看过的才算；发给别人会话的不算', () => {
    const [t] = groupThreads([msg({ threadId: 'T', seen: true }), msg({ threadId: 'T', to: { machineId: 'mX', sessionId: 'x' } })]);
    expect(hasUnseen(t, (mid) => mid !== 'mX')).toBe(false);
    expect(hasUnseen(t, all)).toBe(true);
  });
});

describe('人话', () => {
  test('有原因说原因，没有说状态；不认识的原因码原样露出', () => {
    expect(describeStatus(msg({ reason: 'target_running' }))).toBe('对方在忙，排队中');
    expect(describeStatus(msg({ status: 'undeliverable', reason: 'session_gone' }))).toBe('对方会话已经不在了');
    expect(describeStatus(msg({ status: 'delivered' }))).toBe('已送达，等回复');
    expect(describeStatus(msg({ status: 'delivered', expectReply: false }))).toBe('已送达');
    expect(describeStatus(msg({ status: 'expired' }))).toBe('24 小时内没送达，已过期');
    expect(describeReason('brand_new_reason')).toBe('brand_new_reason');
    expect(statusTone('unknown')).toBe('failed');
    expect(statusTone('queued')).toBe('pending');
    expect(statusTone('replied')).toBe('ok');
  });
});
