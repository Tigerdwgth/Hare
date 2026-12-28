// packages/server/agent-messaging.js
// relay 侧的会话间消息（docs/session-messaging.md 第 4、5 节）：agent 发起的 agent_* 请求、
// 目标机的投递回执、读输出的转发，以及给浏览器的消息列表投影。
//
// 身份与判权（代理身份 = 调用方会话的主人，一律 ownOnly）在 agent-identity.js，任务看板（agent-tasks.js）共用。
//
// 任务派活（docs/agent-tasks.md 2.5 节）也是这里的消息：带 taskId / taskKind，人发起的没有发送会话
// （from = null，fromUser = 用户名）；对它的回复不生成回给发送方的消息，而是交给任务记成 report 事件。
//
// 消息只存内存（session-messages.js），状态变化都以 session_message 推给看得见它的浏览器（relay._broadcast →
// _sendTo，可见性与投影在 relay.js 的 VISIBILITY / PROJECTIONS 表里统一施加）。
const { randomUUID } = require('node:crypto');
const { SESSION_DELTA_CAPABILITY } = require('../../lib/session-delta.mts');
const { SESSION_DOCS_CAPABILITY } = require('../../lib/show-target.mts');
const { PROJECT_CAPABILITY, projectFor } = require('./project-agent.mts');
const owners = require('./session-owners');
const { pinnedSessions } = require('./session-pins');
const { folderSessions } = require('./session-folders.mts');
const { parseSendTarget, MessagingError } = require('../../lib/messaging/protocol');
const identity = require('./agent-identity');
const { AgentQuestions } = require('./agent-questions');
const { AgentError } = identity;
const {
  createMessageStore, sessionKey, FAILED_STATUSES, PENDING_STATUSES,
} = require('./session-messages');

const CAPABILITY = 'messaging/1';
/**
 * 回信 / 任务进展主动送回发送会话（docs/session-messaging.md 3.6 节）：daemon 声明了它才认得投递里的
 * replyTo / auto 与任务的 status 消息。没声明的机器维持老行为：回信只进收件箱，等发送方 wait / inbox 来取。
 */
const PUSH_CAPABILITY = 'msg-push/1';
const { MAX_TEXT } = require('../../lib/messaging/protocol');
const MAX_TARGETS = 10;
const HOP_LIMIT = 6;
const RATE_LIMIT = 20;                  // 每个发送会话每分钟
const RATE_WINDOW_MS = 60_000;
const TARGET_QUEUE_LIMIT = 20;          // 每个目标会话排队上限
const DELIVERING_TIMEOUT_MS = 120_000;  // delivering 这么久没回执 → unknown（不重投）
const CAPTURE_TIMEOUT_MS = 12_000;
const MAX_CAPTURE_CHARS = 512 * 1024;   // 读输出返回体上限（脱敏在目标机上做，relay 只限长）
const MAX_WAIT_MS = 3600_000;
const MAX_WAIT_IDS = 50;
const REPLY_QUOTE_CHARS = 300;          // 粘回信时附上的原消息开头
const SWEEP_MS = 60_000;
const PHASES = new Set(['running', 'idle', 'waiting', 'unknown']);
const PANES = new Set(['agent', 'active', 'all']);
const UNTIL = new Set(['reply', 'idle', 'running', 'any', 'task_changed', 'task_done', 'tasks_done']);
const TASK_UNTIL = new Set(['task_changed', 'task_done', 'tasks_done']);
const TASKS_CAPABILITY = 'tasks/1';
const { MIGRATE_CAPABILITY } = require('../../lib/messaging/protocol');
const LIST_DEFAULT = 50;
const LIST_MAX = 200;
const BROWSER_LIST_DEFAULT = 100;
const BROWSER_LIST_MAX = 500;

/** agent 发起的请求类型 → 处理方式。**没登记的 agent_* 一律丢弃**（与 BROWSER_POLICY 同一思路）。
 *   targets: 要校验可达的目标会话（任一不可达整条请求 denied）；partial: 目标逐个判，结果里逐个标 denied
 *   noCaller: 不需要认定调用方身份（取消挂起） */
const AGENT_POLICY = {
  agent_annotation: { run: '_annotation' },
  agent_show: { run: '_show' },
  agent_docs: { run: '_docs' },
  agent_project: { run: '_project' },
  agent_whoami:        { run: '_whoami' },
  agent_list_sessions: { run: '_listSessions' },
  agent_send:          { run: '_send' },
  agent_read_output:   { run: '_readOutput', targets: m => [m.target] },
  agent_wait:          { run: '_wait', targets: m => (m.session ? [m.session] : []) },
  agent_inbox:         { run: '_inbox' },
  agent_cancel:        { run: '_cancel', noCaller: true },
  // 向人提带选项的问题（docs/session-messaging.md 3.7 节，实现在 agent-questions.js）
  agent_ask:           { run: '_ask' },
  // 任务看板（docs/agent-tasks.md 3.2 节）：判权与状态机在 agent-tasks.js，这里只认定调用方身份后转过去
  agent_task_list:      { run: '_task' },
  agent_task_get:       { run: '_task' },
  agent_task_create:    { run: '_task' },
  agent_task_fanout:    { run: '_task' },
  agent_task_claim:     { run: '_task' },
  agent_task_update:    { run: '_task' },
  agent_task_review:    { run: '_task' },
  agent_task_suggest:   { run: '_task' },
  agent_task_worker:    { run: '_task' },
  agent_suggest_target: { run: '_task' },
  // agent 对话迁移（docs/agent-tasks.md 第 5 节）：判权、租约、编排在 migrations.js
  agent_migrate:        { run: '_migrate' },
  agent_spawn:          { run: '_task' },
};

/** 目标机回执：只认消息的目标机器发来的。 */
const RECEIPT_TYPES = new Set(['msg_delivering', 'msg_delivered', 'msg_deferred', 'msg_undeliverable', 'msg_auto_reply']);

const str = (v) => typeof v === 'string' && v.length > 0;
const isRef = (r) => !!r && typeof r === 'object' && str(r.machineId) && str(r.sessionId);
const ref = (s) => `${s.machineId}/${s.sessionId}`;
// from 可以是 null（人发起的派活消息没有发送会话）
const same = (a, b) => !!a && !!b && a.machineId === b.machineId && a.sessionId === b.sessionId;
const sessionIdOf = (s) => s?.sessionId || s?.id || null;

/** 发给浏览器的消息体。_seenBy 是内部字段，PROJECTIONS 换成当前用户的 seen 后去掉。 */
function wire(m) {
  return {
    id: m.id, threadId: m.threadId, from: m.from ? { ...m.from } : null, to: { ...m.to }, principal: m.principal,
    text: m.text, replyTo: m.replyTo, hop: m.hop, createdAt: m.createdAt, status: m.status,
    statusAt: m.statusAt, via: m.via, reason: m.reason, auto: m.auto, expectReply: m.expectReply,
    replyId: m.replyId, ...taskFields(m), _seenBy: [...m.seenBy],
  };
}

/** 发给 agent 的消息摘要（ref 用人读的 机器/会话 字符串）。 */
function summary(m) {
  return {
    id: m.id, threadId: m.threadId, from: m.from ? ref(m.from) : null, to: ref(m.to), text: m.text, replyTo: m.replyTo,
    hop: m.hop, auto: m.auto, expectReply: m.expectReply, status: m.status, reason: m.reason,
    createdAt: m.createdAt, ...taskFields(m),
  };
}

/** 派活消息、人发来的消息才有的字段（普通消息一个都不带，线上形状与旧版一致）。 */
function taskFields(m) {
  return {
    ...(m.taskId ? { taskId: m.taskId, taskKind: m.taskKind } : {}),
    ...(m.fromUser ? { fromUser: m.fromUser } : {}),
    ...(m.questionId ? { questionId: m.questionId } : {}),
  };
}

/** 调用方被限制在本机时 whoami / ls 结果里带上出路提示（只升级 relay 就能看到）；不受限时什么都不加。 */
const sharedAccountNote = (caller) => (caller.shared ? { sharedAccount: true, sharedAccountHint: identity.SHARED_ACCOUNT_HINT } : {});

/** 要 msg-push/1 才认得的投递：回信、任务进展、对提问的回答。 */
const needsPush = (m) => !!(m.replyTo || m.taskKind === 'status' || m.questionId);

class AgentMessaging {
  /**
   * @param relay RelayServer
   * @param {{ now?: () => number, store?: object, deliveringTimeoutMs?: number, captureTimeoutMs?: number }} opts
   */
  constructor(relay, { now = Date.now, store = null, deliveringTimeoutMs = DELIVERING_TIMEOUT_MS, captureTimeoutMs = CAPTURE_TIMEOUT_MS } = {}) {
    this.relay = relay;
    this.now = now;
    this.deliveringTimeoutMs = deliveringTimeoutMs;
    this.captureTimeoutMs = captureTimeoutMs;
    this.store = store || createMessageStore({ now });
    this._waits = new Map();          // requestId → { machineId, caller, ids, session, until, snap, startPhase, timer }
    this._captures = new Map();       // captureId → { requestId, machineId, target, timer }
    this._rates = new Map();          // sessionKey(发送会话) → 时间戳[]
    this._delivering = new Map();     // messageId → timer
    this._sweepTimer = null;
    this.questions = new AgentQuestions(this, { now });
  }

  // ── 身份与判权（实现在 agent-identity.js，与任务看板共用） ─────────

  _caller(machineId, msg) {
    return identity.resolveCaller(this.relay, machineId, msg);
  }

  _canReach(caller, machineId, sessionId) {
    return identity.canReach(caller, machineId, sessionId);
  }

  /** 会话在线、存在、且可触达。不可达与不存在**不区分**（不透露存在性）。 */
  _sessionEntry(caller, t) {
    if (!this._canReach(caller, t.machineId, t.sessionId)) return null;
    const m = this.relay.machines.get(t.machineId);
    return (m?.sessions || []).find(s => sessionIdOf(s) === t.sessionId) || null;
  }

  _messagingMachine(machineId) {
    return !!this.relay.machines.get(machineId)?.capabilities?.includes(CAPABILITY);
  }

  /**
   * 能不能把回信 / 任务进展粘进这个会话：机器在线且声明了 msg-push/1、会话还在且不是普通 shell。
   * 不能时回信照旧只进收件箱（发送方 wait / inbox 取），除非只是机器暂时不在（awaitsMachine）。
   */
  canPush(r) {
    if (!r || !this.relay.machines.get(r.machineId)?.capabilities?.includes(PUSH_CAPABILITY)) return false;
    const entry = (this.relay.machines.get(r.machineId).sessions || []).find(s => sessionIdOf(s) === r.sessionId);
    return !!entry && entry.agent !== 'shell';
  }

  /**
   * 会话此刻看不到，只是因为它的机器断线了、或刚连上还没报会话列表（台账里有主人才算，没登记过的按不存在处理）：
   * 要粘给它的消息先排队，机器回来再下发（onMachineRegistered / onSessionsUpdated）。已经知道 daemon 不认 msg-push/1 的不等。
   */
  awaitsMachine(r) {
    const m = this.relay.machines.get(r.machineId);
    if (m?.sessionsKnown || (this._messagingMachine(r.machineId) && !m.capabilities.includes(PUSH_CAPABILITY))) return false;
    return !!owners.getOwner(r.machineId, r.sessionId);
  }

  /** 回信、对提问的回答怎么投：接得住就排队粘贴，机器暂时不在就排队等它，否则只进收件箱。 */
  _pushFields(r) {
    if (this.canPush(r)) return { status: 'queued' };
    if (this.awaitsMachine(r)) return { status: 'queued', reason: 'target_offline' };
    return { status: 'delivered', via: 'inbox' };
  }

  /** 这个会话此刻有没有挂着在等这个任务的 wait（有就不另外粘任务进展：wait 自己会拿到）。 */
  isWaitingOnTask(r, taskId) {
    for (const w of this._waits.values()) if (same(w.caller, r) && w.tasks?.includes(taskId)) return true;
    return false;
  }

  // ── 入口：开发机消息 ─────────────────────────────────────────

  /** @returns {boolean} 这条消息归这里处理（不论成败） */
  handleMachineMessage(machineId, msg) {
    if (Object.hasOwn(AGENT_POLICY, msg.type)) {
      this._handleAgent(machineId, msg);
      return true;
    }
    if (typeof msg.type === 'string' && msg.type.startsWith('agent_')) return true;   // 没登记的一律丢弃
    if (RECEIPT_TYPES.has(msg.type)) {
      this._handleReceipt(machineId, msg);
      return true;
    }
    if (msg.type === 'pty_capture_result') {
      this._handleCaptureResult(machineId, msg);
      return true;
    }
    return false;
  }

  _reply(machineId, requestId, payload) {
    this.relay._toMachine(machineId, { type: 'agent_result', requestId, ...payload });
  }

  _replyError(machineId, requestId, e) {
    this._reply(machineId, requestId, {
      error: { ...(e.extra || {}), code: e.code, message: e.message, ...(e.hint ? { hint: e.hint } : {}) },
    });
  }

  _handleAgent(machineId, msg) {
    const policy = AGENT_POLICY[msg.type];
    if (!str(msg.requestId)) return;
    if (policy.noCaller) { this[policy.run](machineId, msg); return; }
    try {
      const caller = this._caller(machineId, msg);
      const targets = policy.targets ? policy.targets(msg) : [];
      if (!Array.isArray(targets) || !targets.every(isRef)) throw new AgentError('bad_request', '目标会话格式不对');
      if (!policy.partial) {
        for (const t of targets) {
          if (!this._sessionEntry(caller, t)) {
            throw new AgentError('denied', `无权访问会话 ${ref(t)}（或会话不存在）`, identity.reachHint(caller, t.machineId));
          }
        }
      }
      const result = this[policy.run](caller, msg, machineId);
      if (result instanceof Promise) {
        // A rejection here is outside the relay's per-message guard, and an unhandled one would end the process.
        result.then(value => this._reply(machineId, msg.requestId, { result: value })).catch(e => {
          if (e instanceof AgentError) this._replyError(machineId, msg.requestId, e);
          else this.relay._safely(`machine(${machineId})`, () => { throw e; });
        });
      } else if (result !== undefined) this._reply(machineId, msg.requestId, { result });
    } catch (e) {
      if (!(e instanceof AgentError)) throw e;
      this._replyError(machineId, msg.requestId, e);
    }
    this._collect();
  }

  /** agent_task_* / agent_suggest_target：身份已认定，交给任务模块（它同步返回结果或抛 AgentError）。 */
  _annotation(caller, msg, machineId) { this.relay.localDocs.agent(caller, msg, machineId); }
  _show(caller, msg) { return this.relay.shows.present(caller, msg); }
  _docs(caller, msg) { return this.relay.shows.documents(caller, msg); }
  _project(caller) { return projectFor(this.relay, caller); }

  _task(caller, msg, machineId) {
    if (!this.relay._tasks) throw new AgentError('unsupported', '这个 relay 没有启用任务看板');
    return this.relay._tasks.handleAgent(caller, msg, machineId);
  }

  /** agent_ask：身份已认定，交给提问模块（不挂等待时同步返回，挂着等时之后自己回 agent_result）。 */
  _ask(caller, msg, machineId) {
    return this.questions.ask(caller, msg, machineId);
  }

  /** agent_migrate：身份已认定，交给迁移模块（同步返回结果，或返回 undefined 之后自己回 agent_result）。 */
  _migrate(caller, msg, machineId) {
    if (!this.relay._migrations) throw new AgentError('unsupported', '这个 relay 没有启用对话迁移');
    return this.relay._migrations.handleAgent(caller, msg, machineId);
  }

  // ── agent_whoami / agent_list_sessions ──────────────────────

  /** 会话里显示的标题。只给声明了 titles/1 的 daemon：旧 daemon 拿到的返回与原来逐字一致。 */
  _titleFor(caller, session) {
    return str(session?.title) && this.relay.machines.get(caller.machineId)?.capabilities?.includes('titles/1') ? { title: session.title } : {};
  }

  _whoami(caller) {
    return {
      ref: ref(caller), machineId: caller.machineId, sessionId: caller.sessionId,
      principal: caller.principal, ownerSource: caller.ownerSource, sharedAccount: caller.shared,
      ...this._titleFor(caller, this._sessionEntry(caller, caller)),
      ...sharedAccountNote(caller),
    };
  }

  _listSessions(caller, msg) {
    const f = msg.filter && typeof msg.filter === 'object' ? msg.filter : {};
    const limit = Number.isInteger(f.limit) && f.limit > 0 ? Math.min(f.limit, LIST_MAX) : LIST_DEFAULT;
    const query = str(f.query) ? f.query.toLowerCase() : null;
    const sessions = [];
    const machines = [];
    const canSee = (machineId, sessionId) => this._canReach(caller, machineId, sessionId);
    // 任务看板 1a 的新字段（machines[].tasks / load / agents、sessions[].task）只给声明了 tasks/1 的 daemon：
    // 旧 daemon 与只有 messaging/1 的 daemon 拿到的返回与改动前逐字一致（它们的 ls 输出、按形状断言的脚本不受影响）
    const withTasks = !!this.relay.machines.get(caller.machineId)?.capabilities?.includes(TASKS_CAPABILITY);
    for (const [machineId, m] of this.relay.machines) {
      const stats = m.stats || null;
      machines.push({
        machineId, online: true, messaging: this._messagingMachine(machineId),
        ...(withTasks ? {
          tasks: !!m.capabilities?.includes(TASKS_CAPABILITY),
          // 忙闲数只数调用方够得着的会话（daemon 报整机数会把别人的会话数漏出去，设计 4.1 节）
          load: {
            ...this.relay._visibleLoad(machineId, canSee),
            cpu: stats?.cpu ?? null, mem: stats?.mem ?? null, gpus: stats?.gpus ?? null,
            gpuError: stats?.gpuError ?? null, disk: stats?.disk ?? null, at: stats?.at ?? null,
          },
          agents: stats?.agents ?? null,
        } : {}),
      });
      if (str(f.machine) && f.machine !== machineId) continue;
      for (const s of m.sessions || []) {
        const sessionId = sessionIdOf(s);
        if (!sessionId || !this._canReach(caller, machineId, sessionId)) continue;
        const phase = PHASES.has(s.phase) ? s.phase : 'unknown';
        const agent = s.agent || 'unknown';
        if (f.agent && f.agent !== agent) continue;
        if (f.phase && f.phase !== phase) continue;
        const title = this._titleFor(caller, s);
        if (query && ![sessionId, s.cwd, title.title].some(v => String(v || '').toLowerCase().includes(query))) continue;
        const target = { machineId, sessionId };
        sessions.push({
          ref: ref(target), machineId, sessionId, ...title, agent, phase, isRunning: !!s.isRunning,
          cwd: s.cwd || '', lastActivityAt: s.mtime || null,
          self: same(target, caller),
          pendingFromMe: this.store.to(machineId, sessionId)
            .filter(x => same(x.from, caller) && PENDING_STATUSES.has(x.status)).length,
          machineOnline: true,
          ...(withTasks ? { task: this.relay._tasks?.taskOfSession(machineId, sessionId, caller.principal) ?? null } : {}),
        });
      }
    }
    sessions.sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
    return { sessions: sessions.slice(0, limit), truncated: sessions.length > limit, machines, ...sharedAccountNote(caller) };
  }

  // ── agent_send（含回复） ────────────────────────────────────

  _checkText(text) {
    if (typeof text !== 'string' || !text.trim()) throw new AgentError('bad_request', '消息正文不能为空');
    if (text.length > MAX_TEXT) throw new AgentError('bad_request', `消息正文超过 ${MAX_TEXT} 字`);
  }

  /** 限流：每个发送会话 RATE_LIMIT 条/分钟。count = 这次要新建的消息数。 */
  _takeRate(caller, count) {
    const k = caller.sessionId ? sessionKey(caller.machineId, caller.sessionId) : JSON.stringify(['user', caller.principal]);
    const t = this.now();
    const recent = (this._rates.get(k) || []).filter(ts => t - ts < RATE_WINDOW_MS);
    if (recent.length + count > RATE_LIMIT) {
      this._rates.set(k, recent);
      throw new AgentError('rate_limited', `每个会话每分钟最多发 ${RATE_LIMIT} 条消息`, '稍后再发');
    }
    for (let i = 0; i < count; i++) recent.push(t);
    this._rates.set(k, recent);
  }

  /** 调用方这一轮在处理投递来的消息时，它再发出的消息 hop = 那些消息的 hop + 1（防两个 agent 无限来回）。 */
  _hopFor(caller, turnIds) {
    let hop = 0;
    for (const id of Array.isArray(turnIds) ? turnIds.slice(0, MAX_TARGETS * 2) : []) {
      const m = str(id) && this.store.get(id);
      if (m && same(m.to, caller)) hop = Math.max(hop, m.hop + 1);
    }
    return hop;
  }

  _send(caller, msg) {
    this._checkText(msg.text);
    if (msg.replyTo !== undefined) return this._sendReply(caller, msg);
    if (!Array.isArray(msg.to) || !msg.to.length || msg.to.length > MAX_TARGETS) {
      throw new AgentError('bad_request', `目标数量须为 1–${MAX_TARGETS} 个`);
    }
    const hop = this._hopFor(caller, msg.turnMessageIds);
    if (hop > HOP_LIMIT) throw new AgentError('hop_limit', `消息链已经转了 ${hop} 跳，超过上限 ${HOP_LIMIT}`);
    const targets = this._expandTargets(caller, msg.to);
    this._takeRate(caller, targets.length);
    return { messages: targets.map(t => this._sendOne(caller, t, { text: msg.text, hop, expectReply: msg.expectReply !== false })) };
  }

  _expandTargets(caller, to) {
    const found = new Map();
    for (const value of to) {
      if (isRef(value)) {
        found.set(ref(value), { machineId: value.machineId, sessionId: value.sessionId });
        continue;
      }
      let members;
      if (value === '@pinned') members = pinnedSessions(caller.principal);
      else {
        const match = typeof value === 'string' && /^@folder:([^/]+)\/([^/]+)$/.exec(value);
        if (!match) throw new AgentError('bad_request', '无效的会话或群组地址');
        members = folderSessions(caller.principal, match[2], match[1]);
      }
      for (const member of members) {
        if (this._canReach(caller, member.machineId, member.sessionId)) found.set(ref(member), member);
      }
    }
    return [...found.values()];
  }

  sendFromDashboard(user, body) {
    if (!Array.isArray(body.to)) throw new AgentError('bad_request', '缺少目标地址');
    let to;
    try {
      to = body.to.map(parseSendTarget);
    } catch (error) {
      if (error instanceof MessagingError) throw new AgentError(error.code, error.message);
      throw error;
    }
    return this._send({ user, principal: user.username, shared: false }, { to, text: body.text, expectReply: false });
  }

  _sendOne(caller, t, { text, hop, expectReply }) {
    const source = caller.sessionId ? { from: { machineId: caller.machineId, sessionId: caller.sessionId } }
      : { from: null, fromUser: caller.principal, seenBy: [caller.principal], collected: true };
    const base = { ...source, to: t, principal: caller.principal, text, hop, expectReply };
    const m = this.relay.machines.get(t.machineId);
    if (!m?.sessionsKnown) {
      // 机器离线，或刚连上还没报会话列表：只有台账里登记过、且调用方能触达的会话才排队（等它回来下发），其余按不存在处理
      if (!owners.getOwner(t.machineId, t.sessionId) || !this._canReach(caller, t.machineId, t.sessionId)) {
        return this._denied(caller, t);
      }
      const waiting = this._create({ ...base, status: 'queued', reason: 'target_offline' });
      this._dispatch(waiting);   // register 已经到了的话现在就能下发，会话在不在由 daemon 回
      return this._result(waiting);
    }
    const entry = this._sessionEntry(caller, t);
    if (!entry) return this._denied(caller, t);
    // 新 relay + 旧 daemon：旧 daemon 会静默忽略 msg_deliver，消息永远排队 —— 直接告诉发送方
    if (!this._messagingMachine(t.machineId)) {
      return this._result(this._create({ ...base, status: 'undeliverable', reason: 'unsupported_daemon', collected: true }));
    }
    if (entry.agent === 'shell') {
      return this._result(this._create({ ...base, status: 'undeliverable', reason: 'not_agent', collected: true }));
    }
    const queued = this.store.to(t.machineId, t.sessionId).filter(x => x.status === 'queued').length;
    if (queued >= TARGET_QUEUE_LIMIT) return { id: null, to: ref(t), status: 'rejected', reason: 'target_queue_full' };
    const created = this._create({ ...base, status: 'queued' });
    this._dispatch(created);
    return this._result(created);
  }

  /** 逐个目标的 denied；被「共用账号只能触达本机」挡的标上原因与出路（只看机器，不透露会话是否存在）。 */
  _denied(caller, t) {
    const hint = identity.reachHint(caller, t.machineId);
    return { id: null, to: ref(t), status: 'denied', ...(hint ? { reason: 'shared_account', hint } : {}) };
  }

  _result(m) {
    return { id: m.id, to: ref(m.to), status: m.status, ...(m.reason ? { reason: m.reason } : {}) };
  }

  /** 回复：只能回复发给自己会话的消息，回复目标是原发送会话（天然可达）。 */
  _sendReply(caller, msg) {
    const orig = str(msg.replyTo) && this.store.get(msg.replyTo);
    if (!orig || !same(orig.to, caller)) {
      throw new AgentError('denied', '只能回复发给本会话的消息（或这条消息已经不在了）');
    }
    if (orig.taskId) {
      if (!orig.expectReply) throw new AgentError('bad_request', '这是任务进展通知，不用回复');
      // 对派活消息的回复记成任务的 report 事件，不生成回给发送方的消息（设计 2.5 节）
      this._takeRate(caller, 1);
      this._reportTask(orig, msg.text, { auto: false });
      return { messages: [{ id: null, to: null, status: 'reported', taskId: orig.taskId, replyTo: orig.id }] };
    }
    if (!orig.from) throw new AgentError('bad_request', 'Use the reply command in the document annotation message');
    if (orig.hop + 1 > HOP_LIMIT) throw new AgentError('hop_limit', `消息链已经转了 ${orig.hop + 1} 跳，超过上限 ${HOP_LIMIT}`);
    this._takeRate(caller, 1);
    const r = this._createReply(orig, msg.text, { auto: false, principal: caller.principal });
    return { messages: [{ ...this._result(r), replyTo: orig.id }] };
  }

  /**
   * 生成回信。发送会话接得住推送（canPush）时回信先排队，等发送方空闲时粘进它的窗格 —— 发送方不用一直挂着
   * wait 轮询；它此刻正挂着 wait 的话，wait 先拿走（_takeReply 记为 via wait），就不再粘。它的机器暂时不在就等机器回来再粘；
   * 接不住时照旧只进收件箱。
   */
  _createReply(orig, text, { auto, principal }) {
    const { message: r, evicted } = this.store.add({
      from: orig.to, to: orig.from, principal, text, replyTo: orig.id, hop: orig.hop + 1, threadId: orig.threadId,
      expectReply: false, auto, collected: true, ...this._pushFields(orig.from),
    });
    this._evicted(evicted);
    // 收件方没经过粘贴、直接从 inbox 拿到就回复了：目标机队列里那份撤掉
    if (PENDING_STATUSES.has(orig.status)) this.relay._toMachine(orig.to.machineId, { type: 'msg_cancel', messageId: orig.id });
    if (!orig.replyId) this.store.update(orig.id, { status: 'replied', replyId: r.id, reason: null });
    this._changed(orig);     // 发送方挂着的 wait 在这里拿走回信
    this._changed(r);
    this._dispatch(r);       // 还在排队（没被 wait 拿走）才下发
    this._ensureSweep();
    return r;
  }

  /** 发送方自己取走了回信（wait / inbox）：还在排队的那份撤掉，不再粘贴。粘贴中的（delivering）不动。 */
  _takeReply(r, via) {
    if (r.status === 'queued') {
      this.relay._toMachine(r.to.machineId, { type: 'msg_cancel', messageId: r.id });
      this.store.update(r.id, { status: 'delivered', via, reason: null });
    }
    if (r.readAt == null) this.store.update(r.id, { readAt: this.now() });
    this._push(r);
  }

  /**
   * 推送失败（会话变成了 shell、机器换回旧 daemon）：回信退回收件箱（未读），发送方之后 wait / inbox 还拿得到；
   * 其余消息记 undeliverable。
   */
  _pushFailed(m, reason) {
    if ((m.replyTo || m.questionId) && !m.taskId) return this.store.update(m.id, { status: 'delivered', via: 'inbox', reason });
    return this.store.update(m.id, { status: 'undeliverable', reason });
  }

  /** 派活消息的回复（显式或 Stop 自动回复）：交给任务记 report，原消息置 replied 且无人再来取结果。 */
  _reportTask(orig, text, { auto }) {
    if (PENDING_STATUSES.has(orig.status)) this.relay._toMachine(orig.to.machineId, { type: 'msg_cancel', messageId: orig.id });
    this.store.update(orig.id, { status: 'replied', reason: null });
    orig.collected = true;
    this.relay._tasks?.onTaskReply(orig, text, { auto });
    this._changed(orig);
    this._ensureSweep();
  }

  /**
   * 任务派活（agent-tasks.js 调用）：生成一条带 taskId 的消息并下发。
   * id 给了就用它（relay 重启后用同一 messageId 重建，daemon 认得粘过的 id，只补回执 —— 至多一次）。
   * 目标是 shell 会话时直接 undeliverable(not_agent)。调用方已经校验过可达、主人、能力。
   * @returns 消息对象（status 为 queued 或 undeliverable）
   */
  createTaskMessage({ id, from, fromUser, to, principal, text, taskId, taskKind, expectReply = true, workerLaunchId }) {
    const entry = (this.relay.machines.get(to.machineId)?.sessions || []).find(s => sessionIdOf(s) === to.sessionId);
    const base = {
      id, from: from ? { machineId: from.machineId, sessionId: from.sessionId } : null, fromUser: fromUser || null,
      to: { machineId: to.machineId, sessionId: to.sessionId }, principal, text: text.slice(0, MAX_TEXT), hop: 0,
      expectReply, taskId, taskKind, collected: true, workerLaunchId,
    };
    if (entry && entry.agent === 'shell') {
      return this._create({ ...base, status: 'undeliverable', reason: 'not_agent' });
    }
    const m = this._create({ ...base, status: 'queued', ...(needsPush(base) && this.awaitsMachine(to) ? { reason: 'target_offline' } : {}) });
    this._dispatch(m);
    return m;
  }

  /**
   * 人发给会话的消息（目前只有对提问的回答，agent-questions.js 调用）：接得住推送时排队，由调用方决定
   * 下发（_dispatch）还是被挂着的等待直接拿走（_takeReply）；接不住时只进收件箱。
   */
  createUserMessage({ fromUser, to, principal, text, questionId }) {
    return this._create({
      from: null, fromUser, to: { machineId: to.machineId, sessionId: to.sessionId }, principal, text: text.slice(0, MAX_TEXT),
      hop: 0, expectReply: false, questionId, collected: true, seenBy: [fromUser],
      ...this._pushFields(to),
    });
  }

  /** 撤掉一条还没送达的派活消息（任务被直接认领 / 改派 / 取消时）。 */
  cancelTaskMessage(id) {
    const m = str(id) && this.store.get(id);
    if (!m || !PENDING_STATUSES.has(m.status)) return;
    this.relay._toMachine(m.to.machineId, { type: 'msg_cancel', messageId: m.id });
    this.store.update(m.id, { status: 'undeliverable', reason: 'canceled' });
    this._disarmDelivering(m.id);
    this._push(m);
    this._collect();
  }

  _create(fields) {
    const workerLaunchId = fields.workerLaunchId ?? this.relay._workerSpawns.launchId(fields.to.machineId, fields.to.sessionId);
    const { message, evicted } = this.store.add({ ...fields, workerLaunchId });
    this._evicted(evicted);
    this._changed(message);
    this._ensureSweep();
    return message;
  }

  /** 每会话上限挤掉的旧消息：还在排队的让目标机撤回。 */
  _evicted(list) {
    for (const m of list) {
      if (PENDING_STATUSES.has(m.status)) {
        this.relay._toMachine(m.to.machineId, { type: 'msg_cancel', messageId: m.id });
        this._disarmDelivering(m.id);
        if (m.taskId) {
          const status = m.status === 'delivering' ? 'unknown' : 'undeliverable';
          this.relay._tasks.onTaskMessageChanged({ ...m, status, reason: 'evicted' });
        }
      }
      this._push(m, true);
    }
  }

  _dispatch(m) {
    if (m.status !== 'queued' || !this._messagingMachine(m.to.machineId)) return;
    if (m.reason === 'target_offline') { this.store.update(m.id, { reason: null }); this._push(m); }
    const orig = m.replyTo && this.store.get(m.replyTo);
    this.relay._toMachine(m.to.machineId, {
      type: 'msg_deliver', messageId: m.id, sessionId: m.to.sessionId, text: m.text,
      ...(m.workerLaunchId && { workerLaunchId: m.workerLaunchId }),
      from: m.from ? { ...m.from } : null, threadId: m.threadId, expectReply: m.expectReply, ...taskFields(m),
      // 回信（msg-push/1）：带上回的是哪一条、原文开头，收件 agent 才知道这是对它哪个问题的回答
      ...(m.replyTo ? { replyTo: m.replyTo, auto: m.auto, ...(orig ? { replyToText: orig.text.slice(0, REPLY_QUOTE_CHARS) } : {}) } : {}),
    });
  }

  // ── agent_read_output ───────────────────────────────────────

  _readOutput(caller, msg, machineId) {
    const t = msg.target;
    if (!this._messagingMachine(t.machineId)) {
      throw new AgentError('unsupported', `机器 ${t.machineId} 的 daemon 版本不支持读输出`, '升级该机器的 hare 并重启 daemon');
    }
    const lines = Number.isInteger(msg.lines) && msg.lines > 0 ? Math.min(msg.lines, 400) : 80;
    const pane = PANES.has(msg.pane) ? msg.pane : 'agent';
    const captureId = randomUUID();
    const timer = setTimeout(() => {
      this._captures.delete(captureId);
      this._replyError(machineId, msg.requestId, new AgentError('timeout', '目标机没有按时返回输出'));
    }, this.captureTimeoutMs);
    timer.unref?.();
    this._captures.set(captureId, { requestId: msg.requestId, machineId, target: { ...t }, lines, timer });
    this.relay._toMachine(t.machineId, { type: 'pty_capture', requestId: captureId, sessionId: t.sessionId, lines, pane });
    return undefined;
  }

  _handleCaptureResult(machineId, msg) {
    const p = str(msg.requestId) && this._captures.get(msg.requestId);
    if (!p || p.target.machineId !== machineId) return;   // 只认被问到的那台机器回的
    clearTimeout(p.timer);
    this._captures.delete(msg.requestId);
    if (msg.error) {
      const code = str(msg.error.code) ? msg.error.code : 'internal';
      // 目标机报「会话不存在」与无权访问一样回 denied，不透露存在性
      return this._replyError(p.machineId, p.requestId, new AgentError(code, String(msg.error.message || code)));
    }
    let text = typeof msg.text === 'string' ? msg.text : '';
    let truncated = !!msg.truncated;
    if (text.length > MAX_CAPTURE_CHARS) { text = text.slice(-MAX_CAPTURE_CHARS); truncated = true; }
    this._reply(p.machineId, p.requestId, {
      result: {
        ref: ref(p.target), pane: str(msg.pane) ? msg.pane : null, text,
        lines: text ? text.split('\n').length : 0, truncated,
        redactions: Number.isInteger(msg.redactions) ? msg.redactions : 0,
        phase: PHASES.has(msg.phase) ? msg.phase : 'unknown', capturedAt: this.now(),
      },
    });
  }

  // ── agent_wait ──────────────────────────────────────────────

  _phaseOf(t) {
    const s = (this.relay.machines.get(t.machineId)?.sessions || []).find(x => sessionIdOf(x) === t.sessionId);
    if (!s) return null;
    return PHASES.has(s.phase) ? s.phase : 'unknown';
  }

  _wait(caller, msg, machineId) {
    const ids = msg.messages == null ? [] : msg.messages;
    if (!Array.isArray(ids) || ids.length > MAX_WAIT_IDS || !ids.every(str)) throw new AgentError('bad_request', 'messages 必须是消息 id 列表');
    const taskIds = msg.tasks == null ? [] : msg.tasks;
    if (!Array.isArray(taskIds) || taskIds.length > MAX_WAIT_IDS || !taskIds.every(str)) throw new AgentError('bad_request', 'tasks 必须是任务号列表');
    const until = UNTIL.has(msg.until) ? msg.until : null;
    if (!until) throw new AgentError('bad_request', `until 只能是 ${[...UNTIL].join(' / ')}`);
    if (until === 'reply' && !ids.length) throw new AgentError('bad_request', 'until=reply 时必须给 messages');
    if (TASK_UNTIL.has(until) && !taskIds.length) throw new AgentError('bad_request', `until=${until} 时必须给 tasks`);
    if (taskIds.length && !this.relay._tasks) throw new AgentError('unsupported', '这个 relay 没有启用任务看板');
    if (!ids.length && !msg.session && !taskIds.length) throw new AgentError('bad_request', 'wait 至少要给 messages、session、tasks 之一');
    const timeoutMs = Number.isFinite(msg.timeoutMs) && msg.timeoutMs >= 0 ? Math.min(msg.timeoutMs, MAX_WAIT_MS) : 45_000;
    const w = {
      requestId: msg.requestId, machineId, caller, ids, until,
      session: msg.session ? { machineId: msg.session.machineId, sessionId: msg.session.sessionId } : null,
      snap: new Map(ids.map(id => [id, this.store.get(id)?.status])),
      tasks: taskIds,
      taskSnap: taskIds.length ? this.relay._tasks.waitSnapshot(caller, taskIds) : null,
    };
    w.startPhase = w.session ? this._phaseOf(w.session) : null;
    const now = this._evalWait(w, true);
    if (now) return now;
    w.timer = setTimeout(() => {
      this._waits.delete(w.requestId);
      this._reply(machineId, w.requestId, {
        result: {
          status: 'timeout', messages: ids.map(id => this._waitSummary(w.caller, id)),
          ...(taskIds.length ? { tasks: this.relay._tasks.waitSummaries(w.caller, taskIds) } : {}),
        },
      });
      this._collect();
    }, timeoutMs);
    w.timer.unref?.();
    this._waits.set(w.requestId, w);
    return undefined;
  }

  _waitSummary(caller, id) {
    const m = this.store.get(id);
    if (!m || !same(m.from, caller)) return { id, status: 'unknown' };
    return { id, status: m.status, ...(m.reason ? { reason: m.reason } : {}) };
  }

  /** 条件满足时返回结果（并把取走的消息标为已收），否则 null。 */
  _evalWait(w, checkPhase) {
    for (const id of w.ids) {
      const m = this.store.get(id);
      // 不是自己发的与不存在一样：relay 重启后消息丢失也落在这里（unknown）
      if (!m || !same(m.from, w.caller)) return { status: 'failed', message: { id, status: 'unknown' } };
      if (m.status === 'replied') {
        const r = this.store.get(m.replyId);
        m.collected = true;
        if (r) this._takeReply(r, 'wait');
        return {
          status: 'replied', message: { id: m.id, status: m.status },
          reply: r ? { id: r.id, from: ref(r.from), text: r.text, auto: r.auto, createdAt: r.createdAt } : null,
        };
      }
      if (FAILED_STATUSES.has(m.status)) {
        m.collected = true;
        return { status: 'failed', message: this._waitSummary(w.caller, id) };
      }
      if (w.until === 'any' && m.status !== w.snap.get(id)) {
        if (m.status === 'delivered' && !m.expectReply) m.collected = true;
        return { status: 'state_changed', message: this._waitSummary(w.caller, id) };
      }
    }
    if (w.tasks?.length && this.relay._tasks) {
      const hit = this.relay._tasks.evalWait(w.caller, w.tasks, w.taskSnap, w.until);
      if (hit) return hit;
    }
    if (checkPhase && w.session && w.until !== 'reply' && !TASK_UNTIL.has(w.until)) {
      const phase = this._phaseOf(w.session);
      const hit = phase === null
        || (w.until === 'idle' && phase === 'idle')
        || (w.until === 'running' && phase === 'running')
        || (w.until === 'any' && phase !== w.startPhase);
      if (hit) return { status: 'state_changed', session: { ref: ref(w.session), phase: phase ?? 'gone' } };
    }
    return null;
  }

  /** 状态有变化时重看所有挂起的 wait。挂起的条数很少（每个 agent 至多一两个），全量看即可。 */
  _checkWaits(sessionMachineId, sessionId) {
    for (const w of [...this._waits.values()]) {
      const checkPhase = w.session && w.session.machineId === sessionMachineId && (!sessionId || w.session.sessionId === sessionId);
      const result = this._evalWait(w, checkPhase);
      if (!result) continue;
      clearTimeout(w.timer);
      this._waits.delete(w.requestId);
      this._reply(w.machineId, w.requestId, { result });
    }
  }

  // ── agent_inbox / agent_cancel ──────────────────────────────

  _inbox(caller, msg) {
    const unread = msg.unread !== false;
    const limit = Number.isInteger(msg.limit) && msg.limit > 0 ? Math.min(msg.limit, 200) : 20;
    const entry = this._sessionEntry(caller, caller);
    const list = this.store.to(caller.machineId, caller.sessionId)
      .filter(m => !m.workerLaunchId || m.workerLaunchId === entry.workerLaunchId)
      .filter(m => !unread || m.readAt == null)
      .slice(0, limit);
    const t = this.now();
    for (const m of list) {
      // 收件方自己从 inbox 读走了还在排队的消息：不必再粘贴，目标机队列里撤掉
      if (m.status === 'queued') {
        this.store.update(m.id, { status: 'delivered', via: 'inbox', reason: null });
        this.relay._toMachine(m.to.machineId, { type: 'msg_cancel', messageId: m.id });
      }
      if (m.readAt == null) this.store.update(m.id, { readAt: t });
      // 读到的是对自己某条消息的回复：那条原消息的结果就算被取走了
      const orig = m.replyTo && this.store.get(m.replyTo);
      if (orig && same(orig.from, caller)) orig.collected = true;
      this._changed(m);
    }
    return { messages: list.map(summary) };
  }

  _cancel(machineId, msg) {
    this.relay.localDocs.cancel(machineId, msg.requestId);
    this.questions.cancelWait(machineId, msg.requestId);
    const w = this._waits.get(msg.requestId);
    if (w && w.machineId === machineId) {
      clearTimeout(w.timer);
      this._waits.delete(msg.requestId);
    }
    for (const [captureId, p] of this._captures) {
      if (p.requestId !== msg.requestId || p.machineId !== machineId) continue;
      clearTimeout(p.timer);
      this._captures.delete(captureId);
    }
  }

  // ── 目标机回执 ──────────────────────────────────────────────

  _handleReceipt(machineId, msg) {
    const m = str(msg.messageId) && this.store.get(msg.messageId);
    if (!m || m.to.machineId !== machineId) return;      // 只认消息的目标机器
    // 改名后，原队列可能在收到撤回前报出一次失败；新队列的送达结果仍在路上。
    if ((msg.type === 'msg_undeliverable' || msg.type === 'msg_deferred') && str(msg.sessionId) && msg.sessionId !== m.to.sessionId) return;
    const t = this.now();
    let changed = false;
    if (msg.type === 'msg_delivering' && m.status === 'queued') {
      changed = this.store.update(m.id, { status: 'delivering', reason: null });
      this._armDelivering(m);
    } else if (msg.type === 'msg_delivered' && PENDING_STATUSES.has(m.status)) {
      changed = this.store.update(m.id, { status: 'delivered', via: str(msg.via) ? msg.via : 'terminal', reason: null, readAt: t });
      // 回信粘进了发送会话：原消息的结果算发送方取走了（之后可以回收）
      const orig = m.replyTo && this.store.get(m.replyTo);
      if (orig && same(orig.from, m.to)) orig.collected = true;
    } else if (msg.type === 'msg_deferred' && PENDING_STATUSES.has(m.status)) {
      changed = this.store.update(m.id, { status: 'queued', reason: str(msg.reason) ? msg.reason : null });
    } else if (msg.type === 'msg_undeliverable' && PENDING_STATUSES.has(m.status)) {
      changed = this._pushFailed(m, str(msg.reason) ? msg.reason : 'unknown');
    } else if (msg.type === 'msg_auto_reply') {
      // 显式回复优先：已经回复过的丢弃；自动回复不再触发自动回复（回复消息的 expectReply 恒为 false）
      if (m.taskId) {
        // 任务进展通知（status，expectReply=false）是发给建任务那个会话看的，它这一轮的回答不是汇报
        if (m.expectReply && m.status === 'delivered' && typeof msg.text === 'string' && msg.text.trim()) {
          this._reportTask(m, msg.text.slice(0, MAX_TEXT), { auto: true });
        }
      } else if (m.status === 'delivered' && m.expectReply && !m.replyId && typeof msg.text === 'string' && msg.text.trim()
        && m.hop + 1 <= HOP_LIMIT) {
        this._createReply(m, msg.text.slice(0, MAX_TEXT), { auto: true, principal: m.principal });
      }
    }
    if (m.status !== 'delivering') this._disarmDelivering(m.id);
    if (changed) this._changed(m);
    this._collect();
  }

  _armDelivering(m) {
    this._disarmDelivering(m.id);
    const timer = setTimeout(() => this.relay._safely('消息投递超时', () => {
      this._delivering.delete(m.id);
      if (this.store.get(m.id)?.status !== 'delivering') return;
      this.store.update(m.id, { status: 'unknown', reason: 'no_receipt' });
      this._changed(m);
      this._collect();
    }), this.deliveringTimeoutMs);
    timer.unref?.();
    this._delivering.set(m.id, timer);
  }

  _disarmDelivering(id) {
    const timer = this._delivering.get(id);
    if (timer) clearTimeout(timer);
    this._delivering.delete(id);
  }

  // ── 状态变化的汇合点 ─────────────────────────────────────────

  _push(m, removed = false) {
    this.relay._broadcast({ type: 'session_message', message: wire(m), ...(removed ? { removed: true } : {}) });
  }

  _changed(m) {
    this._push(m);
    if (m.taskId) this.relay._tasks?.onTaskMessageChanged(m);
    this._checkWaits();
  }

  /** 终态且发送方已取走结果的：删掉（不落盘，设计第 11 节）。 */
  _collect() {
    for (const m of this.store.collectGarbage()) {
      this._disarmDelivering(m.id);
      this._push(m, true);
    }
  }

  _ensureSweep() {
    if (this._sweepTimer) return;
    this._sweepTimer = setInterval(() => this.relay._safely('消息清理', () => this.sweep()), SWEEP_MS);
    this._sweepTimer.unref?.();
  }

  /** 24 小时兜底：过期的通知目标机撤回、推一次状态，然后删除。内存清空后停掉定时器。 */
  sweep() {
    const { expired, removed } = this.store.sweep();
    for (const m of expired) {
      this.relay._toMachine(m.to.machineId, { type: 'msg_cancel', messageId: m.id });
      this._push(m);
      if (m.taskId) this.relay._tasks?.onTaskMessageChanged(m);
    }
    for (const m of removed) { this._disarmDelivering(m.id); this._push(m, true); }
    if (expired.length) this._checkWaits();
    this.questions.sweep();
    if (!this.store.size() && !this.questions.size() && this._sweepTimer) { clearInterval(this._sweepTimer); this._sweepTimer = null; }
  }

  // ── 机器 / 会话生命周期（relay.js 在对应分支里调用） ─────────

  /** 机器连上：告诉它这边支持什么（旧 daemon 不认识 relay_hello，静默忽略）。 */
  onMachineConnected(machineId) {
    // msg-push/1：这个 relay 会把回信 / 任务进展 / 提问的回答粘回会话，也认 agent_ask
    const caps = [CAPABILITY, PUSH_CAPABILITY, 'local-docs/1', 'show/1', SESSION_DOCS_CAPABILITY, SESSION_DELTA_CAPABILITY, PROJECT_CAPABILITY,
      ...(this.relay._tasks ? [TASKS_CAPABILITY] : []), ...(this.relay._migrations ? [MIGRATE_CAPABILITY] : [])];
    // 多入口 relay（docs/multi-relay.md）：顺带告诉 daemon 集群里有哪几台，这台连不上时换下一台
    const cluster = this.relay.cluster ? { cluster: this.relay.cluster.daemonHint() } : {};
    this.relay._toMachine(machineId, { type: 'relay_hello', capabilities: caps, ...cluster });
  }

  /**
   * register 到达（带不带能力都会调）：把发往它、仍在排队的消息重新下发一次（delivering 的不重发，至多一次）。
   * 重连上来的是不支持消息的旧 daemon 时，排着的消息不会有人收，直接判 undeliverable。
   */
  onMachineRegistered(machineId) {
    this._resumeQueued(machineId, this.store.queuedFor(machineId));
  }

  _resumeQueued(machineId, queued) {
    const capable = this._messagingMachine(machineId);
    for (const m of queued) {
      if (!capable || (needsPush(m) && !this.relay.machines.get(machineId).capabilities?.includes(PUSH_CAPABILITY))) {
        this._pushFailed(m, 'unsupported_daemon');
        this._changed(m);
        continue;
      }
      this._dispatch(m);
    }
    this._collect();
  }

  onMachineClosed(machineId) {
    this.questions.onMachineClosed(machineId);
    for (const w of [...this._waits.values()]) {
      if (w.machineId !== machineId) continue;
      clearTimeout(w.timer);
      this._waits.delete(w.requestId);
    }
    for (const [captureId, p] of this._captures) {
      if (p.machineId === machineId) {
        clearTimeout(p.timer);
        this._captures.delete(captureId);
      } else if (p.target.machineId === machineId) {
        clearTimeout(p.timer);
        this._captures.delete(captureId);
        this._replyError(p.machineId, p.requestId, new AgentError('target_offline', `机器 ${machineId} 断开了`));
      }
    }
    this._checkWaits(machineId);
  }

  /** @param firstReport 这条连接第一次报会话列表：register 之后、报列表之前排进来、还没下发的，现在能定了 */
  onSessionsUpdated(machineId, firstReport) {
    if (firstReport) this._resumeQueued(machineId, this.store.queuedFor(machineId).filter(m => m.reason === 'target_offline'));
    if (this._waits.size) this._checkWaits(machineId);
  }

  /** 任务有变化（agent-tasks.js 调用）：等任务的 wait 重看一遍。 */
  onTasksChanged() {
    if (this._waits.size) this._checkWaits();
  }

  onSessionRenamed(machineId, oldId, newId) {
    this.onSessionMoved({ machineId, sessionId: oldId }, { machineId, sessionId: newId });
  }

  /**
   * 对话迁到了别的机器（migrations.js 收尾时调用，设计 5.2 ⑨）：发往源会话、还在排队的消息改投新会话 ——
   * 与会话改名同一个搬法（store.moveSession），排队中的让源机撤回、发到目标机。
   */
  onSessionMoved(from, to) {
    for (const w of this._waits.values()) {
      // machineId 仍是接收 RPC 的原连接；caller 与 session 跟着对话走。
      if (same(w.caller, from)) w.caller = { ...w.caller, machineId: to.machineId, sessionId: to.sessionId };
      if (same(w.session, from)) w.session = { machineId: to.machineId, sessionId: to.sessionId };
    }
    this.questions.onSessionMoved(from, to);
    const queued = new Set(this.store.to(from.machineId, from.sessionId).filter(m => m.status === 'queued').map(m => m.id));
    for (const m of this.store.moveSession(from.machineId, from.sessionId, to.machineId, to.sessionId)) {
      if (queued.has(m.id)) {
        this.relay._toMachine(from.machineId, { type: 'msg_cancel', messageId: m.id });
        if (m.reason === 'target_offline') this.store.update(m.id, { reason: null });
        this._dispatch(m);
      }
      this._push(m);
    }
    // 改名回执常先于新会话列表到达，只有目的会话已上报时才按现有 phase 唤醒。
    if (this._waits.size && this._phaseOf(to) !== null) this._checkWaits(to.machineId, to.sessionId);
  }

  hasSessionMessages(machineId, sessionId) {
    return this.store.forSession(machineId, sessionId).length > 0;
  }

  /** 会话被停止 / 删除：排队中的消息置 undeliverable(session_gone) 并让目标机撤回。 */
  sessionInbox(machineId, sessionId) {
    return {
      questions: this.questions.idsForSession(machineId, sessionId),
      messages: this.store.to(machineId, sessionId).filter(m => PENDING_STATUSES.has(m.status)).map(m => m.id),
    };
  }

  onSessionGone(machineId, sessionId, inbox = this.sessionInbox(machineId, sessionId)) {
    this.questions.onSessionGone(machineId, sessionId, inbox.questions);
    for (const id of inbox.messages) {
      const m = this.store.get(id);
      if (!m || !same(m.to, { machineId, sessionId }) || !PENDING_STATUSES.has(m.status)) continue;
      this.relay._toMachine(machineId, { type: 'msg_cancel', messageId: m.id });
      this.store.update(m.id, { status: 'undeliverable', reason: 'session_gone' });
      this._disarmDelivering(m.id);
      this._changed(m);
    }
    this._collect();
  }

  // ── 浏览器 ──────────────────────────────────────────────────

  /** list_session_messages：候选消息（可见性与未读数在 PROJECTIONS.session_messages 里按身份施加）。 */
  listMessage(msg) {
    const scoped = str(msg.sessionId) && str(msg.machineId);
    const candidates = scoped ? this.store.forSession(msg.machineId, msg.sessionId) : this.store.all();
    const before = Number.isFinite(msg.before) ? msg.before : Infinity;
    const limit = Number.isInteger(msg.limit) && msg.limit > 0 ? Math.min(msg.limit, BROWSER_LIST_MAX) : BROWSER_LIST_DEFAULT;
    return {
      type: 'session_messages',
      machineId: scoped ? msg.machineId : null,
      sessionId: scoped ? msg.sessionId : null,
      messages: candidates.filter(m => m.createdAt < before).map(wire),
      limit,
    };
  }

  /**
   * relay 主动重推（标已读、切可见范围）用的全量列表：按上限取。用默认的 100 条会让前端
   * 原本拉到的 500 条一重推就缩成 100 条。
   */
  listAllMessages() {
    return this.listMessage({ limit: BROWSER_LIST_MAX });
  }

  /** 只确认这次展开、且确实发给该接收会话的消息。 */
  markRead(username, machineId, sessionId, messageIds) {
    let changed = false;
    for (const id of messageIds) {
      const m = this.store.get(id);
      if (!m || m.to.machineId !== machineId || m.to.sessionId !== sessionId || m.seenBy.has(username)) continue;
      m.seenBy.add(username);
      changed = true;
    }
    return changed;
  }

  /** PROJECTIONS.session_messages：只留看得见的（发送或接收会话任一可见），按用户算未读。 */
  projectList(browser, msg) {
    const username = browser.user.username;
    const visible = msg.messages.filter(m => canSeeMessage(this.relay, browser, m));
    const unread = new Map();
    for (const m of visible) {
      if (m._seenBy.includes(username) || !this.relay._canAccess(browser, m.to.machineId, m.to.sessionId)) continue;
      const k = sessionKey(m.to.machineId, m.to.sessionId);
      const u = unread.get(k) || { machineId: m.to.machineId, sessionId: m.to.sessionId, count: 0 };
      u.count += 1;
      unread.set(k, u);
    }
    const page = visible.slice(-msg.limit);
    return {
      type: 'session_messages', machineId: msg.machineId, sessionId: msg.sessionId,
      messages: page.map(m => projectOne(m, username)),
      hasMore: visible.length > page.length,
      unread: [...unread.values()],
    };
  }

  stop() {
    this.questions.stop();
    for (const w of this._waits.values()) clearTimeout(w.timer);
    for (const p of this._captures.values()) clearTimeout(p.timer);
    for (const t of this._delivering.values()) clearTimeout(t);
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._waits.clear();
    this._captures.clear();
    this._delivering.clear();
    this._sweepTimer = null;
  }
}

/** 单条消息按用户投影：内部的 _seenBy 换成这个用户的 seen。 */
function projectOne(m, username) {
  const { _seenBy, ...rest } = m;
  return { ...rest, seen: _seenBy.includes(username) };
}

/**
 * 消息对这个浏览器是否可见：发送或接收会话任一可见（VISIBILITY.session_message）；
 * 人发起的（from = null）还对发起人本人可见。
 */
function canSeeMessage(relay, browser, m) {
  return (m.from && relay._canAccess(browser, m.from.machineId, m.from.sessionId)) ||
    (!!m.fromUser && m.fromUser === browser.user.username) ||
    relay._canAccess(browser, m.to.machineId, m.to.sessionId);
}

module.exports = {
  AgentMessaging, AgentError, AGENT_POLICY, RECEIPT_TYPES, CAPABILITY, TASKS_CAPABILITY, PUSH_CAPABILITY, projectOne, canSeeMessage,
  HOP_LIMIT, RATE_LIMIT, TARGET_QUEUE_LIMIT, MAX_TEXT,
};
