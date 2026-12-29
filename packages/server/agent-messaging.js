// packages/server/agent-messaging.js
// relay 侧的会话间消息（docs/session-messaging.md）：agent 发起的 agent_* 请求、目标机的投递回执、读输出的转发。
//
// 身份与判权（代理身份 = 调用方会话的主人，一律 ownOnly）在 agent-identity.js。
// 消息只存内存（session-messages.js），送到就粘进对方的终端，回信粘回发送会话；网页上不列消息。
const { randomUUID } = require('node:crypto');
const { SESSION_DELTA_CAPABILITY } = require('../../lib/session-delta.mts');
const { SESSION_DOCS_CAPABILITY } = require('../../lib/show-target.mts');
const { PROJECT_CAPABILITY, projectFor } = require('./project-agent.mts');
const owners = require('./session-owners');
const { parseRef, MessagingError } = require('../../lib/messaging/protocol');
const identity = require('./agent-identity');
const { AgentError } = identity;
const { createMessageStore, sessionKey, PENDING_STATUSES } = require('./session-messages');

const CAPABILITY = 'messaging/1';
/** 回信粘回发送会话（docs/session-messaging.md 3.6 节）：daemon 声明了它才认得投递里的 replyTo / auto。 */
const PUSH_CAPABILITY = 'msg-push/1';
const { MAX_TEXT } = require('../../lib/messaging/protocol');
const MAX_TARGETS = 10;
const HOP_LIMIT = 6;
const RATE_LIMIT = 20;                  // 每个发送会话每分钟
const RATE_WINDOW_MS = 60_000;
/** 记住最近这么多次网页发送 */
const ANSWERED_MAX = 200;
const TARGET_QUEUE_LIMIT = 20;          // 每个目标会话排队上限
const DELIVERING_TIMEOUT_MS = 120_000;  // delivering 这么久没回执 → unknown（不重投）
const CAPTURE_TIMEOUT_MS = 12_000;
const MAX_CAPTURE_CHARS = 512 * 1024;   // 读输出返回体上限（脱敏在目标机上做，relay 只限长）
const REPLY_QUOTE_CHARS = 300;          // 粘回信时附上的原消息开头
const SWEEP_MS = 60_000;
const PHASES = new Set(['running', 'idle', 'waiting', 'unknown']);
const PANES = new Set(['agent', 'active', 'all']);
const { MIGRATE_CAPABILITY, SPAWN_CAPABILITY } = require('../../lib/messaging/protocol');
const LIST_DEFAULT = 50;
const LIST_MAX = 200;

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
  agent_cancel:        { run: '_cancel', noCaller: true },
  // agent 对话迁移（docs/machine-load-and-migration.md 第 5 节）：判权、租约、编排在 migrations.js
  agent_migrate:        { run: '_migrate' },
  agent_spawn:         { run: '_spawn' },
};

/** 2026-12-29 去掉的请求。旧 daemon 还会发：立刻说清楚，不让它等到超时。 */
const REMOVED = /^agent_(ask|wait|inbox|suggest_target|task_\w+)$/;
const REMOVED_HINT = '在这台机器上更新 hare 并重启 daemon，工具列表里就不会再有它';

/** 目标机回执：只认消息的目标机器发来的。 */
const RECEIPT_TYPES = new Set(['msg_delivering', 'msg_delivered', 'msg_deferred', 'msg_undeliverable', 'msg_auto_reply']);

const str = (v) => typeof v === 'string' && v.length > 0;
const isRef = (r) => !!r && typeof r === 'object' && str(r.machineId) && str(r.sessionId);
const ref = (s) => `${s.machineId}/${s.sessionId}`;
// from 可以是 null（人从网页发的消息没有发送会话）
const same = (a, b) => !!a && !!b && a.machineId === b.machineId && a.sessionId === b.sessionId;
const sessionIdOf = (s) => s?.sessionId || s?.id || null;

/** 调用方被限制在本机时 whoami / ls 结果里带上出路提示（只升级 relay 就能看到）；不受限时什么都不加。 */
const sharedAccountNote = (caller) => (caller.shared ? { sharedAccount: true, sharedAccountHint: identity.SHARED_ACCOUNT_HINT } : {});

class AgentMessaging {
  /**
   * @param relay RelayServer
   * @param {{ now?: () => number, store?: object, deliveringTimeoutMs?: number, captureTimeoutMs?: number }} opts
   */
  constructor(relay, { now = Date.now, store = null, deliveringTimeoutMs = DELIVERING_TIMEOUT_MS, captureTimeoutMs = CAPTURE_TIMEOUT_MS } = {}) {
    /** 网页最近发出去的话：`用户\0编号` → 当时的答复 */
    this._answered = new Map();
    this.relay = relay;
    this.now = now;
    this.deliveringTimeoutMs = deliveringTimeoutMs;
    this.captureTimeoutMs = captureTimeoutMs;
    this.store = store || createMessageStore({ now });
    this._captures = new Map();       // captureId → { requestId, machineId, target, timer }
    this._rates = new Map();          // sessionKey(发送会话) → 时间戳[]
    this._delivering = new Map();     // messageId → timer
    this._sweepTimer = null;
  }

  // ── 身份与判权（实现在 agent-identity.js） ─────────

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

  /** 能不能把回信粘进这个会话：机器在线且声明了 msg-push/1、会话还在且不是普通 shell。 */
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

  /** 回信送得到：现在就能粘，或者只是机器暂时不在、回来再粘。 */
  _reachable(r) { return this.canPush(r) || this.awaitsMachine(r); }

  // ── 入口：开发机消息 ─────────────────────────────────────────

  /** @returns {boolean} 这条消息归这里处理（不论成败） */
  handleMachineMessage(machineId, msg) {
    if (Object.hasOwn(AGENT_POLICY, msg.type)) {
      this._handleAgent(machineId, msg);
      return true;
    }
    if (typeof msg.type === 'string' && msg.type.startsWith('agent_')) {   // 没登记的一律丢弃
      if (REMOVED.test(msg.type) && str(msg.requestId)) {
        const sent = msg.type === 'agent_wait' ? '。之前的消息已经发出，不用重发；回信会直接粘进这个会话' : '';
        this._replyError(machineId, msg.requestId, new AgentError('unsupported', `Hare 已经去掉这个功能${sent}`, REMOVED_HINT));
      }
      return true;
    }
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

  _annotation(caller, msg, machineId) { this.relay.localDocs.agent(caller, msg, machineId); }
  _show(caller, msg) { return this.relay.shows.present(caller, msg); }
  _docs(caller, msg) { return this.relay.shows.documents(caller, msg); }
  _project(caller) { return projectFor(this.relay, caller); }

  _spawn(caller, msg) {
    return this.relay._workerSpawns.request(caller, { ...msg, hop: this._nextHop(caller, msg.turnMessageIds) });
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
    for (const [machineId, m] of this.relay.machines) {
      const stats = m.stats || null;
      machines.push({
        machineId, online: true, messaging: this._messagingMachine(machineId),
        // 忙闲数只数调用方够得着的会话（daemon 报整机数会把别人的会话数漏出去）
        load: {
          ...this.relay._visibleLoad(machineId, canSee),
          cpu: stats?.cpu ?? null, mem: stats?.mem ?? null, gpus: stats?.gpus ?? null,
          gpuError: stats?.gpuError ?? null, disk: stats?.disk ?? null, at: stats?.at ?? null,
        },
        agents: stats?.agents ?? null,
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
    const hop = this._nextHop(caller, msg.turnMessageIds);
    if (!msg.to.every(isRef)) throw new AgentError('bad_request', '无效的会话地址');
    const targets = [...new Map(msg.to.map(t => [ref(t), { machineId: t.machineId, sessionId: t.sessionId }])).values()];
    this._takeRate(caller, targets.length);
    const expectReply = msg.expectReply !== false;
    return {
      messages: targets.map(t => this._sendOne(caller, t, { text: msg.text, hop, expectReply })),
      // 没有收件箱：粘不进来的回信会丢，发之前就说
      ...(expectReply && !this._reachable(caller) ? { note: '这个会话收不到回信（它不是 agent 会话）。要看结果就用 read_output 看对方的输出。' } : {}),
    };
  }

  _nextHop(caller, turnIds) {
    const hop = this._hopFor(caller, turnIds);
    if (hop > HOP_LIMIT) throw new AgentError('hop_limit', `消息链已经转了 ${hop} 跳，超过上限 ${HOP_LIMIT}`);
    return hop;
  }

  /** 新开的会话要做的事（worker-spawns.mts，它的 agent 空闲之后调用）。 */
  sendFirst(caller, to, { text, hop }) {
    this._dispatch(this._create({
      from: { machineId: caller.machineId, sessionId: caller.sessionId }, to, principal: caller.principal, text, hop, expectReply: true, status: 'queued',
    }));
  }

  sendFromDashboard(user, body) {
    if (!Array.isArray(body.to)) throw new AgentError('bad_request', '缺少目标地址');
    let to;
    try {
      to = body.to.map(parseRef);
    } catch (error) {
      if (error instanceof MessagingError) throw new AgentError(error.code, error.message);
      throw error;
    }
    // 答复没送到时浏览器会自己把请求再发一遍：带着同一个 id 的只发一次，答复照旧
    const key = str(body.id) && body.id.length <= 64 ? `${user.username}\0${body.id}` : null;
    const answered = key && this._answered.get(key);
    if (answered) return answered;
    const result = this._send({ user, principal: user.username, shared: false }, { to, text: body.text, expectReply: false });
    if (key && result.messages.some(m => m.status === 'queued' || m.status === 'delivered')) {
      this._answered.set(key, result);
      if (this._answered.size > ANSWERED_MAX) this._answered.delete(this._answered.keys().next().value);
    }
    return result;
  }

  _sendOne(caller, t, { text, hop, expectReply }) {
    const source = caller.sessionId ? { from: { machineId: caller.machineId, sessionId: caller.sessionId } }
      : { from: null, fromUser: caller.principal };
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
      return this._result(this._create({ ...base, status: 'undeliverable', reason: 'unsupported_daemon' }));
    }
    if (entry.agent === 'shell') {
      return this._result(this._create({ ...base, status: 'undeliverable', reason: 'not_agent' }));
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
    if (!orig.from) throw new AgentError('bad_request', 'Use the reply command in the document annotation message');
    if (orig.hop + 1 > HOP_LIMIT) throw new AgentError('hop_limit', `消息链已经转了 ${orig.hop + 1} 跳，超过上限 ${HOP_LIMIT}`);
    if (!this._reachable(orig.from)) throw new AgentError('undeliverable', '发消息的会话已经不在了，或者收不了消息，回信没有发出');
    this._takeRate(caller, 1);
    const r = this._createReply(orig, msg.text, { auto: false, principal: caller.principal });
    return { messages: [{ ...this._result(r), replyTo: orig.id }] };
  }

  /** 生成回信：排队，等发送方空闲时粘进它的窗格；它的机器暂时不在就等机器回来再粘。 */
  _createReply(orig, text, { auto, principal }) {
    const { message: r, evicted } = this.store.add({
      from: orig.to, to: orig.from, principal, text, replyTo: orig.id, hop: orig.hop + 1, threadId: orig.threadId,
      expectReply: false, auto, quote: orig.text.slice(0, REPLY_QUOTE_CHARS),
      status: 'queued', ...(this.canPush(orig.from) ? {} : { reason: 'target_offline' }),
    });
    this._evicted(evicted);
    // 收件方没等粘贴就回复了：目标机队列里那份撤掉
    if (PENDING_STATUSES.has(orig.status)) this.relay._toMachine(orig.to.machineId, { type: 'msg_cancel', messageId: orig.id });
    this.store.update(orig.id, { status: 'replied', reason: null });
    this._disarmDelivering(orig.id);
    this._dispatch(r);
    this._collect();
    this._ensureSweep();
    return r;
  }

  /** 人发给会话的消息（文档批注，local-docs.mts 调用），由调用方下发。 */
  createUserMessage({ fromUser, to, principal, text }) {
    return this._create({
      from: null, fromUser, to: { machineId: to.machineId, sessionId: to.sessionId }, principal, text: text.slice(0, MAX_TEXT),
      hop: 0, expectReply: false, status: 'queued',
    });
  }

  _create(fields) {
    const workerLaunchId = fields.workerLaunchId ?? this.relay._workerSpawns.launchId(fields.to.machineId, fields.to.sessionId);
    const { message, evicted } = this.store.add({ ...fields, workerLaunchId });
    this._evicted(evicted);
    this._collect();
    this._ensureSweep();
    return message;
  }

  /** 每会话上限挤掉的旧消息：还在排队的让目标机撤回。 */
  _evicted(list) {
    for (const m of list) {
      if (PENDING_STATUSES.has(m.status)) {
        this.relay._toMachine(m.to.machineId, { type: 'msg_cancel', messageId: m.id });
        this._disarmDelivering(m.id);
      }
    }
  }

  _dispatch(m) {
    if (m.status !== 'queued' || !this._messagingMachine(m.to.machineId)) return;
    if (m.reason === 'target_offline') this.store.update(m.id, { reason: null });
    this.relay._toMachine(m.to.machineId, {
      type: 'msg_deliver', messageId: m.id, sessionId: m.to.sessionId, text: m.text,
      ...(m.workerLaunchId && { workerLaunchId: m.workerLaunchId }),
      from: m.from ? { ...m.from } : null, threadId: m.threadId, expectReply: m.expectReply,
      ...(m.fromUser ? { fromUser: m.fromUser } : {}),
      // 回信（msg-push/1）：带上回的是哪一条、原文开头，收件 agent 才知道这是对它哪个问题的回答
      ...(m.replyTo ? { replyTo: m.replyTo, auto: m.auto, replyToText: m.quote } : {}),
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

  // ── agent_cancel ──────────────────────────────────────────

  _cancel(machineId, msg) {
    this.relay.localDocs.cancel(machineId, msg.requestId);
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
    if (msg.type === 'msg_delivering' && m.status === 'queued') {
      this.store.update(m.id, { status: 'delivering', reason: null });
      this._armDelivering(m);
    } else if (msg.type === 'msg_delivered' && PENDING_STATUSES.has(m.status)) {
      this.store.update(m.id, { status: 'delivered', via: str(msg.via) ? msg.via : 'terminal', reason: null });
    } else if (msg.type === 'msg_deferred' && PENDING_STATUSES.has(m.status)) {
      this.store.update(m.id, { status: 'queued', reason: str(msg.reason) ? msg.reason : null });
    } else if (msg.type === 'msg_undeliverable' && PENDING_STATUSES.has(m.status)) {
      this.store.update(m.id, { status: 'undeliverable', reason: str(msg.reason) ? msg.reason : 'unknown' });
    } else if (msg.type === 'msg_auto_reply' && m.status === 'delivered' && m.expectReply && m.from && typeof msg.text === 'string' && msg.text.trim()
      && m.hop + 1 <= HOP_LIMIT && this._reachable(m.from)) {
      // 显式回复优先：回复过的消息已经不在台账里了；自动回复不再触发自动回复（回复消息的 expectReply 恒为 false）
      this._createReply(m, msg.text.slice(0, MAX_TEXT), { auto: true, principal: m.principal });
    }
    if (m.status !== 'delivering') this._disarmDelivering(m.id);
    this._collect();
  }

  _armDelivering(m) {
    this._disarmDelivering(m.id);
    const timer = setTimeout(() => this.relay._safely('消息投递超时', () => {
      this._delivering.delete(m.id);
      if (this.store.get(m.id)?.status !== 'delivering') return;
      this.store.update(m.id, { status: 'unknown', reason: 'no_receipt' });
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

  // ── 清理 ─────────────────────────────────────────────────────

  /** 到终态的删掉（不落盘）。 */
  _collect() {
    for (const m of this.store.collectGarbage()) this._disarmDelivering(m.id);
  }

  _ensureSweep() {
    if (this._sweepTimer) return;
    this._sweepTimer = setInterval(() => this.relay._safely('消息清理', () => this.sweep()), SWEEP_MS);
    this._sweepTimer.unref?.();
  }

  /** 24 小时兜底：过期的通知目标机撤回，然后删除。内存清空后停掉定时器。 */
  sweep() {
    const { expired, removed } = this.store.sweep();
    for (const m of expired) this.relay._toMachine(m.to.machineId, { type: 'msg_cancel', messageId: m.id });
    for (const m of removed) this._disarmDelivering(m.id);
    if (!this.store.size() && this._sweepTimer) { clearInterval(this._sweepTimer); this._sweepTimer = null; }
  }

  // ── 机器 / 会话生命周期（relay.js 在对应分支里调用） ─────────

  /** 机器连上：告诉它这边支持什么（旧 daemon 不认识 relay_hello，静默忽略）。 */
  onMachineConnected(machineId) {
    const caps = [CAPABILITY, PUSH_CAPABILITY, 'local-docs/1', 'show/1', SESSION_DOCS_CAPABILITY, SESSION_DELTA_CAPABILITY, PROJECT_CAPABILITY, SPAWN_CAPABILITY,
      ...(this.relay._migrations ? [MIGRATE_CAPABILITY] : [])];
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
      if (!capable || (m.replyTo && !this.relay.machines.get(machineId).capabilities?.includes(PUSH_CAPABILITY))) {
        this.store.update(m.id, { status: 'undeliverable', reason: 'unsupported_daemon' });
        continue;
      }
      this._dispatch(m);
    }
    this._collect();
  }

  onMachineClosed(machineId) {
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
  }

  /** @param firstReport 这条连接第一次报会话列表：register 之后、报列表之前排进来、还没下发的，现在能定了 */
  onSessionsUpdated(machineId, firstReport) {
    if (firstReport) this._resumeQueued(machineId, this.store.queuedFor(machineId).filter(m => m.reason === 'target_offline'));
  }

  onSessionRenamed(machineId, oldId, newId) {
    this.onSessionMoved({ machineId, sessionId: oldId }, { machineId, sessionId: newId });
  }

  /**
   * 对话迁到了别的机器（migrations.js 收尾时调用，设计 5.2 ⑨）：发往源会话、还在排队的消息改投新会话 ——
   * 与会话改名同一个搬法（store.moveSession），排队中的让源机撤回、发到目标机。
   */
  onSessionMoved(from, to) {
    const queued = new Set(this.store.to(from.machineId, from.sessionId).filter(m => m.status === 'queued').map(m => m.id));
    for (const m of this.store.moveSession(from.machineId, from.sessionId, to.machineId, to.sessionId)) {
      if (queued.has(m.id)) {
        this.relay._toMachine(from.machineId, { type: 'msg_cancel', messageId: m.id });
        if (m.reason === 'target_offline') this.store.update(m.id, { reason: null });
        this._dispatch(m);
      }
    }
  }

  hasSessionMessages(machineId, sessionId) {
    return this.store.forSession(machineId, sessionId).length > 0;
  }

  /** 会话被停止 / 删除：排队中的消息置 undeliverable(session_gone) 并让目标机撤回。 */
  sessionInbox(machineId, sessionId) {
    return { messages: this.store.to(machineId, sessionId).filter(m => PENDING_STATUSES.has(m.status)).map(m => m.id) };
  }

  onSessionGone(machineId, sessionId, inbox = this.sessionInbox(machineId, sessionId)) {
    for (const id of inbox.messages) {
      const m = this.store.get(id);
      if (!m || !same(m.to, { machineId, sessionId }) || !PENDING_STATUSES.has(m.status)) continue;
      this.relay._toMachine(machineId, { type: 'msg_cancel', messageId: m.id });
      this.store.update(m.id, { status: 'undeliverable', reason: 'session_gone' });
    }
    this._collect();
  }

  stop() {
    for (const p of this._captures.values()) clearTimeout(p.timer);
    for (const t of this._delivering.values()) clearTimeout(t);
    if (this._sweepTimer) clearInterval(this._sweepTimer);
    this._captures.clear();
    this._delivering.clear();
    this._sweepTimer = null;
  }
}

module.exports = {
  AgentMessaging, AgentError, AGENT_POLICY, RECEIPT_TYPES, CAPABILITY, PUSH_CAPABILITY,
  HOP_LIMIT, RATE_LIMIT, TARGET_QUEUE_LIMIT, MAX_TEXT,
};
