// 会话间消息（docs/session-messaging.md 第 6 节）在前端的纯逻辑：桌面版（Dashboard / MessagesPanel /
// SessionTabs）与手机版（useRelay / MobileMessages / MobileSessionList）共用。无 React 依赖，可单测。
//
// 前端**不保存消息状态的真值**：列表、已读都由 relay 按登录用户投影下发（与置顶同一思路），
// 这里只把 relay 推来的两种消息归并成一份本地视图：
//   · session_messages：一页列表（不带会话 = 该用户看得见的全部；带会话 = 只换这个会话相关的那部分），
//     附 unread（按「发给哪个会话」算的未读数）与 hasMore（全部可见消息比这一页多）；
//   · session_message：单条新建 / 状态变化；removed = relay 已把它从内存删了（终态且发送方已取走结果）。
// 消息只在 relay 内存里（第 11 节已拍板：不落盘、不留审计），所以「消失」是常态，不是出错。
//
// 旧 relay 不认 list_session_messages（被当成未登记消息丢弃）：没收到过 session_messages 就
// loaded === false，界面据此不显示消息入口（LESSONS_LEARNED「新前端配旧后端点了没反应」）。

import { sessionKey } from './session-key';
import { t } from './i18n';

/** 列表一次拉多少条：relay 的上限（agent-messaging.js BROWSER_LIST_MAX）。 */
export const LIST_LIMIT = 500;

/**
 * 浏览器发给 relay 的消息类请求（会话间消息、agent 的提问）：越权时 relay 回带 sessionId 的 pty_error，
 * 不是终端出错，不能走「无权即关 tab」。
 */
export const MESSAGING_REQUEST_TYPES = new Set([
  'list_session_messages', 'mark_messages_seen', 'list_session_questions', 'answer_session_question',
]);

/**
 * agent 向人提的问题（relay 的 agent-questions.js）：session_questions 是全量，session_question 是单条变化
 * （removed = 答了 / 撤了 / 过期了）。返回新的 Map（id → question）；没变化时返回原对象。
 */
export function applyQuestionEvent(questions, msg) {
  if (msg.type === 'session_questions') return new Map((msg.questions || []).map(q => [q.id, q]));
  const q = msg.question;
  if (!q?.id) return questions;
  const next = new Map(questions);
  if (msg.removed || q.status !== 'open') next.delete(q.id);
  else next.set(q.id, q);
  return next;
}

/** 问题按提问先后排（先问的在上）。 */
export function sortedQuestions(questions) {
  return [...questions.values()].sort((a, b) => a.createdAt - b.createdAt);
}

export const PENDING_STATUSES = new Set(['queued', 'delivering']);
export const FAILED_STATUSES = new Set(['undeliverable', 'expired', 'unknown']);

export const EMPTY_MESSAGE_STATE = Object.freeze({
  loaded: false,
  byId: new Map(),
  hasMore: false,
  serverUnread: new Map(),   // sessionKey → count（最近一页列表里 relay 算的）
});

const keyOf = (ref) => sessionKey(ref.machineId, ref.sessionId);

/** 消息 m 是否与这个会话有关（发出或收到）。 */
export function involves(m, machineId, sessionId) {
  return (m.from && m.from.machineId === machineId && m.from.sessionId === sessionId)
    || (m.to.machineId === machineId && m.to.sessionId === sessionId);
}

function isMessage(m) {
  return !!m && typeof m.id === 'string' && m.to
    && (m.from === null || (m.from && typeof m.from.machineId === 'string' && typeof m.from.sessionId === 'string'))
    && typeof m.to.machineId === 'string' && typeof m.to.sessionId === 'string';
}

function unreadMap(list) {
  const map = new Map();
  for (const u of Array.isArray(list) ? list : []) {
    if (u && typeof u.machineId === 'string' && typeof u.sessionId === 'string' && u.count > 0) {
      map.set(sessionKey(u.machineId, u.sessionId), u.count);
    }
  }
  return map;
}

/**
 * 把 relay 推来的一条消息归并进状态。不认识的类型原样返回同一个对象（调用方据此不触发重渲染）。
 * @param {typeof EMPTY_MESSAGE_STATE} state
 * @param {object} msg session_messages | session_message
 */
export function applyMessageEvent(state, msg) {
  if (msg?.type === 'session_messages') {
    const incoming = (Array.isArray(msg.messages) ? msg.messages : []).filter(isMessage);
    const scoped = typeof msg.machineId === 'string' && typeof msg.sessionId === 'string';
    if (!scoped) {
      return {
        loaded: true,
        byId: new Map(incoming.map(m => [m.id, m])),
        hasMore: !!msg.hasMore,
        serverUnread: unreadMap(msg.unread),
      };
    }
    // 只列了一个会话：换掉与它有关的那部分，别的会话的消息和未读数不动
    const byId = new Map();
    for (const [id, m] of state.byId) if (!involves(m, msg.machineId, msg.sessionId)) byId.set(id, m);
    for (const m of incoming) byId.set(m.id, m);
    const serverUnread = new Map(state.serverUnread);
    const k = sessionKey(msg.machineId, msg.sessionId);
    const fresh = unreadMap(msg.unread).get(k);
    if (fresh) serverUnread.set(k, fresh); else serverUnread.delete(k);
    return { ...state, loaded: true, byId, serverUnread };
  }
  if (msg?.type === 'session_message') {
    if (!isMessage(msg.message)) return state;
    const { id } = msg.message;
    if (msg.removed) {
      if (!state.byId.has(id)) return state;
      const byId = new Map(state.byId);
      byId.delete(id);
      return { ...state, byId };
    }
    const byId = new Map(state.byId);
    byId.set(id, msg.message);
    return { ...state, byId };
  }
  return state;
}

/** 全部消息，按创建先后（同一毫秒按 id 稳定排序）。 */
export function sortedMessages(state) {
  return [...state.byId.values()].sort((a, b) => (a.createdAt - b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** 一条消息是否「已送达、等回复」。 */
export function isAwaitingReply(m) {
  return m.status === 'delivered' && !!m.expectReply && !m.replyId;
}

/**
 * 线程的概括状态，按要紧程度：有失败的 > 有排队的 > 等回复 > 已回复 > 已送达。
 * 失败的全是「24 小时没送达」时叫已过期（与投递失败分开，原因不同）。
 * @returns {'failed'|'expired'|'pending'|'awaiting'|'replied'|'delivered'}
 */
export function threadState(messages) {
  const failed = messages.filter(m => FAILED_STATUSES.has(m.status));
  if (failed.length) return failed.every(m => m.status === 'expired') ? 'expired' : 'failed';
  if (messages.some(m => PENDING_STATUSES.has(m.status))) return 'pending';
  if (messages.some(isAwaitingReply)) return 'awaiting';
  if (messages.some(m => m.status === 'replied' || m.replyTo)) return 'replied';
  return 'delivered';
}

/**
 * 按 threadId 分线程。线程按最后一条的时间倒序；线程内按时间正序（对话气泡的顺序）。
 * from / to 取线程第一条（谁先找的谁）。
 */
export function groupThreads(messages) {
  const map = new Map();
  for (const m of messages) {
    const tid = m.threadId || m.id;
    if (!map.has(tid)) map.set(tid, []);
    map.get(tid).push(m);
  }
  const threads = [];
  for (const [threadId, list] of map) {
    list.sort((a, b) => a.createdAt - b.createdAt);
    const first = list[0];
    const last = list[list.length - 1];
    threads.push({
      threadId, messages: list, first, last,
      from: first.from, to: first.to,
      lastAt: last.createdAt, state: threadState(list),
    });
  }
  return threads.sort((a, b) => b.lastAt - a.lastAt);
}

/**
 * 面板顶部的筛选。
 * @param {ReturnType<typeof groupThreads>} threads
 * @param {{ session?: {machineId:string, sessionId:string}|null, kind?: 'all'|'awaiting'|'failed' }} filter
 */
export function filterThreads(threads, { session = null, kind = 'all' } = {}) {
  return threads.filter((t) => {
    if (session && !t.messages.some(m => involves(m, session.machineId, session.sessionId))) return false;
    if (kind === 'awaiting') return t.messages.some(isAwaitingReply);
    if (kind === 'failed') return t.state === 'failed' || t.state === 'expired';
    return true;
  });
}

/**
 * 每个会话行上的徽标数据。
 * @param {object[]} messages
 * @param {(machineId: string, sessionId: string) => boolean} canSee
 *        这个会话在不在当前用户的会话列表里。消息「发送或接收会话任一可见」就会下发，
 *        自己的 agent 发给别人会话的消息也在列表里 —— 那条的接收会话不归自己，不能算进未读。
 * @param {Map<string, number>} [serverUnread] relay 算的未读数；列表被截断（hasMore）时本地数不全，取两者大的
 * @returns {Map<string, {unread:number, awaiting:boolean, queued:number, queuedReasons:string[]}>} sessionKey → 徽标
 */
export function sessionBadges(messages, canSee, serverUnread = null, previous = new Map()) {
  const badges = new Map();
  const badge = (ref) => {
    const k = keyOf(ref);
    if (!badges.has(k)) badges.set(k, { unread: 0, awaiting: false, queued: 0, queuedReasons: [] });
    return badges.get(k);
  };
  for (const m of messages) {
    const toVisible = canSee(m.to.machineId, m.to.sessionId);
    if (toVisible && !m.seen) badge(m.to).unread += 1;
    if (isAwaitingReply(m)) {
      if (toVisible) badge(m.to).awaiting = true;
      if (m.from && canSee(m.from.machineId, m.from.sessionId)) badge(m.from).awaiting = true;
    }
    if (toVisible && PENDING_STATUSES.has(m.status)) {
      const b = badge(m.to);
      b.queued += 1;
      const why = describeReason(m.reason);
      if (why && !b.queuedReasons.includes(why)) b.queuedReasons.push(why);
    }
  }
  if (serverUnread) {
    for (const [k, count] of serverUnread) {
      const b = badges.get(k) || { unread: 0, awaiting: false, queued: 0, queuedReasons: [] };
      if (count > b.unread) { b.unread = count; badges.set(k, b); }
    }
  }
  for (const [key, next] of badges) {
    const old = previous.get(key);
    if (old && old.unread === next.unread && old.awaiting === next.awaiting && old.queued === next.queued
      && old.queuedReasons.length === next.queuedReasons.length
      && old.queuedReasons.every((reason, i) => reason === next.queuedReasons[i])) badges.set(key, old);
  }
  return badges;
}

/** 线程里有没有没看过、且是发给自己会话的消息（线程行首的小圆点）。 */
export function hasUnseen(thread, canSee) {
  return thread.messages.some(m => !m.seen && canSee(m.to.machineId, m.to.sessionId));
}

/** 所有会话的未读总数（顶栏 / 侧栏入口上的数字）。 */
export function totalUnread(badges) {
  let n = 0;
  for (const b of badges.values()) n += b.unread;
  return n;
}

/**
 * 看过这些消息后要发的 mark_messages_seen：每个「接收会话可见、还没看过」的会话一条，
 * 只确认线程里实际展示过的消息。
 * @returns {{machineId:string, sessionId:string, messageIds:string[]}[]}
 */
export function readReceipts(messages, canSee) {
  const map = new Map();
  for (const m of messages) {
    if (m.seen || !canSee(m.to.machineId, m.to.sessionId)) continue;
    const k = keyOf(m.to);
    if (!map.has(k)) map.set(k, { ...m.to, messageIds: [] });
    map.get(k).messageIds.push(m.id);
  }
  return [...map.values()];
}

export function senderLabel(message, sessionLabel) {
  return message.from ? sessionLabel(message.from) : message.fromUser || t('messages.systemSender');
}

// ── 人话 ──────────────────────────────────────────────────────
// 表里存的是词条键，取词在调用那一刻（界面语言随时可能切换）。

const STATUS_LABEL_KEYS = {
  queued: 'messages.statusQueued',
  delivering: 'messages.statusDelivering',
  delivered: 'messages.statusDelivered',
  replied: 'messages.statusReplied',
  undeliverable: 'messages.statusUndeliverable',
  expired: 'messages.statusExpired',
  unknown: 'messages.statusUnknown',
};

const THREAD_STATE_LABEL_KEYS = {
  failed: 'messages.threadFailed',
  expired: 'messages.threadExpired',
  pending: 'messages.threadPending',
  awaiting: 'messages.threadAwaiting',
  replied: 'messages.threadReplied',
  delivered: 'messages.threadDelivered',
};

// reason 来自 relay（agent-messaging.js）与开发机投递器（lib/messaging/delivery.js 的门控）
const REASON_KEYS = {
  target_running: 'messages.reasonTargetRunning',
  target_busy: 'messages.reasonTargetBusy',
  target_waiting: 'messages.reasonTargetWaiting',
  target_unknown: 'messages.reasonTargetUnknown',
  no_hook: 'messages.reasonNoHook',
  human_typing: 'messages.reasonHumanTyping',
  relay_unavailable: 'messages.reasonRelayUnavailable',
  paste_failed: 'messages.reasonPasteFailed',
  target_offline: 'messages.reasonTargetOffline',
  not_agent: 'messages.reasonNotAgent',
  session_gone: 'messages.reasonSessionGone',
  delivery_failed: 'messages.reasonDeliveryFailed',
  unsupported_daemon: 'messages.reasonUnsupportedDaemon',
  no_receipt: 'messages.reasonNoReceipt',
  target_queue_full: 'messages.reasonTargetQueueFull',
};

export function statusLabel(status) {
  const key = STATUS_LABEL_KEYS[status];
  if (key) return t(key);
  return status || t('common.unknown');
}

/** 线程概括状态的标签；不认识的状态原样显示。 */
export function threadStateLabel(state) {
  const key = THREAD_STATE_LABEL_KEYS[state];
  return key ? t(key) : state;
}

/** reason 的人话；不认识的原样显示（新增的原因码不该被吞掉）。 */
export function describeReason(reason) {
  if (!reason) return '';
  const key = REASON_KEYS[reason];
  return key ? t(key) : reason;
}

/** 一条消息的状态说明：有原因说原因，否则说状态（「已送达 · 等回复」这类）。 */
export function describeStatus(m) {
  if (m.reason) return describeReason(m.reason);
  if (m.status === 'expired') return t('messages.describeExpired');
  if (isAwaitingReply(m)) return t('messages.describeAwaitingReply');
  return statusLabel(m.status);
}

/** 状态的语气（界面据此选颜色）：failed 标红、pending 灰、其余正常。 */
export function statusTone(status) {
  if (FAILED_STATUSES.has(status)) return 'failed';
  if (PENDING_STATUSES.has(status)) return 'pending';
  return 'ok';
}
