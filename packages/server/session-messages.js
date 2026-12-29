// packages/server/session-messages.js
// 会话间消息的台账（docs/session-messaging.md 第 11 节已拍板：**只存内存，不落盘、不建审计表**）。
//
// 生命周期：
//   - 到终态（已回复 / 投递失败 / 已过期 / 状态未知 / 送到了的回信和人发的消息）立即删除；送到了、对方还可能回复的留着；
//   - 兜底：每条在内存里最多留 24 小时（到点仍未终结的记为 expired 再删），每个会话最多 200 条（超出丢最旧的）。
//   - relay 重启后未送达的消息丢失 —— 可接受（用户原话「不用保留，让 agent 自己看就行」）。
//
// 索引按会话分桶，键用 \0 分隔（LESSONS_LEARNED 2026-11-16：冒号拼接的键会两两相撞）。
// 一条消息同时挂在发送会话和接收会话两个桶里；「每会话 200 条」按桶计。
// 人从网页发的消息没有发送会话：from = null、fromUser = 用户名，只挂接收桶。
const { randomBytes } = require('node:crypto');

const MAX_AGE_MS = 24 * 3600_000;
const PER_SESSION_LIMIT = 200;

/** 终态：不会再变的状态。delivered 之后还可能被回复；回信和人从网页发的不会，送到就算终态（见 isTerminal）。 */
const FINAL_STATUSES = new Set(['replied', 'undeliverable', 'expired', 'unknown']);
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
  return m.status === 'delivered' && (!!m.replyTo || !m.from);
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
     * 新建一条消息。fields: id?, from（可为 null）, fromUser?, to, principal, text, replyTo, quote?, hop, threadId, expectReply,
     * auto, status, reason, via
     * @returns {{ message: object, evicted: object[] }}
     */
    add(fields) {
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
        quote: fields.quote,                // 回信：原消息的开头
        hop: fields.hop || 0,
        createdAt: t,
        status: fields.status || 'queued',
        statusAt: t,
        via: fields.via || null,
        reason: fields.reason || null,
        auto: !!fields.auto,
        expectReply: fields.expectReply !== false,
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

    /** 会话搬到了另一处（改名，或对话迁移到别的机器，docs/machine-load-and-migration.md 5.2 ⑨）：消息两端的引用跟过去。 */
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

    /** 到终态的消息：删掉并返回。 */
    collectGarbage() {
      const removed = [];
      for (const m of [...messages.values()]) {
        if (isTerminal(m)) removed.push(remove(m.id));
      }
      return removed;
    },

    /**
     * 兜底清理：超过 maxAgeMs 的一律删除。删除前还没终结的先记为 expired（调用方据此通知目标机撤回）。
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
  FINAL_STATUSES, PENDING_STATUSES, MAX_AGE_MS, PER_SESSION_LIMIT,
};
