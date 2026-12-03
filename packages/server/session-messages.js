// packages/server/session-messages.js
// 会话间消息的收件箱台账（docs/session-messaging.md 第 11 节已拍板：**只存内存，不落盘、不建审计表**）。
//
// 生命周期：
//   - 消息到终态（已回复 / 投递失败 / 已过期 / 状态未知 / 已被收件方读过且无需回复），并且发送方已经取走结果
//     （wait 拿到了、inbox 读到了它的回复、send 当场就拿到了失败）后立即删除；
//   - 兜底：每条在内存里最多留 24 小时（到点仍未终结的记为 expired 再删），每个会话最多 200 条（超出丢最旧的）。
//   - relay 重启后未送达的消息丢失，发送方 wait 拿到 unknown —— 可接受（用户原话「不用保留，让 agent 自己看就行」）。
//
// 索引按会话分桶，键用 \0 分隔（LESSONS_LEARNED 2026-11-16：冒号拼接的键会两两相撞）。
// 一条消息同时挂在发送会话和接收会话两个桶里；「每会话 200 条」按桶计。
// 人发起的消息（任务派活，docs/agent-tasks.md 2.5 节）没有发送会话：from = null、fromUser = 用户名，只挂接收桶。
const { randomBytes } = require('node:crypto');

const MAX_AGE_MS = 24 * 3600_000;
const PER_SESSION_LIMIT = 200;

/** 终态：不会再变的状态。delivered 只有在「无需回复且收件方已读」时才算终态（见 isTerminal）。 */
const FINAL_STATUSES = new Set(['replied', 'undeliverable', 'expired', 'unknown']);
/** 对发送方来说「失败」的终态（wait 据此返回 failed）。 */
const FAILED_STATUSES = new Set(['undeliverable', 'expired', 'unknown']);
/** 还在路上的状态：目标机重连时 queued 的重新下发；delivering 的不重发（至多一次）。 */
const PENDING_STATUSES = new Set(['queued', 'delivering']);

function sessionKey(machineId, sessionId) {
  return `${machineId}\0${sessionId}`;
}

function newId(prefix) {
  return `${prefix}_${randomBytes(6).toString('base64url')}`;
}

function sameSession(a, machineId, sessionId) {
  return a.machineId === machineId && a.sessionId === sessionId;
}

function isTerminal(m) {
  if (FINAL_STATUSES.has(m.status)) return true;
  return m.status === 'delivered' && !m.expectReply && m.readAt != null;
}

/**
 * @param {{ now?: () => number, maxAgeMs?: number, perSessionLimit?: number }} opts
 */
function createMessageStore({ now = Date.now, maxAgeMs = MAX_AGE_MS, perSessionLimit = PER_SESSION_LIMIT } = {}) {
  const messages = new Map();          // id → message（插入顺序 = 创建顺序）
  const buckets = new Map();           // sessionKey → Set<id>

  /** 消息挂在哪些会话桶里：发送会话（有的话）与接收会话。 */
  const ends = (m) => (m.from ? [m.from, m.to] : [m.to]);

  function index(m) {
    for (const s of ends(m)) {
      const k = sessionKey(s.machineId, s.sessionId);
      if (!buckets.has(k)) buckets.set(k, new Set());
      buckets.get(k).add(m.id);
    }
  }

  function unindex(m) {
    for (const s of ends(m)) {
      const k = sessionKey(s.machineId, s.sessionId);
      const set = buckets.get(k);
      if (!set) continue;
      set.delete(m.id);
      if (!set.size) buckets.delete(k);
    }
  }

  /** 超出每会话上限时丢最旧的，返回被丢掉的消息（调用方要通知目标机撤回排队中的那些）。 */
  function enforceLimit(machineId, sessionId) {
    const set = buckets.get(sessionKey(machineId, sessionId));
    const evicted = [];
    while (set && set.size > perSessionLimit) {
      const oldest = messages.get(set.values().next().value);
      remove(oldest.id);
      evicted.push(oldest);
    }
    return evicted;
  }

  function remove(id) {
    const m = messages.get(id);
    if (!m) return null;
    messages.delete(id);
    unindex(m);
    return m;
  }

  return {
    /**
     * 新建一条消息。fields: from（可为 null）, fromUser?, to, principal, text, replyTo, hop, threadId, expectReply,
     * auto, status, reason, via, collected, taskId?, taskKind?, questionId?；id 给了就用它（任务派活跨 relay 重启用同一 id 重建），
     * 该 id 已在台账里时不新建、原样返回。
     * @returns {{ message: object, evicted: object[] }}
     */
    add(fields) {
      if (fields.id && messages.has(fields.id)) return { message: messages.get(fields.id), evicted: [] };
      const t = now();
      const id = fields.id || newId('m');
      const m = {
        id,
        threadId: fields.threadId || newId('t'),
        from: fields.from ? { machineId: fields.from.machineId, sessionId: fields.from.sessionId } : null,
        fromUser: fields.fromUser || null,
        to: { machineId: fields.to.machineId, sessionId: fields.to.sessionId },
        principal: fields.principal,
        text: fields.text,
        replyTo: fields.replyTo || null,
        hop: fields.hop || 0,
        createdAt: t,
        status: fields.status || 'queued',
        statusAt: t,
        via: fields.via || null,
        reason: fields.reason || null,
        auto: !!fields.auto,
        expectReply: fields.expectReply !== false,
        replyId: null,
        readAt: fields.readAt ?? null,      // 收件方（agent）读到它的时刻：粘贴进窗格或 inbox 读取
        collected: !!fields.collected,      // 发送方已取走终态结果
        seenBy: new Set(fields.seenBy),     // 在页面上写过或看过它的 dashboard 用户（未读数用）
        taskId: fields.taskId || null,      // 任务派活：所属任务号与动作（assign / handoff / review / changes）
        taskKind: fields.taskKind || null,
        questionId: fields.questionId || null,   // 人对 agent 提问（agent-questions.js）的回答
        ...(fields.workerLaunchId && { workerLaunchId: fields.workerLaunchId }),
      };
      messages.set(id, m);
      index(m);
      const evicted = [
        ...(m.from ? enforceLimit(m.from.machineId, m.from.sessionId) : []),
        ...enforceLimit(m.to.machineId, m.to.sessionId),
      ];
      return { message: m, evicted };
    },

    get: (id) => messages.get(id) || null,
    remove,
    size: () => messages.size,
    all: () => [...messages.values()],

    /** 改状态（或其他字段）。状态真的变了才更新 statusAt。返回是否有变化。 */
    update(id, patch) {
      const m = messages.get(id);
      if (!m) return false;
      let changed = false;
      for (const [k, v] of Object.entries(patch)) {
        if (m[k] === v) continue;
        m[k] = v;
        changed = true;
        if (k === 'status') m.statusAt = now();
      }
      return changed;
    },

    /** 某个会话收发过的全部消息（按创建顺序）。 */
    forSession(machineId, sessionId) {
      const set = buckets.get(sessionKey(machineId, sessionId));
      return set ? [...set].map(id => messages.get(id)) : [];
    },

    /** 发给某个会话的消息。 */
    to(machineId, sessionId) {
      return this.forSession(machineId, sessionId).filter(m => sameSession(m.to, machineId, sessionId));
    },

    /** 发往某台机器、还在排队的（目标机重连后重新下发）。 */
    queuedFor(machineId) {
      return [...messages.values()].filter(m => m.to.machineId === machineId && m.status === 'queued');
    },

    /** 会话改名（真改 zmx 名 → sessionId 变了）：消息跟到新 id。 */
    renameSession(machineId, oldId, newId) {
      return this.moveSession(machineId, oldId, machineId, newId);
    },

    /** 会话搬到了另一处（改名，或对话迁移到别的机器，docs/agent-tasks.md 5.2 ⑨）：消息两端的引用跟过去。 */
    moveSession(fromMachine, fromId, toMachine, toId) {
      const set = buckets.get(sessionKey(fromMachine, fromId));
      if (!set || (fromMachine === toMachine && fromId === toId)) return [];
      const moved = [...set].map(id => messages.get(id));
      for (const m of moved) {
        unindex(m);
        for (const s of ends(m)) {
          if (sameSession(s, fromMachine, fromId)) { s.machineId = toMachine; s.sessionId = toId; }
        }
        index(m);
      }
      return moved;
    },

    /** 终态且发送方已取走结果的消息：删掉并返回。 */
    collectGarbage() {
      const removed = [];
      for (const m of [...messages.values()]) {
        if (isTerminal(m) && m.collected) removed.push(remove(m.id));
      }
      return removed;
    },

    /**
     * 兜底清理：超过 maxAgeMs 的一律删除。删除前还没终结的先记为 expired（调用方据此通知目标机撤回、推送状态）。
     * @returns {{ expired: object[], removed: object[] }}
     */
    sweep() {
      const t = now();
      const expired = [];
      const removed = [];
      for (const m of [...messages.values()]) {
        if (t - m.createdAt <= maxAgeMs) continue;
        if (!isTerminal(m)) {
          m.status = 'expired';
          m.statusAt = t;
          expired.push(m);
        }
        removed.push(remove(m.id));
      }
      return { expired, removed };
    },
  };
}

module.exports = {
  createMessageStore, isTerminal, sessionKey, newId,
  FINAL_STATUSES, FAILED_STATUSES, PENDING_STATUSES, MAX_AGE_MS, PER_SESSION_LIMIT,
};
