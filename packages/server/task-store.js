// packages/server/task-store.js
// 任务看板的台账（docs/agent-tasks.md 2.1、2.3、2.4 节；第 11 节已拍板：落盘到 relay 数据目录的 tasks.jsonl）。
//
// 读写模型同 session-pins.js：读全在内存里同步完成，写时同步更新内存并追加一行日志（append-log.js）。
// 没给文件时（单元测试、未 init 的 relay）只用内存。
//
// 日志记录（每次变更恰好一行，崩溃时要么整条生效、要么整条丢弃）：
//   { op: 'meta', seq }                         下一个任务号（压实快照的首行；任务号不复用）
//   { op: 'new', task }                         新任务（含 events）
//   { op: 'upd', id, set, ev?, rl? }            字段变更 + 追加事件；rl = 第一条事件替换最后一条（合并 note）
//   { op: 'del', id }                           删除（过期清理）
//   { op: 'worker', machineId, sessionId, on }  「接活」标记
//
// 这里只管存取、保留期与限额；状态机、判权、派活在 agent-tasks.js。
const { createAppendLog } = require('./append-log');
const { AgentError } = require('./agent-identity');
const { randomUUID } = require('node:crypto');

const STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'canceled'];
const TERMINAL = new Set(['done', 'canceled']);
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const MAX_TITLE = 200;
const MAX_TEXT = 8000;
const MAX_EVENTS = 200;
const RETENTION_MS = 30 * 24 * 3600_000;
const OPEN_LIMIT = 500;                 // 每个用户未结束的任务上限
const COMPACT_LINES = 20_000;
const CREATE_RATE = 30;                 // 每个会话每小时最多建这么多任务
const CREATE_WINDOW_MS = 3600_000;
const NOTE_MERGE_MS = 10_000;           // 同一 actor 10 秒内的 note 合并成一条

const workerKey = (machineId, sessionId) => `${machineId}\0${sessionId}`;

/**
 * 摘要：去掉 events，保留 lastEvent。agent 也收它：项目文件夹与记下的会话名不在里面，只由 task-project.mts 补给浏览器。
 */
function summary(task) {
  const { events, pendingAssignment, summaryDelivery, localOnlyMachine, projectScope,
    folderId, assigneeTitle, creatorTitle, handedBy, ...rest } = task;
  return { ...rest, lastEvent: events.length ? { ...events[events.length - 1] } : null };
}

/** 完整任务；eventLimit 给了就只带最近几条事件。 */
function full(task, { eventLimit = null } = {}) {
  const events = eventLimit == null ? task.events : task.events.slice(-eventLimit);
  return { ...summary(task), events: events.map(e => ({ ...e })) };
}

function clip(text, max = MAX_TEXT) {
  return typeof text === 'string' ? text.slice(0, max) : text;
}

/**
 * @param {{ file?: string|null, now?: () => number, retentionMs?: number, maxEvents?: number,
 *           openLimit?: number, compactLines?: number }} opts
 */
function createTaskStore({
  file = null, now = Date.now, retentionMs = RETENTION_MS, maxEvents = MAX_EVENTS,
  openLimit = OPEN_LIMIT, compactLines = COMPACT_LINES,
} = {}) {
  const tasks = new Map();              // id → task（插入顺序 = 创建顺序）
  const workers = new Map();            // workerKey → { machineId, sessionId }
  const createRates = new Map();        // 会话键 → 时间戳[]（只在内存，重启清零无妨）
  let seq = 1;
  let log = file ? createAppendLog({ file }) : null;

  function isExpired(t, at = now()) {
    return TERMINAL.has(t.status) && at - (t.doneAt ?? t.updatedAt) > retentionMs;
  }

  function pushEvents(task, events, replaceLast) {
    for (let i = 0; i < events.length; i++) {
      if (i === 0 && replaceLast && task.events.length) task.events[task.events.length - 1] = events[0];
      else task.events.push(events[i]);
    }
    if (task.events.length > maxEvents) task.events.splice(0, task.events.length - maxEvents);
  }

  function bumpSeq(id) {
    const n = Number(String(id).replace(/^T-/, ''));
    if (Number.isInteger(n) && n >= seq) seq = n + 1;
  }

  /** 把一条日志记录应用到内存（重放与写入共用这一处，二者不会各写各的）。 */
  function apply(r) {
    if (!r || typeof r !== 'object') return;
    if (r.op === 'meta' && Number.isInteger(r.seq)) seq = Math.max(seq, r.seq);
    else if (r.op === 'batch') {
      for (const task of r.tasks) apply({ op: 'new', task });
    } else if (r.op === 'new' && r.task?.id) {
      const events = Array.isArray(r.task.events) ? r.task.events : [];
      tasks.set(r.task.id, { parentId: null, blockedBy: [], pendingAssignment: null,
        latestReport: events.findLast(e => e.kind === 'report')?.text ?? null, ...r.task, events,
        progress: { done: 0, total: 0 } });
      bumpSeq(r.task.id);
    } else if (r.op === 'upd') {
      const t = tasks.get(r.id);
      if (!t) return;
      Object.assign(t, r.set || {});
      pushEvents(t, Array.isArray(r.ev) ? r.ev : [], !!r.rl);
      const report = r.ev?.findLast(e => e.kind === 'report');
      if (report) t.latestReport = report.text;
    } else if (r.op === 'del') tasks.delete(r.id);
    else if (r.op === 'worker' && typeof r.machineId === 'string' && typeof r.sessionId === 'string') {
      const k = workerKey(r.machineId, r.sessionId);
      if (r.on) workers.set(k, { machineId: r.machineId, sessionId: r.sessionId, generation: r.generation ?? 'initial' });
      else workers.delete(k);
    }
  }

  function write(r) {
    if (log) {
      try {
        const live = tasks.size + workers.size + 1;
        if (log.lineCount() > compactLines && log.lineCount() > live * 2) compact();
        log.append(r);
      } catch (err) {
        throw new AgentError('save_failed', `任务日志写入失败（${err.code}）`, undefined, { params: { detail: err.code } });
      }
    }
    apply(r);
  }

  function snapshot() {
    return [
      { op: 'meta', seq },
      ...[...tasks.values()].map(task => ({ op: 'new', task })),
      ...[...workers.values()].map(w => ({ op: 'worker', ...w, on: true })),
    ];
  }

  function compact() {
    if (log) log.compact(snapshot());
  }

  function refreshProgress(id) {
    const parent = tasks.get(id);
    if (!parent) return;
    const children = [...tasks.values()].filter(t => t.parentId === id);
    parent.progress = { done: children.filter(t => t.status === 'done').length, total: children.length };
  }

  // Keep complete graph components while any member is inside its retention window.
  function expiredIds() {
    const edges = new Map([...tasks.keys()].map(id => [id, []]));
    for (const t of tasks.values()) {
      for (const ref of [t.parentId, ...t.blockedBy]) {
        if (!edges.has(ref)) continue;
        edges.get(t.id).push(ref);
        edges.get(ref).push(t.id);
      }
    }
    const keep = new Set();
    const queue = [...tasks.values()].filter(t => !isExpired(t)).map(t => t.id);
    while (queue.length) {
      const id = queue.pop();
      if (keep.has(id)) continue;
      keep.add(id);
      queue.push(...edges.get(id));
    }
    return [...tasks.keys()].filter(id => !keep.has(id));
  }

  function draft(id, fields, event) {
    const t = now();
    return {
      id, owner: fields.owner, title: clip(fields.title, MAX_TITLE), body: clip(fields.body || ''), doc: fields.doc ?? null,
      status: fields.status ?? 'todo', priority: PRIORITIES.includes(fields.priority) ? fields.priority : 'P2',
      createdBy: fields.createdBy, assignee: fields.assignee ?? null, reviewer: fields.reviewer ?? null,
      requirements: fields.requirements || {}, auto: !!fields.auto, dispatch: null, result: null,
      parentId: fields.parentId ?? null, blockedBy: fields.blockedBy ?? [],
      localOnlyMachine: fields.localOnlyMachine ?? null, projectScope: fields.projectScope ?? null,
      folderId: fields.folderId ?? null, creatorTitle: fields.creatorTitle ?? null,
      assigneeTitle: fields.assigneeTitle ?? null, handedBy: fields.handedBy ?? null,
      pendingAssignment: fields.pendingAssignment ?? null, latestReport: null,
      version: 1, createdAt: t, updatedAt: t, claimedAt: fields.status === 'in_progress' ? t : null, doneAt: null, statusSince: t,
      events: [{ at: t, ...event }],
    };
  }

  return {
    /**
     * 从日志重放。启动时 await（index.js 的启动链，listen 之前）。
     * 过期的 done / canceled 直接丢掉；日志里过半是废行（被覆盖的变更、已删除、已过期）就压实一次。
     */
    load() {
      tasks.clear();
      workers.clear();
      seq = 1;
      if (!log) return { tasks: 0, workers: 0, skipped: 0, truncatedBytes: 0, purged: 0, compacted: false };
      const { records, skipped, truncatedBytes } = log.replay();
      for (const r of records) apply(r);
      const expired = expiredIds();
      const purged = expired.length;
      for (const id of expired) tasks.delete(id);
      for (const id of new Set([...tasks.values()].map(t => t.parentId))) refreshProgress(id);
      const live = tasks.size + workers.size + 1;
      const oldFormat = records.some(r => r.op === 'new' && r.task && !Object.hasOwn(r.task, 'parentId'));
      let compacted = oldFormat || log.lineCount() > live * 2 || log.lineCount() > compactLines || purged > 0;
      try {
        if (compacted) compact();
      } catch (error) {
        // 磁盘满时压实写不出新文件。旧日志原样还在、下次启动会重放出同样的结果，不能因此起不来
        console.error('[relay] tasks.jsonl 压实失败，沿用原文件:', error);
        compacted = false;
      }
      return { tasks: tasks.size, workers: workers.size, skipped, truncatedBytes, purged, compacted };
    },

    /** 换一个日志文件（index.js 在拿到数据目录后调用）。 */
    attachFile(path) {
      log?.close();
      log = createAppendLog({ file: path });
    },

    get: (id) => (typeof id === 'string' && tasks.get(id)) || null,
    all: () => [...tasks.values()],
    nextId: (offset = 0) => `T-${seq + offset}`,
    children: id => [...tasks.values()].filter(t => t.parentId === id),
    size: () => tasks.size,

    /** 这个用户未结束的任务数（上限 openLimit）。 */
    openCount(owner) {
      let n = 0;
      for (const t of tasks.values()) if (t.owner === owner && !TERMINAL.has(t.status)) n++;
      return n;
    },

    openLimit,

    /**
     * 新建任务。fields 已由调用方校验；返回任务对象。
     * @param {object} fields owner, title, body, priority, createdBy, reviewer, requirements, auto
     * @param {object} event  创建事件 { actor, kind: 'created', text? }
     */
    create(fields, event) {
      const id = `T-${seq}`;
      const task = draft(id, fields, event);
      write({ op: 'new', task });            // 重放时由任务号推回 seq；删除后的号靠压实快照里的 meta 保住
      refreshProgress(task.parentId);
      return tasks.get(id);
    },

    createBatch(fields, event) {
      const batch = fields.map((f, i) => draft(`T-${seq + i}`, f, event));
      write({ op: 'batch', tasks: batch });
      for (const parentId of new Set(batch.map(t => t.parentId))) refreshProgress(parentId);
      return batch.map(t => tasks.get(t.id));
    },

    setSummaryDelivery(task, delivery) {
      write({ op: 'upd', id: task.id, set: { summaryDelivery: delivery } });
    },

    /**
     * 改字段 + 追加事件（一行日志）。version 加一；status 变了更新 statusSince，进终态记 doneAt、离开终态清掉。
     * events 里 kind 为 note 的，若与最后一条是同一 actor 的 note 且在 10 秒内，合并进那一条（设计 2.4 节限流）。
     * @returns 更新后的任务
     */
    update(task, patch = {}, events = []) {
      const t = now();
      const prevParent = task.parentId;
      const set = { ...patch, version: task.version + 1, updatedAt: t };
      if (patch.status !== undefined && patch.status !== task.status) {
        set.statusSince = t;
        if (TERMINAL.has(patch.status)) set.doneAt = t;
        else if (TERMINAL.has(task.status)) set.doneAt = null;
      }
      for (const k of ['body', 'result']) if (typeof set[k] === 'string') set[k] = clip(set[k]);
      if (typeof set.title === 'string') set.title = clip(set.title, MAX_TITLE);
      const ev = events.map(e => ({ at: t, ...e, ...(typeof e.text === 'string' ? { text: clip(e.text) } : {}) }));
      let rl = false;
      const last = task.events[task.events.length - 1];
      if (ev.length === 1 && ev[0].kind === 'note' && last?.kind === 'note' && last.actor === ev[0].actor
        && t - last.at < NOTE_MERGE_MS && typeof ev[0].text === 'string' && typeof last.text === 'string') {
        const combined = `${last.text}\n${ev[0].text}`;
        if (combined.length <= MAX_TEXT) {
          ev[0] = { ...last, text: combined };
          rl = true;
        }
      }
      write({ op: 'upd', id: task.id, set, ...(ev.length ? { ev } : {}), ...(rl ? { rl: 1 } : {}) });
      if (patch.status || patch.parentId !== undefined) {
        refreshProgress(task.parentId);
        if (prevParent !== task.parentId) refreshProgress(prevParent);
      }
      return tasks.get(task.id);
    },

    remove(id) {
      if (!tasks.has(id)) return false;
      write({ op: 'del', id });
      return true;
    },

    /** done / canceled 超过保留期的删除；返回被删的 { id, owner }。 */
    purgeExpired() {
      const removed = [];
      for (const id of expiredIds()) {
        const task = tasks.get(id);
        removed.push({ id: task.id, owner: task.owner });
        write({ op: 'del', id: task.id });
      }
      return removed;
    },

    // ── 「接活」标记 ───────────────────────────────────────────

    isWorker: (machineId, sessionId) => workers.has(workerKey(machineId, sessionId)),
    workers: () => [...workers.values()].map(({ machineId, sessionId }) => ({ machineId, sessionId })),
    workerGeneration: (machineId, sessionId) => workers.get(workerKey(machineId, sessionId))?.generation ?? null,

    /** @returns {boolean} 是否真的变了 */
    setWorker(machineId, sessionId, on) {
      if (!!on === workers.has(workerKey(machineId, sessionId))) return false;
      write({ op: 'worker', machineId, sessionId, on: !!on, ...(on ? { generation: randomUUID() } : {}) });
      return true;
    },

    // ── 建任务限流（每会话每小时 30 个） ─────────────────────────

    takeCreateQuota(key, count = 1) {
      const t = now();
      const recent = (createRates.get(key) || []).filter(ts => t - ts < CREATE_WINDOW_MS);
      if (recent.length + count > CREATE_RATE) { createRates.set(key, recent); return false; }
      recent.push(...Array(count).fill(t));
      createRates.set(key, recent);
      return true;
    },

    /** 测试与诊断：当前日志行数。 */
    lineCount: () => log?.lineCount() ?? 0,
    compact,
    close() { log?.close(); },
  };
}

module.exports = {
  createTaskStore, summary, full, workerKey,
  STATUSES, TERMINAL, PRIORITIES, MAX_TITLE, MAX_TEXT, MAX_EVENTS, RETENTION_MS, OPEN_LIMIT,
  COMPACT_LINES, CREATE_RATE, NOTE_MERGE_MS,
};
