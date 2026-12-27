// packages/server/agent-tasks.js
// 任务看板的 relay 侧（docs/agent-tasks.md 第 2、3 节；线上字段以三方契约为准）：
//   - agent 发起的 agent_task_* / agent_suggest_target（身份已由 agent-messaging 认定，这里判权 + 状态机）；
//   - 浏览器看板请求（list_tasks / create_task / update_task / assign_task / review_task / set_task_worker /
//     suggest_task / suggest_machines），错误一律回 task_error（不回 pty_error：它带 sessionId 会关终端标签）；
//   - 派活 = 调消息模块生成一条带 taskId 的消息，走现成的门控粘贴与至多一次投递；送达即转「进行中」，
//     对它的（自动）回复记成 report 事件；relay 重启后用同一 messageId 重发未确认送达的派活；
//   - 自动指派（2 秒防抖，候选 = 标了「接活」的会话）、跟随 conversationId、会话消失 30 分钟自动释放。
//
// 并发：relay 单线程，每个变更在一个同步函数里「读 → 校验 → 写 → version++ → 追加日志 → 广播」，中间没有 await，
// 两条认领天然串行（设计 2.6 节）。
//
// 权限（设计 2.4 节）：看板按人分。agent 一律 ownOnly，只碰 task.owner === 代理身份的任务；
// 只能派给「有效主人 === task.owner」的会话（共享来的会话不行）。不存在与无权都回 not_found（逐字一致）。
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { AgentError, effectiveOwner, canReach, reachHint, sessionIdOf, isRestrictedToLocal } = require('./agent-identity');
const { validateGraph, childReports } = require('./task-graph.mts');
const { newId } = require('./session-messages');
const {
  createTaskStore, summary, full, workerKey, TERMINAL, PRIORITIES, STATUSES, MAX_TITLE, MAX_TEXT,
} = require('./task-store');
const { rankSessions, rankMachines, note, withoutCodes, pathRelation, AGENT_KINDS, PURPOSES } = require('./placement');
const projectFolders = require('./session-folders.mts');
const { taskDocument, documentLine } = require('./task-document.mts');
const { browserTask, folderOfTask, folderToKeep, freshNames, sessionName, NO_PROJECT } = require('./task-project.mts');

const TASKS_CAPABILITY = 'tasks/1';
const MESSAGING_CAPABILITY = 'messaging/1';
/** 浏览器握手时声明：任务变化只要摘要，打开着的详情自己用 get_task 取事件。 */
const TASK_SUMMARY_CAPABILITY = 'task-summary/1';
const wantsSummary = b => b.capabilities.includes(TASK_SUMMARY_CAPABILITY);
const DEBOUNCE_MS = 2000;
const AUTO_RELEASE_MS = 30 * 60_000;
const CHECK_INTERVAL_MS = 60_000;
const PURGE_INTERVAL_MS = 3600_000;
const AGENT_EVENT_LIMIT = 50;
const LIST_MAX = 200;
const HANDOFF_EVENTS = 10;
const SYSTEM = 'system';
const STALE_REPORT_CHARS = 500;
const PRIORITY_ORDER = Object.fromEntries(PRIORITIES.map((p, i) => [p, i]));
const DISPATCH_KINDS = new Set(['assign', 'handoff', 'review', 'changes']);
/**
 * 建任务的 agent 会话要知道的进展（docs/agent-tasks.md 2.9 节）：这些事件由别人触发时，生成一条 taskKind=status
 * 的消息粘回它的窗格（它不必一直挂着 hare_wait）。值是投递里的说明文字。
 */
const WATCH_EVENTS = {
  report: '汇报', done: '已完成', approved: 'review 通过，已完成', review_requested: '提交 review',
  changes_requested: 'review 打回修改', released: '退回待办', canceled: '已取消', dispatch_failed: '派活没送到',
};

/** 浏览器 → relay 的看板请求类型（relay.js 的 BROWSER_POLICY 为每一种登记鉴权策略）。 */
const BROWSER_TYPES = new Set([
  'list_tasks', 'get_task', 'create_task', 'update_task', 'assign_task', 'review_task',
  'set_task_worker', 'suggest_task', 'suggest_machines', 'fanout_tasks', 'spawn_worker',
]);

const str = (v) => typeof v === 'string' && v.length > 0;
const isRef = (r) => !!r && typeof r === 'object' && str(r.machineId) && str(r.sessionId);
const sameRef = (a, b) => !!a && !!b && typeof a === 'object' && typeof b === 'object'
  && a.machineId === b.machineId && a.sessionId === b.sessionId;
const refText = (r) => `${r.machineId}/${r.sessionId}`;
const bad = (message) => new AgentError('bad_request', message);
// 不带任务号：别人的任务与不存在的任务回逐字一致的错误（不透露存在性）
const notFound = () => new AgentError('not_found', '任务不存在或无权访问');
const badTransition = (message) => new AgentError('bad_transition', message);

/** agent 的 actor 写法：主人@机器/会话（设计 2.1 节）。 */
function agentActor(owner, r) {
  return `${owner}@${refText(r)}`;
}

/** requirements 只收已知字段（外部输入，原样存会被塞进任意对象）。 */
function cleanRequirements(raw) {
  if (raw == null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw bad('requirements 必须是对象');
  const out = {};
  if (raw.machine != null) { if (!str(raw.machine)) throw bad('requirements.machine 必须是字符串'); out.machine = raw.machine.slice(0, 200); }
  if (raw.agent != null) { if (!AGENT_KINDS.has(raw.agent)) throw bad('requirements.agent 只能是 claude / codex / opencode'); out.agent = raw.agent; }
  if (raw.cwd != null) { if (!str(raw.cwd)) throw bad('requirements.cwd 必须是字符串'); out.cwd = raw.cwd.slice(0, 1024); }
  if (raw.gpu != null) {
    const min = raw.gpu?.minFreeMB;
    if (typeof min !== 'number' || !Number.isFinite(min) || min < 0) throw bad('requirements.gpu.minFreeMB 必须是非负数');
    out.gpu = { minFreeMB: min };
  }
  return out;
}

function checkTitle(title) {
  if (!str(title) || !title.trim()) throw bad('标题不能为空');
  if (title.length > MAX_TITLE) throw bad(`标题超过 ${MAX_TITLE} 字`);
}

function checkText(v, field) {
  if (v == null) return;
  if (typeof v !== 'string') throw bad(`${field} 必须是字符串`);
  if (v.length > MAX_TEXT) throw bad(`${field} 超过 ${MAX_TEXT} 字`);
}

function checkPriority(p) {
  if (p != null && !PRIORITIES.includes(p)) throw bad(`priority 只能是 ${PRIORITIES.join(' / ')}`);
}

function dependencyIds(values) {
  if (!Array.isArray(values) || !values.every(str)) throw bad('blockedBy 必须是任务号列表');
  return [...new Set(values)];
}

/** reviewer 只能是 { machineId, sessionId } / "human" / null。 */
function checkReviewerShape(r) {
  if (r === null || r === 'human' || isRef(r)) return;
  throw bad('reviewer 只能是 {machineId, sessionId}、"human" 或 null');
}

function normRef(r) {
  return { machineId: r.machineId, sessionId: r.sessionId };
}

/** name = 会话的新名字（改名时给）；迁移时不给，沿用记下的名字。 */
function movedTaskRefs(task, from, to, name) {
  const patch = {};
  if (sameRef(task.assignee, from)) Object.assign(patch, { assignee: { ...task.assignee, ...to } }, name && { assigneeTitle: name });
  if (sameRef(task.reviewer, from)) patch.reviewer = to;
  if (sameRef(task.createdBy.ref, from)) Object.assign(patch, { createdBy: { ...task.createdBy, ref: to } }, name && { creatorTitle: name });
  if (sameRef(task.handedBy?.ref, from)) patch.handedBy = { ...task.handedBy, ref: to, ...(name && { title: name }) };
  if (sameRef(task.pendingAssignment?.from, from)) patch.pendingAssignment = { ...task.pendingAssignment, from: to };
  if (sameRef(task.dispatch?.from, from)) patch.dispatch = { ...task.dispatch, from: to };
  return patch;
}

function conflict(task) {
  return new AgentError('conflict', `任务 ${task.id} 已被改动（当前 ${task.status}，版本 ${task.version}）`, undefined, {
    status: task.status, assignee: task.assignee ? { ...task.assignee } : null, version: task.version,
  });
}

class AgentTasks {
  /**
   * @param relay RelayServer
   * @param {{ now?: () => number, store?: ReturnType<typeof createTaskStore>, debounceMs?: number, autoReleaseMs?: number,
   *           checkIntervalMs?: number, purgeIntervalMs?: number }} opts
   */
  constructor(relay, {
    now = Date.now, store = null, debounceMs = DEBOUNCE_MS, autoReleaseMs = AUTO_RELEASE_MS,
    checkIntervalMs = CHECK_INTERVAL_MS, purgeIntervalMs = PURGE_INTERVAL_MS,
  } = {}) {
    this.relay = relay;
    this.now = now;
    this.store = store || createTaskStore({ now });
    this.debounceMs = debounceMs;
    this.autoReleaseMs = autoReleaseMs;
    this.purgeIntervalMs = purgeIntervalMs;
    this._phases = new Map();          // workerKey → { phase, since }（relay 观察到的进入当前 phase 的时刻）
    this._missing = new Map();         // taskId → 认领会话从（在线机器的）列表里消失的时刻
    this._redispatched = new Set();    // 这条连接上已经补发过派活的机器
    this._folders = new Map();         // taskId → 上次发给浏览器的项目文件夹（syncFolders 据此只补发变了的）
    this._failedTargets = new Map();   // taskId → Set<workerKey>：自动指派不再选投递失败过的会话
    this._autoTimer = null;
    this._lastPurge = now();
    this._tickTimer = setInterval(() => relay._safely('任务定时检查', () => this.tick()), checkIntervalMs);
    this._tickTimer.unref?.();
  }

  /** 绑定数据目录并重放 tasks.jsonl（index.js 启动链，listen 之前 await）。 */
  async init(dataDir) {
    this.store.attachFile(path.join(dataDir, 'tasks.jsonl'));
    const loaded = this.store.load();
    for (const task of this.store.all()) this._folders.set(task.id, this._folderOf(task));
    return loaded;
  }

  // ── 身份与可见性 ─────────────────────────────────────────────

  _browserSees(browser, owner) {
    return owner === browser.user.username || (browser.user.role === 'admin' && !browser.ownOnly);
  }

  /** VISIBILITY / BROWSER_POLICY 用：这个浏览器能不能看 / 操作这个任务。 */
  canBrowserSee(browser, taskId) {
    const t = this.store.get(taskId);
    return !!t && this._browserSees(browser, t.owner);
  }

  _agentTask(caller, id) {
    const t = this.store.get(id);
    if (!t || t.owner !== caller.principal) throw notFound(id);
    return t;
  }

  _sessionEntry(r) {
    return (this.relay.machines.get(r.machineId)?.sessions || []).find(s => sessionIdOf(s) === r.sessionId) || null;
  }

  _capable(machineId) {
    const caps = this.relay.machines.get(machineId)?.capabilities || [];
    return caps.includes(MESSAGING_CAPABILITY) && caps.includes(TASKS_CAPABILITY);
  }

  /**
   * 指派 / 交接 / 审阅对象的校验：在线、发起方够得着（agent 按 ownOnly，人按页面可见性），
   * 有效主人 === task.owner，daemon 支持任务。不存在与够不着不区分。
   */
  _checkTarget(task, r, who) {
    if (!isRef(r)) throw bad('目标会话格式不对（要 {machineId, sessionId}）');
    const reach = who.human ? this.relay._canAccess(who.browser, r.machineId, r.sessionId) : canReach(who.caller, r.machineId, r.sessionId);
    const entry = reach ? this._sessionEntry(r) : null;
    if (!entry) {
      throw new AgentError('not_found', `会话 ${refText(r)} 不存在或无权访问`, who.human ? undefined : reachHint(who.caller, r.machineId));
    }
    if (effectiveOwner(r.machineId, r.sessionId)?.owner !== task.owner) {
      throw new AgentError('assignee_not_owner', `会话 ${refText(r)} 的主人不是任务主人 ${task.owner}，不能派给它`,
        '任务只能派给任务主人自己的会话（共享来的会话不行）');
    }
    if (!this._capable(r.machineId)) {
      throw new AgentError('unsupported_daemon', `机器 ${r.machineId} 的 daemon 版本不支持任务`, '升级该机器的 hare 并重启 daemon');
    }
    this._requireUnleased(r);
    return entry;
  }

  _requireUnleased(r) {
    const moving = this.relay._migrations.blockingMigration(r.machineId, r.sessionId);
    if (moving) {
      throw new AgentError('migrating', `会话 ${refText(r)} 的对话正在迁移（${moving.id}，${moving.state}）`, '迁移结束后再派');
    }
  }

  _assigneeOf(r, entry) {
    return {
      machineId: r.machineId, sessionId: r.sessionId, agent: entry?.agent || 'unknown',
      ...(entry?.conversationId ? { conversationId: entry.conversationId } : {}),
    };
  }

  /** 接手的会话，连同它此刻显示的名字：会话没了以后页面还说得出是谁。 */
  _assigneePatch(r, entry) {
    return { assignee: this._assigneeOf(r, entry), assigneeTitle: sessionName(entry) };
  }

  /** 这次交办是谁做的：人只有 user，会话还带地址和当时的名字；自动指派没有。 */
  _handover(who) {
    if (who.auto) return null;
    if (who.human) return { user: who.name };
    return { user: who.caller.principal, ref: normRef(who.caller), title: sessionName(this._sessionEntry(who.caller)) };
  }

  // ── 任务所在的项目（docs/agent-tasks.md 2.10 节，规则在 task-project.mts） ──

  _folderOf(task) {
    return folderOfTask(task, this.store.get);
  }

  /** 浏览器给的项目：只能由任务主人放进自己的文件夹，null = 不放进哪个项目。不存在与别人的回逐字一致的错误。 */
  _chosenFolder(who, owner, folderId) {
    if (who.name === owner && (folderId === null || projectFolders.ownsFolder(owner, folderId))) return folderId;
    throw new AgentError('folder_not_found', '文件夹不存在，或不是你的');
  }

  /** 会话后来有了（或换了）标题：没结束的任务里记的名字跟着换，会话没了以后说的才是最后那个名字。 */
  _keepNames(machineId, sessions) {
    const titles = new Map(sessions.filter(s => s.title).map(s => [sessionIdOf(s), s.title]));
    for (const task of this.store.all()) {
      if (TERMINAL.has(task.status)) continue;
      const names = freshNames(task, machineId, titles);
      if (Object.keys(names).length) this._commit(task, names);
    }
  }

  /** 会话换了文件夹、文件夹没了：任务自己没变，把项目跟着变了的补发给任务主人（旧页面用不上，不发）。 */
  syncFolders() {
    for (const task of this.store.all()) {
      const folderId = this._folderOf(task);
      if (this._folders.get(task.id) === folderId) continue;
      this._folders.set(task.id, folderId);
      this.relay._broadcast({ type: 'task', task: summary(task) }, null, b => b.user.username === task.owner && wantsSummary(b));
    }
  }

  /** 文件夹被删，里面的东西提到上一层：明确放在里面的任务也一样。 */
  onFolderDeleted(owner, folderId, parentId) {
    for (const task of this.store.all()) if (task.owner === owner && task.folderId === folderId) this._commit(task, { folderId: parentId });
  }

  /** 发给一个浏览器的任务消息：补上项目页要的字段，文件夹只给任务主人。所有带任务的下行都经过这里（relay 的 PROJECTIONS）。 */
  projectMessage(browser, { _owner, ...msg }) {
    const view = t => {
      const stored = this.store.get(t.id);
      return browserTask(t, stored, this._folderOf(stored), browser.user.username);
    };
    return {
      ...msg, ...(msg.task && { task: view(msg.task) }), ...(msg.parent && { parent: view(msg.parent) }),
      ...(msg.tasks && { tasks: msg.tasks.map(view) }),
    };
  }

  // ── 写入的汇合点 ─────────────────────────────────────────────

  /** 改一次任务：落日志、广播、唤醒等任务的 wait、按需排自动指派。 */
  _commit(task, patch, events = []) {
    const prevParent = task.parentId;
    const prevStatus = task.status;
    const watcher = this._watcherOf(task);
    const waiting = () => !!watcher && this.relay._agents.isWaitingOnTask(watcher, task.id);
    const waitedBefore = waiting();
    // 接手的会话拿走了（重开、退回待办、派活没送到……）：任务留在原来的项目里
    const kept = patch.assignee === null ? folderToKeep(task, patch, this.store.get) : {};
    const t = this.store.update(task, { ...patch, ...kept }, events);
    this._publish(t);
    // 它挂着的 wait 在 _publish 里已经拿到这次变化的，就不再粘一遍
    if (watcher && !(waitedBefore && !waiting())) this._notifyWatcher(t, watcher, events);
    if (prevParent !== t.parentId || prevStatus !== t.status) {
      for (const id of new Set([prevParent, t.parentId])) if (id) this._parentChanged(id);
      if (prevStatus !== t.status && (prevStatus === 'done' || t.status === 'done')) {
        for (const dependent of this.store.all()) {
          if (dependent.status !== 'todo' || !dependent.blockedBy.includes(t.id)) continue;
          this._reconcileAssignment(dependent);
        }
      }
    }
    this.syncFolders();      // 子任务可能跟着它的项目
    return t;
  }

  isBlocked(task) {
    return task.blockedBy.some(id => this.store.get(id).status !== 'done');
  }

  _requireReady(task) {
    if (this.isBlocked(task)) throw new AgentError('task_blocked', '必须先完成依赖任务', undefined, { blockedBy: task.blockedBy });
  }

  spawnTask(task, caller, name) {
    return this.relay._workerSpawns.request(task, caller, name);
  }

  _parentChanged(id) {
    const parent = this.store.get(id);
    this.store.update(parent, {});
    this._publish(parent);
    this._deliverChildReports(parent);
  }

  _deliverChildReports(parent) {
    const { done, total } = parent.progress;
    if (done !== total || !total) {
      if (parent.summaryDelivery) this.store.setSummaryDelivery(parent, null);
      return;
    }
    const to = parent.assignee ?? parent.createdBy.ref;
    if (!to || !this.relay._agents.canPush(to) || effectiveOwner(to.machineId, to.sessionId)?.owner !== parent.owner) return;
    const children = this.store.children(parent.id);
    const signature = JSON.stringify([refText(to), children.map(t => [t.id, t.doneAt])]);
    let delivery = parent.summaryDelivery;
    if (!delivery || delivery.signature !== signature) {
      const parts = childReports(parent, children, MAX_TEXT).map(text => ({ id: randomUUID(), text, delivered: false }));
      delivery = { signature, parts };
      this.store.setSummaryDelivery(parent, delivery);
    }
    for (const part of delivery.parts) {
      if (part.delivered || this.relay._agents.store.get(part.id)) continue;
      this.relay._agents.createTaskMessage({ id: part.id, from: null, fromUser: null, to, principal: parent.owner,
        text: part.text, taskId: parent.id, taskKind: 'status', expectReply: false });
    }
  }

  /** 建任务的 agent 会话（人建的没有），且它接得住推送（msg-push/1），或者它的机器只是暂时不在（进展先排队）。 */
  _watcherOf(task) {
    const r = task.createdBy?.ref;
    const agents = this.relay._agents;
    return r && effectiveOwner(r.machineId, r.sessionId)?.owner === task.owner && (agents.canPush(r) || agents.awaitsMachine(r)) ? r : null;
  }

  /** 别人触发的 WATCH_EVENTS → 一条任务进展通知（expectReply=false：它的回答不记成汇报，也不能回复）。 */
  _notifyWatcher(task, watcher, events) {
    const self = agentActor(task.owner, watcher);
    const hits = events.filter(e => Object.hasOwn(WATCH_EVENTS, e.kind) && e.actor !== self);
    if (!hits.length) return;
    const lines = [
      `# ${task.id} ${task.title}`,
      `当前状态：${task.status}${task.assignee ? `，认领者 ${refText(task.assignee)}` : ''}`,
      ...hits.map(e => `- ${WATCH_EVENTS[e.kind]}（${e.actor}）${e.text ? `：${e.text}` : ''}`),
      ...(task.status === 'done' && task.result ? [`结论：${task.result}`] : []),
    ];
    this.relay._agents.createTaskMessage({
      from: null, fromUser: null, to: watcher, principal: task.owner, text: lines.join('\n'),
      taskId: task.id, taskKind: 'status', expectReply: false,
    });
  }

  _publish(task) {
    this._folders.set(task.id, this._folderOf(task));
    this.relay._broadcast({ type: 'task', task: summary(task) }, null, wantsSummary);
    // 旧页面收到不带事件的新版本会清空详情里的时间线，继续发全量
    this.relay._broadcast({ type: 'task', task: full(task) }, null, b => !wantsSummary(b));
    this.relay._agents?.onTasksChanged();
    if (task.auto && task.status === 'todo' && !task.assignee && !this.isBlocked(task)) this._scheduleAuto();
  }

  _publishWorkers() {
    this.relay._broadcast({ type: 'task_workers', workers: this.store.workers() });
  }

  /** 还没送达的派活消息撤掉（直接认领、改派、释放、取消时）。 */
  _dropPendingDispatch(task) {
    if (task.dispatch && !task.dispatch.delivered) this.relay._agents?.cancelTaskMessage(task.dispatch.messageId);
  }

  // ── 派活 ─────────────────────────────────────────────────────

  _dispatchText(task, kind, note, to) {
    const head = `# ${task.id} ${task.title}（${task.priority}）`;
    const parts = [head, task.doc && documentLine(task.doc, to.machineId), task.body || ''];
    if (kind === 'handoff') {
      if (note) parts.push(`交接备注：${note}`);
      const recent = task.events.slice(-HANDOFF_EVENTS)
        .map(e => `- ${new Date(e.at).toISOString()} ${e.actor} ${e.kind}${e.text ? `：${e.text.split('\n')[0].slice(0, 300)}` : ''}`);
      if (recent.length) parts.push(`最近的事件：\n${recent.join('\n')}`);
    } else if (kind === 'review') {
      if (task.assignee) parts.push(`认领者：${refText(task.assignee)}`);
      if (task.result) parts.push(`结论：${task.result}`);
      if (note) parts.push(`说明：${note}`);
    } else if (kind === 'changes') {
      parts.push(`review 意见：${note || '（未写）'}`);
    }
    return parts.filter(Boolean).join('\n\n').slice(0, MAX_TEXT);
  }

  /**
   * 生成派活消息并记进 task.dispatch。消息当场失败（shell 会话）时按失败处理。
   * from = 发起的 agent 会话（人与自动指派为 null，fromUser 为人 / 任务主人）。
   */
  _sendDispatch(task, kind, to, { from = null, fromUser = null, note = null, id = undefined,
    workerLaunchId = this.relay._workerSpawns.launchId(to.machineId, to.sessionId) } = {}) {
    const messageId = id ?? newId('m');
    const text = this._dispatchText(task, kind, note, to);
    const t = this._commit(task, { pendingAssignment: null, dispatch: { messageId, kind, at: this.now(), delivered: false,
      ...(from ? { from: normRef(from) } : {}), ...(workerLaunchId && { workerLaunchId }) } },
      id ? [] : [{ actor: SYSTEM, kind: 'dispatched', text: `${kind} 消息 ${messageId} → ${refText(to)}`, code: 'task_dispatched', params: { kind, messageId, target: refText(to) } }]);
    this.relay._agents.createTaskMessage({
      id: messageId, from, fromUser: from ? null : (fromUser || task.owner), to, principal: task.owner,
      text, taskId: task.id, taskKind: kind, workerLaunchId,
    });
    return t;
  }

  /** 消息模块的状态变化（agent-messaging._changed 调用）。只认当前这条派活消息。 */
  onTaskMessageChanged(m) {
    const t = this.store.get(m.taskId);
    if (t?.summaryDelivery && ['delivered', 'replied', 'unknown'].includes(m.status)) {
      const delivery = t.summaryDelivery;
      if (delivery.parts.some(p => p.id === m.id && !p.delivered)) {
        const parts = delivery.parts.map(p => p.id === m.id ? { id: p.id, delivered: true } : p);
        this.store.setSummaryDelivery(t, { ...delivery, parts });
      }
    }
    if (!t || t.dispatch?.messageId !== m.id) return;
    this._applyMessageStatus(t, m);
  }

  _applyMessageStatus(task, m) {
    if (!task.dispatch || task.dispatch.delivered) return;
    const { kind } = task.dispatch;
    const takes = (kind === 'assign' || kind === 'handoff') && task.status === 'todo' && sameRef(task.assignee, m.to);
    if (m.status === 'delivered' || m.status === 'replied' || m.status === 'unknown') {
      const events = [];
      const patch = { dispatch: { ...task.dispatch, delivered: true } };
      if (m.status === 'unknown') {
        events.push({ actor: SYSTEM, kind: 'note', text: '派活消息已粘贴但没收到回执，按已送达处理（对方可能没收到）', code: 'task_dispatch_no_receipt' });
      }
      if (takes) {
        patch.status = 'in_progress';
        patch.claimedAt = this.now();
        events.push({ actor: agentActor(task.owner, m.to), kind: 'claimed', text: '派活消息已送达', code: 'task_dispatch_delivered' });
      }
      this._commit(task, patch, events);
      return;
    }
    if (m.status !== 'undeliverable' && m.status !== 'expired') return;
    if (m.reason === 'canceled') return;              // 自己撤的
    const reason = m.reason || m.status;
    const patch = { dispatch: null };
    if (takes) patch.assignee = null;
    const set = this._failedTargets.get(task.id) || new Set();
    set.add(workerKey(m.to.machineId, m.to.sessionId));
    this._failedTargets.set(task.id, set);
    this._commit(task, patch, [{ actor: SYSTEM, kind: 'dispatch_failed', text: `${kind} 消息没送到 ${refText(m.to)}：${reason}`, code: 'task_dispatch_failed', params: { kind, target: refText(m.to), reason } }]);
  }

  /** 对派活消息的回复（显式或 Stop 自动回复）：记成任务的 report 事件。 */
  onTaskReply(m, text, { auto }) {
    const t = this.store.get(m.taskId);
    if (!t) return;
    // 只认当前这次派发：回答来自当前派活消息、或来自当前认领者才算汇报（相当于 Orca 要求 worker_done 带对
    // taskId + dispatchId）。改派 / 交接之后，旧会话迟到的回答只记一条 note —— 不算汇报，也不推给建任务的会话
    if (t.dispatch?.messageId !== m.id && !sameRef(t.assignee, m.to)) {
      this._commit(t, {}, [{
        actor: agentActor(t.owner, m.to), kind: 'note',
        text: `（已不负责这个任务，迟到的回答不算汇报）${text.slice(0, STALE_REPORT_CHARS)}`,
      }]);
      return;
    }
    this._commit(t, {}, [{ actor: agentActor(t.owner, m.to), kind: 'report', text: `${auto ? '（自动回复）' : ''}${text}` }]);
  }

  /** 把任务派给某会话（新指派或交接）：assignee 换人、回 todo、发派活消息。 */
  _assign(task, r, entry, who, { kind = 'assign', note = null } = {}) {
    this._dropPendingDispatch(task);
    const prev = task.assignee;
    const pendingAssignment = { kind, note, ...this._dispatchFrom(who) };
    const t = this._commit(task, { status: 'todo', ...this._assigneePatch(r, entry), handedBy: this._handover(who), dispatch: null, pendingAssignment }, [{
      actor: who.name, kind: kind === 'handoff' ? 'handoff' : 'assigned',
      text: `${kind === 'handoff' && prev ? `${refText(prev)} → ` : '→ '}${refText(r)}${note ? `：${note}` : ''}`,
    }]);
    this._reconcileAssignment(t);
    return t;
  }

  _reconcileAssignment(task) {
    if (task.status !== 'todo') return;
    if (!task.assignee) {
      if (task.auto && !this.isBlocked(task)) this._scheduleAuto();
      return;
    }
    const target = task.assignee;
    if (this.isBlocked(task)) {
      if (task.dispatch && !task.dispatch.delivered) {
        const from = task.createdBy.ref ?? null;
        this._dropPendingDispatch(task);
        this._commit(task, { dispatch: null, pendingAssignment: { kind: 'assign', from, fromUser: task.owner } });
      }
      return;
    }
    const pending = task.pendingAssignment;
    if (!pending || !this._sessionEntry(target) || !this._capable(target.machineId)) return;
    if (!this._dispatchAllowed(task, target, pending.from)) return this._denyDispatch(task, target, pending.kind);
    this._sendDispatch(task, pending.kind, normRef(target), pending);
  }

  _dispatchAllowed(task, target, from) {
    if (effectiveOwner(target.machineId, target.sessionId)?.owner !== task.owner) return false;
    if (!from) return true;
    return effectiveOwner(from.machineId, from.sessionId)?.owner === task.owner
      && (from.machineId === target.machineId || !isRestrictedToLocal(this.relay, from.machineId));
  }

  _denyDispatch(task, target, kind) {
    this._commit(task, { ...(kind === 'assign' || kind === 'handoff' ? { assignee: null } : {}),
      pendingAssignment: null, dispatch: null }, [{ actor: SYSTEM, kind: 'dispatch_failed',
      text: '会话不存在或无权访问', code: 'task_dispatch_failed', params: { kind, target: refText(target), reason: 'not_found' } }]);
  }

  // ── 状态机（设计 2.2 节） ─────────────────────────────────────

  /**
   * 状态迁移的计划：{ patch, events, after }，after = 提交后要发的派活（review / changes）。
   * who: { human: true, name, browser } 或 { human: false, name: actor, caller }。
   */
  _statusPlan(task, to, who, { note = null, reviewer } = {}) {
    if (!STATUSES.includes(to)) throw bad(`status 只能是 ${STATUSES.join(' / ')}`);
    const from = task.status;
    if (['in_progress', 'in_review', 'done'].includes(to)) this._requireReady(task);
    if (to === 'done') this._requireChildrenDone(task);
    const isAssignee = !who.human && sameRef(task.assignee, who.caller);
    const ev = (kind, text = note) => ({ actor: who.name, kind, ...(text ? { text } : {}) });
    if (from === to) return { patch: {}, events: [], after: null };
    if (TERMINAL.has(from)) {
      if (to !== 'todo' || !who.human) throw badTransition(`${from} 的任务只能由人重开（→ todo）`);
      this._openParent(task.owner, task.parentId);
      if (this.store.openCount(task.owner) >= this.store.openLimit) {
        throw new AgentError('rate_limited', `未结束的任务已达上限 ${this.store.openLimit}`);
      }
      return { patch: { status: 'todo', assignee: null, dispatch: null }, events: [ev('reopened')], after: null, drop: true };
    }
    if (to === 'canceled') {
      if (!who.human && !sameRef(task.createdBy?.ref, who.caller)) throw badTransition('只有人或建任务的那个会话能取消任务');
      return { patch: { status: 'canceled' }, events: [ev('canceled')], after: null, drop: true };
    }
    if (to === 'todo') {
      if (!who.human && !(isAssignee && from === 'in_progress')) throw badTransition('只有当前认领者能释放进行中的任务');
      return { patch: { status: 'todo', assignee: null, dispatch: null }, events: [ev('released')], after: null, drop: true };
    }
    if (to === 'in_progress') {
      if (from === 'in_review') {
        if (!who.human) throw badTransition('in_review 的任务由 reviewer 用 review 打回');
        return this._verdictPlan(task, 'changes', who, note);
      }
      if (!who.human) throw badTransition('认领 todo 任务请用 claim');
      return { patch: { status: 'in_progress', claimedAt: this.now() }, events: [ev('claimed')], after: null };
    }
    if (to === 'in_review') {
      if (!who.human && !(isAssignee && from === 'in_progress')) throw badTransition('只有当前认领者能把进行中的任务提交 review');
      let rv = reviewer !== undefined ? reviewer : task.reviewer;
      if (rv === null) rv = 'human';                 // 没指定 reviewer 时交给人审
      if (isRef(rv)) {
        if (sameRef(rv, task.assignee)) throw badTransition('认领者不能审自己');
        this._checkTarget(task, rv, who);
      }
      const patch = { status: 'in_review', reviewer: isRef(rv) ? normRef(rv) : rv };
      const reviewEvent = note
        ? { actor: who.name, kind: 'review_requested', text: note }
        : isRef(rv)
          ? { actor: who.name, kind: 'review_requested', text: `reviewer ${refText(rv)}`, code: 'task_reviewer', params: { reviewer: refText(rv) } }
          : { actor: who.name, kind: 'review_requested', text: 'reviewer：人', code: 'task_reviewer_human' };
      return { patch, events: [reviewEvent], after: isRef(rv) ? { kind: 'review', to: normRef(rv), note } : null };
    }
    // to === 'done'
    if (from === 'in_review') {
      if (!who.human) throw badTransition('in_review 的任务由 reviewer 用 review 通过');
      return this._verdictPlan(task, 'approve', who, note);
    }
    if (!who.human) {
      if (!(isAssignee && from === 'in_progress')) throw badTransition('只有当前认领者能完成进行中的任务');
      const rv = reviewer !== undefined ? reviewer : task.reviewer;
      if (rv !== null) throw badTransition('这个任务需要 review：请改成 in_review');
    }
    return { patch: { status: 'done' }, events: [ev('done')], after: null, drop: true };
  }

  /** in_review 上的裁决：approve → done；changes → in_progress，并把意见派回认领者。 */
  _verdictPlan(task, verdict, who, note) {
    if (task.status !== 'in_review') throw badTransition(`任务 ${task.id} 不在 in_review`);
    this._requireReady(task);
    if (verdict === 'approve') {
      this._requireChildrenDone(task);
      return { patch: { status: 'done' }, events: [{ actor: who.name, kind: 'approved', ...(note ? { text: note } : {}) }], after: null, drop: true };
    }
    const to = task.assignee;
    // 机器只是暂时不在：意见先排着，它连上再发
    const reachable = to && ((this._sessionEntry(to) && this._capable(to.machineId)) || this.relay._agents.awaitsMachine(to));
    const back = reachable ? { kind: 'changes', to: normRef(to), note } : null;
    if (back) this._requireUnleased(back.to);
    return {
      patch: { status: 'in_progress' }, events: [{ actor: who.name, kind: 'changes_requested', ...(note ? { text: note } : {}) }],
      after: back, drop: true,
    };
  }

  _requireChildrenDone(task) {
    if (task.progress.done !== task.progress.total) throw new AgentError('children_unfinished', '必须先完成子任务');
  }

  /** 执行计划：撤掉未送达的派活、提交、再发 review / changes 派活。 */
  _runPlan(task, plan, who, extraPatch = {}) {
    if (plan.drop) this._dropPendingDispatch(task);
    let t = this._commit(task, { ...extraPatch, ...plan.patch }, plan.events);
    if (plan.after) t = this._sendDispatch(t, plan.after.kind, plan.after.to, { ...this._dispatchFrom(who), note: plan.after.note });
    return t;
  }

  /** 派活消息的发起方：agent → from 为它的会话；人 → fromUser；自动指派 → fromUser 缺省为任务主人。 */
  _dispatchFrom(who) {
    if (!who.human) return { from: normRef(who.caller), fromUser: null };
    return { from: null, fromUser: who.auto ? null : who.name };
  }

  /**
   * update（agent 与浏览器共用）：status / note / result / reviewer / handoffTo，人还能改 title / body / priority / folderId。
   * 合在一次提交里（一行日志、version 只加 1）。
   */
  _update(task, who, f) {
    if (f.ifVersion != null && f.ifVersion !== task.version) throw conflict(task);
    checkText(f.note, 'note');
    checkText(f.result, 'result');
    if (f.reviewer !== undefined) checkReviewerShape(f.reviewer);
    const isAssignee = !who.human && sameRef(task.assignee, who.caller);
    const patch = {};
    const events = [];
    if (f.parentId !== undefined || f.blockedBy !== undefined) {
      if (!who.human && !isAssignee && !sameRef(task.createdBy.ref, who.caller)) throw badTransition('只有负责人或创建者能改任务关系');
      if (f.parentId !== undefined) patch.parentId = f.parentId;
      if (f.blockedBy !== undefined) patch.blockedBy = dependencyIds(f.blockedBy);
      const changed = { ...task, ...patch };
      this._checkLinks(task.owner, [changed]);
      if (changed.parentId !== task.parentId) this._openParent(task.owner, changed.parentId);
      if ((f.status ?? task.status) !== 'todo' && (f.status ?? task.status) !== 'canceled') this._requireReady(changed);
    }
    if (who.human) {
      if (f.title !== undefined) { checkTitle(f.title); patch.title = f.title; }
      if (f.body !== undefined) { checkText(f.body, 'body'); patch.body = f.body; }
      if (f.priority !== undefined) { checkPriority(f.priority); patch.priority = f.priority; }
      if (f.folderId !== undefined) patch.folderId = this._chosenFolder(who, task.owner, f.folderId) ?? NO_PROJECT;
    }
    if (f.result !== undefined) {
      if (!who.human && !isAssignee) throw badTransition('只有当前认领者能写结论');
      patch.result = f.result;
    }
    if (f.handoffTo !== undefined) {
      if (TERMINAL.has(task.status) || task.status === 'in_review') throw badTransition(`${task.status} 的任务不能交接`);
      if (!who.human && !isAssignee) throw badTransition('只有当前认领者能交接');
      if (sameRef(f.handoffTo, task.assignee)) throw badTransition('交接对象就是当前认领者');
      const entry = this._checkTarget(task, f.handoffTo, who);
      if (Object.keys(patch).length) this._commit(task, patch);
      return this._assign(this.store.get(task.id), f.handoffTo, entry, who, { kind: task.assignee ? 'handoff' : 'assign', note: f.note || null });
    }
    const statusChange = f.status !== undefined && f.status !== task.status;
    if (f.reviewer !== undefined && !statusChange) {
      if (!who.human && !isAssignee && !sameRef(task.createdBy?.ref, who.caller)) throw badTransition('只有认领者或建任务的会话能改 reviewer');
      if (isRef(f.reviewer)) {
        if (sameRef(f.reviewer, task.assignee)) throw badTransition('认领者不能审自己');
        this._checkTarget(task, f.reviewer, who);
      }
      patch.reviewer = isRef(f.reviewer) ? normRef(f.reviewer) : f.reviewer;
    }
    if (statusChange) {
      const plan = this._statusPlan({ ...task, ...patch }, f.status, who, { note: f.note || null, reviewer: f.reviewer });
      return this._runPlan(task, plan, who, patch);
    }
    if (f.note) events.push({ actor: who.name, kind: 'note', text: f.note });
    if (!Object.keys(patch).length && !events.length) return task;
    const t = this._commit(task, patch, events);
    if (patch.blockedBy) this._reconcileAssignment(t);
    return t;
  }

  // ── agent 请求 ───────────────────────────────────────────────

  /** agent_task_* / agent_suggest_target（agent-messaging._task 调用，抛 AgentError 由它回 error）。 */
  handleAgent(caller, msg) {
    const who = { human: false, caller, name: agentActor(caller.principal, caller) };
    switch (msg.type) {
      case 'agent_task_list': return this._agentList(caller, msg.filter);
      case 'agent_task_get': return { task: full(this._agentTask(caller, msg.id), { eventLimit: AGENT_EVENT_LIMIT }) };
      case 'agent_task_create': return { task: full(this._create(who, msg), { eventLimit: AGENT_EVENT_LIMIT }) };
      case 'agent_task_fanout': return this._fanout(who, msg);
      case 'agent_spawn': return this.spawnTask(this._agentTask(caller, msg.taskId), caller, msg.name);
      case 'agent_task_claim': return this._claim(caller, who, msg);
      case 'agent_task_update': {
        const t = this._agentTask(caller, msg.id);
        if (msg.ifVersion != null && !Number.isInteger(msg.ifVersion)) throw bad('ifVersion 必须是整数');
        return { task: full(this._update(t, who, msg), { eventLimit: AGENT_EVENT_LIMIT }) };
      }
      case 'agent_task_review': {
        const t = this._agentTask(caller, msg.id);
        if (msg.verdict !== 'approve' && msg.verdict !== 'changes') throw bad('verdict 只能是 approve / changes');
        checkText(msg.note, 'note');
        if (sameRef(t.assignee, caller)) throw badTransition('认领者不能审自己');
        if (!sameRef(t.reviewer, caller)) throw badTransition('只有这个任务的 reviewer 会话能审');
        const plan = this._verdictPlan(t, msg.verdict, who, msg.note || null);
        return { task: full(this._runPlan(t, plan, who), { eventLimit: AGENT_EVENT_LIMIT }) };
      }
      case 'agent_task_suggest': {
        const t = msg.id != null ? this._agentTask(caller, msg.id) : null;
        const req = t ? t.requirements : cleanRequirements(msg.requirements);
        const { sessions, machines } = this._suggest(caller.principal, req, (m, s) => canReach(caller, m, s), true, t);
        return { sessions: withoutCodes(sessions), machines: withoutCodes(machines) };
      }
      case 'agent_task_worker': {
        if (typeof msg.on !== 'boolean') throw bad('on 必须是 true / false');
        if (this.store.setWorker(caller.machineId, caller.sessionId, msg.on)) {
          this._publishWorkers();
          if (msg.on) this._scheduleAuto();
        }
        return { machineId: caller.machineId, sessionId: caller.sessionId, on: msg.on };
      }
      case 'agent_suggest_target': {
        if (!PURPOSES.has(msg.purpose)) throw bad(`purpose 只能是 ${[...PURPOSES].join(' / ')}`);
        const req = cleanRequirements(msg.requirements);
        return { machines: withoutCodes(this._rankMachines(caller.principal, msg.purpose, req, (m, s) => canReach(caller, m, s), true)),
          ...(msg.purpose === 'migrate' ? { rebalanceSuggestions: this.relay._migrations.agentSuggestions(caller) } : {}) };
      }
      default: throw bad(`未知请求 ${msg.type}`);
    }
  }

  _agentList(caller, rawFilter) {
    const f = rawFilter && typeof rawFilter === 'object' ? rawFilter : {};
    const statuses = Array.isArray(f.status) ? f.status.filter(s => STATUSES.includes(s)) : null;
    const query = str(f.query) ? f.query.toLowerCase() : null;
    const out = [];
    for (const t of this.store.all()) {
      if (t.owner !== caller.principal) continue;
      if (statuses?.length ? !statuses.includes(t.status) : (!f.includeDone && TERMINAL.has(t.status))) continue;
      if (f.mine && !sameRef(t.assignee, caller)) continue;
      if (query && ![t.id, t.title, t.body].some(x => String(x || '').toLowerCase().includes(query))) continue;
      out.push(t);
    }
    out.sort((a, b) => (PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]) || (a.createdAt - b.createdAt));
    return { tasks: out.slice(0, LIST_MAX).map(summary), truncated: out.length > LIST_MAX };
  }

  /** 建任务（agent 与浏览器共用）。给了指派就立即派活；目标不合格时整条失败、不留半个任务。 */
  _draft(who, msg, assign) {
    checkTitle(msg.title);
    checkText(msg.body, 'body');
    checkPriority(msg.priority);
    if (assign != null && assign !== 'auto' && !isRef(assign)) throw bad('指派对象只能是 {machineId, sessionId} 或 "auto"');
    const reviewer = msg.reviewer === undefined ? (who.human ? 'human' : null) : msg.reviewer;
    checkReviewerShape(reviewer);
    const requirements = cleanRequirements(msg.requirements);
    const doc = who.human && msg.doc != null ? taskDocument(msg.doc) : null;
    if (doc === undefined) throw bad('doc 须是 {machineId, path, name} 或 {url, name}');
    const owner = who.human ? who.name : who.caller.principal;
    const draft = { owner, status: 'todo', assignee: null };
    const entry = isRef(assign) ? this._checkTarget(draft, assign, who) : null;
    if (isRef(reviewer)) {
      if (sameRef(reviewer, assign)) throw badTransition('认领者不能审自己');
      this._checkTarget(draft, reviewer, who);
    }
    const projectScope = who.human ? null : this._projectScope(owner, who.caller);
    return {
      owner, title: msg.title, body: msg.body || '', doc, priority: msg.priority,
      createdBy: { user: owner, ...(who.human ? {} : { ref: normRef(who.caller) }) },
      creatorTitle: who.human ? null : sessionName(this._sessionEntry(who.caller)),
      folderId: who.human ? this._chosenFolder(who, owner, msg.folderId ?? null) : projectScope?.folderId ?? null,
      reviewer: isRef(reviewer) ? normRef(reviewer) : reviewer, requirements,
      auto: assign === 'auto' || msg.auto === true,
      localOnlyMachine: !who.human && who.caller.shared ? who.caller.machineId : null,
      projectScope,
      parentId: msg.parentId ?? null, blockedBy: msg.blockedBy === undefined ? [] : dependencyIds(msg.blockedBy),
      ...(entry && { ...this._assigneePatch(assign, entry), handedBy: this._handover(who) }),
      pendingAssignment: entry ? { kind: 'assign', ...this._dispatchFrom(who) } : null,
    };
  }

  _checkQuota(who, owner, count) {
    if (this.store.openCount(owner) + count > this.store.openLimit) {
      throw new AgentError('rate_limited', `未结束的任务已达上限 ${this.store.openLimit}`, '先清理一些已经不做的任务');
    }
    if (!who.human && !this.store.takeCreateQuota(workerKey(who.caller.machineId, who.caller.sessionId), count)) {
      throw new AgentError('rate_limited', '每个会话每小时最多建 30 个任务', '稍后再建');
    }
  }

  _checkLinks(owner, changes) {
    validateGraph(this.store.all().filter(t => t.owner === owner), changes);
  }

  _openParent(owner, id) {
    if (id === null) return;
    const parent = this.store.get(id);
    if (!parent || parent.owner !== owner) throw notFound();
    if (TERMINAL.has(parent.status)) throw badTransition('已结束的父任务不能添加子任务');
  }

  _startDraft(t, who) {
    this._publish(t);
    if (t.pendingAssignment) {
      this._commit(t, {}, [{ actor: who.name, kind: 'assigned', text: '→ ' + refText(t.assignee) }]);
      this._reconcileAssignment(t);
    }
    return t;
  }

  _create(who, msg) {
    const fields = this._draft(who, msg, who.human ? msg.assign : msg.assignTo);
    if (fields.parentId !== null || fields.blockedBy.length) {
      this._checkLinks(fields.owner, [{ ...fields, id: this.store.nextId() }]);
      this._openParent(fields.owner, fields.parentId);
    }
    this._checkQuota(who, fields.owner, 1);
    const t = this.store.create(fields, { actor: who.name, kind: 'created' });
    if (t.parentId) this._parentChanged(t.parentId);
    return this._startDraft(t, who);
  }

  _fanout(who, msg) {
    if (!msg || !Array.isArray(msg.children) || !msg.children.length) throw bad('children 必须是非空的子任务列表');
    if ((msg.parentId != null) === (msg.title != null)) throw bad('请提供父任务号，或新父任务的标题');
    const owner = who.human ? who.name : who.caller.principal;
    const fields = [];
    let parentId = msg.parentId;
    if (parentId != null) this._openParent(owner, parentId);
    else {
      parentId = this.store.nextId();
      const parent = this._draft(who, { title: msg.title, folderId: msg.folderId }, null);
      if (!who.human) {
        Object.assign(parent, this._assigneePatch(who.caller, this._sessionEntry(who.caller)), { status: 'in_progress' });
      }
      fields.push(parent);
    }
    const keys = new Map();
    for (const [index, child] of msg.children.entries()) {
      if (!child || !str(child.key) || keys.has(child.key) || /^T-\d+$/.test(child.key)) {
        throw bad('子任务 key 必须唯一，且不能与任务号混淆');
      }
      keys.set(child.key, this.store.nextId(index + fields.length));
    }
    for (const child of msg.children) {
      const draft = this._draft(who, { ...child, parentId }, child.assignTo ?? 'auto');
      draft.blockedBy = draft.blockedBy.map(id => keys.get(id) ?? id);
      fields.push(draft);
    }
    this._checkLinks(owner, fields.map((draft, i) => ({ ...draft, id: this.store.nextId(i) })));
    this._checkQuota(who, owner, fields.length);
    const created = this.store.createBatch(fields, { actor: who.name, kind: 'created' });
    const children = created.filter(t => t.parentId === parentId);
    this._parentChanged(parentId);
    for (const child of children) this._startDraft(child, who);
    return { parent: full(this.store.get(parentId)), tasks: children.map(t => full(t)) };
  }

  /** 认领：指定任务号，或 next（在同一个同步段里挑最合适的 todo 并认领）。 */
  _claim(caller, who, msg) {
    this._requireUnleased(caller);
    if (!msg.allowMultiple) {
      const busy = this.store.all().find(t => t.status === 'in_progress' && sameRef(t.assignee, caller));
      if (busy) {
        throw new AgentError('busy', `你已经在做 ${busy.id}`, '做完或释放后再领；确实要同时做多个时加 allowMultiple', { tasks: [busy.id] });
      }
    }
    let task;
    if (msg.next) {
      task = this._pickNext(caller, msg.filter);
      if (!task) return { task: null };
    } else {
      task = this._agentTask(caller, msg.id);
      this._requireReady(task);
      if (task.status !== 'todo' || (task.assignee && !sameRef(task.assignee, caller))) throw conflict(task);
    }
    this._dropPendingDispatch(task);
    const entry = this._sessionEntry(caller);
    const t = this._commit(task, {
      status: 'in_progress', ...this._assigneePatch(caller, entry), handedBy: task.assignee ? task.handedBy : null,
      claimedAt: this.now(), dispatch: null, pendingAssignment: null,
    }, [{ actor: who.name, kind: 'claimed' }]);
    return { task: full(t, { eventLimit: AGENT_EVENT_LIMIT }) };
  }

  /** claim --next 的挑选：主人的、没人认领（或已派给自己）的 todo；硬条件不满足的跳过；优先级 → 打分 → 先建先领。 */
  _pickNext(caller, rawFilter) {
    const f = rawFilter && typeof rawFilter === 'object' ? rawFilter : {};
    const query = str(f.query) ? f.query.toLowerCase() : null;
    const self = this._sessionInput(caller.machineId, this._sessionEntry(caller));
    const scored = [];
    for (const t of this.store.all()) {
      if (t.owner !== caller.principal || t.status !== 'todo') continue;
      if (this.isBlocked(t)) continue;
      if (t.assignee && !sameRef(t.assignee, caller)) continue;
      if (query && ![t.id, t.title, t.body].some(x => String(x || '').toLowerCase().includes(query))) continue;
      const [c] = rankSessions({
        sessions: [{ ...self, phase: 'idle', busy: false, owner: caller.principal }], requirements: t.requirements,
        principal: caller.principal, now: this.now(),
      });
      if (c.blockers.length) continue;
      scored.push({ t, score: c.score });
    }
    scored.sort((a, b) => (PRIORITY_ORDER[a.t.priority] - PRIORITY_ORDER[b.t.priority]) || (b.score - a.score)
      || (a.t.createdAt - b.t.createdAt) || (a.t.id < b.t.id ? -1 : 1));
    return scored[0]?.t || null;
  }

  // ── 推荐（placement.js 的输入从这里拼） ──────────────────────

  /** 会话有没有正在做（或已派给它、还没送达）的任务 —— 推荐与自动指派的「没有 in_progress 任务」。 */
  _isBusy(machineId, sessionId) {
    const r = { machineId, sessionId };
    return this.store.all().some(t => sameRef(t.assignee, r)
      && (t.status === 'in_progress' || (t.status === 'todo' && t.dispatch && !t.dispatch.delivered)));
  }

  _sessionInput(machineId, s) {
    const sessionId = sessionIdOf(s);
    const m = this.relay.machines.get(machineId);
    const ph = this._phases.get(workerKey(machineId, sessionId));
    return {
      machineId, sessionId, phase: s?.phase || 'unknown', agent: s?.agent || 'unknown', cwd: s?.cwd || '',
      owner: effectiveOwner(machineId, sessionId)?.owner || null, capabilities: m?.capabilities || [],
      busy: this._isBusy(machineId, sessionId), idleSince: ph && ph.phase === 'idle' ? ph.since : null, stats: m?.stats || null,
    };
  }

  acceptsWork(machineId, sessionId, entry) {
    return this.store.isWorker(machineId, sessionId) && this.relay._workerSpawns.matches(machineId, sessionId, entry);
  }

  hasSessionRef(machineId, sessionId) {
    const ref = { machineId, sessionId };
    return this.store.all().some(task => [task.createdBy.ref, task.handedBy?.ref, task.assignee, task.reviewer,
      task.pendingAssignment?.from, task.dispatch?.from].some(r => sameRef(r, ref)));
  }

  /** canSee(machineId, sessionId, entry) 为真的在线会话。 */
  _sessionInputs(canSee) {
    const out = [];
    for (const [machineId, m] of this.relay.machines) {
      for (const s of m.sessions || []) {
        const sid = sessionIdOf(s);
        if (sid && canSee(machineId, sid, s) && !this.relay._migrations.blockingMigration(machineId, sid)) {
          out.push(this._sessionInput(machineId, s));
        }
      }
    }
    return out;
  }

  _rankMachines(principal, purpose, requirements, canSee, mineOnly) {
    const machines = [];
    for (const [machineId, m] of this.relay.machines) {
      const visible = (m.sessions || []).filter(s => sessionIdOf(s) && canSee(machineId, sessionIdOf(s)));
      const load = this.relay._visibleLoad(machineId, canSee);
      const mine = this.relay._defaultOwnerOf(machineId) === principal
        || (m.sessions || []).some(s => effectiveOwner(machineId, sessionIdOf(s))?.owner === principal);
      machines.push({
        machineId, online: true, capabilities: m.capabilities || [], stats: m.stats || null, running: load.running, mine,
        cwds: visible.map(s => s.cwd).filter(Boolean),
      });
    }
    return rankMachines({ machines, purpose, requirements, mineOnly });
  }

  _suggest(principal, requirements, canSee, mineOnly, task = null) {
    const dirs = task && this.projectDirectories(task);
    const sessions = this._sessionInputs((m, s, entry) => canSee(m, s, entry) && (!task || this.inProject(task, m, s, entry)));
    const machines = this._rankMachines(principal, 'task', requirements, canSee, mineOnly);
    if (dirs) {
      for (const c of machines) if (!dirs.has(c.machineId)) note(c, 'blocker', '不在这个任务的项目里', 'place_not_in_project');
      machines.sort((x, y) => Number(x.blockers.length > 0) - Number(y.blockers.length > 0));
    }
    return { sessions: rankSessions({ sessions, requirements, principal, now: this.now() }), machines };
  }

  // ── 浏览器请求 ───────────────────────────────────────────────

  /** 看板请求（relay._authorize 已按 BROWSER_POLICY 校验过任务归属与会话可见性）。错误一律回 task_error。 */
  handleBrowser(browser, msg) {
    const who = { human: true, name: browser.user.username, browser };
    const failed = e => {
      if (!(e instanceof AgentError)) throw e;
      const t = str(msg.taskId) ? this.store.get(msg.taskId) : null;
      this.relay._sendTo(browser, {
        type: 'task_error', ...(msg.requestId != null ? { requestId: msg.requestId } : {}),
        ...(str(msg.taskId) ? { taskId: msg.taskId } : {}),
        error: { ...(e.extra || {}), code: e.code, message: e.message },
        ...(e.code === 'conflict' && t ? { task: full(t) } : {}),
      });
    };
    try {
      const result = this._browserRequest(browser, who, msg);
      if (result instanceof Promise) result.catch(e => this.relay._safely('task request', () => failed(e)));
    } catch (e) { failed(e); }
  }

  _browserRequest(browser, who, msg) {
    const reply = (task) => this.relay._sendTo(browser, { type: 'task_result', requestId: msg.requestId, task: full(task) });
    const task = () => {
      const t = this.store.get(msg.taskId);
      if (!t || !this._browserSees(browser, t.owner)) throw notFound(msg.taskId);
      return t;
    };
    switch (msg.type) {
      case 'list_tasks': {
        const includeDone = msg.filter?.includeDone !== false;
        this.relay._sendTo(browser, this.listMessage({ includeDone }));
        return;
      }
      case 'get_task': {
        // 定向回给请求的浏览器；带了 requestId 就原样带回（前端可据此配对，广播的 task 推送没有它）
        const t = task();
        this.relay._sendTo(browser, { type: 'task', task: full(t), ...(msg.requestId != null ? { requestId: msg.requestId } : {}) });
        return;
      }
      case 'create_task': reply(this._create(who, msg)); return;
      case 'spawn_worker': {
        const t = task();
        if (t.owner !== browser.user.username) throw notFound();
        return this.spawnTask(t).then(result =>
          this.relay._sendTo(browser, { type: 'task_result', requestId: msg.requestId, ...result }));
      }
      case 'fanout_tasks': {
        const graph = this._fanout(who, msg);
        this.relay._sendTo(browser, { type: 'task_fanout_result', requestId: msg.requestId, ...graph });
        return;
      }
      case 'update_task': {
        const t = task();
        if (!Number.isInteger(msg.ifVersion)) throw bad('update_task 必须带 ifVersion');
        reply(this._update(t, who, msg));
        return;
      }
      case 'assign_task': reply(this._browserAssign(task(), who, msg)); return;
      case 'review_task': {
        if (msg.verdict !== 'approve' && msg.verdict !== 'changes') throw bad('verdict 只能是 approve / changes');
        checkText(msg.note, 'note');
        const t = task();
        const plan = this._verdictPlan(t, msg.verdict, who, msg.note || null);
        reply(this._runPlan(t, plan, who));
        return;
      }
      case 'set_task_worker': {
        if (typeof msg.on !== 'boolean') throw bad('on 必须是 true / false');
        if (this.store.setWorker(msg.machineId, msg.sessionId, msg.on)) {
          this._publishWorkers();
          if (msg.on) this._scheduleAuto();
        } else {
          this.relay._sendTo(browser, { type: 'task_workers', workers: this.store.workers() });
        }
        this.relay._sendTo(browser, { type: 'task_result', requestId: msg.requestId });
        return;
      }
      case 'suggest_task': {
        const t = task();
        const r = this._suggest(t.owner, t.requirements, (m, s) => this.relay._canAccess(browser, m, s), false, t);
        this.relay._sendTo(browser, { type: 'task_suggestions', requestId: msg.requestId, taskId: t.id, ...r });
        return;
      }
      case 'suggest_machines': {
        if (msg.purpose !== 'new_session') throw bad('purpose 只能是 new_session');
        const req = cleanRequirements(msg.requirements);
        const machines = this._rankMachines(who.name, 'new_session', req, (m, s) => this.relay._canAccess(browser, m, s), false);
        this.relay._sendTo(browser, { type: 'machine_suggestions', requestId: msg.requestId, purpose: msg.purpose, machines });
        return;
      }
      default: throw bad(`未知请求 ${msg.type}`);
    }
  }

  /** assign_task：指定会话（todo → 指派；in_progress → 交接）或 auto: true（交给自动指派）。 */
  _browserAssign(t, who, msg) {
    if (msg.ifVersion != null && msg.ifVersion !== t.version) throw conflict(t);
    checkText(msg.note, 'note');
    if (msg.auto === true) {
      if (t.status !== 'todo') throw badTransition('只有 todo 的任务能交给自动指派');
      this._dropPendingDispatch(t);
      return this._commit(t, { auto: true, assignee: null, dispatch: null },
        [{ actor: who.name, kind: 'note', text: '交给自动指派（等空闲的接活会话）', code: 'task_auto_assign_waiting' }]);
    }
    const r = { machineId: msg.machineId, sessionId: msg.sessionId };
    if (t.status !== 'todo' && t.status !== 'in_progress') throw badTransition(`${t.status} 的任务不能指派`);
    if (sameRef(r, t.assignee) && t.status === 'in_progress') throw badTransition('已经是它在做');
    const entry = this._checkTarget(t, r, who);
    const kind = t.status === 'in_progress' && t.assignee ? 'handoff' : 'assign';
    return this._assign(t, r, entry, who, { kind, note: msg.note || null });
  }

  /** tasks 全量（浏览器连上、list_tasks）。可见性在 relay 的 PROJECTIONS.tasks 里按用户过滤。 */
  listMessage({ includeDone = true } = {}) {
    return {
      type: 'tasks',
      tasks: this.store.all().filter(t => includeDone || !TERMINAL.has(t.status)).map(summary),
      workers: this.store.workers(),
    };
  }

  /** PROJECTIONS.tasks / task_workers：只留这个浏览器看得见的任务与会话。 */
  projectList(browser, msg) {
    return {
      ...this.projectMessage(browser, { ...msg, ...(msg.tasks ? { tasks: msg.tasks.filter(t => this._browserSees(browser, t.owner)) } : {}) }),
      workers: (msg.workers || []).filter(w => this.relay._canAccess(browser, w.machineId, w.sessionId)),
    };
  }

  // ── 自动指派（设计 2.7 节） ──────────────────────────────────

  _scheduleAuto() {
    if (this._autoTimer) return;
    this._autoTimer = setTimeout(() => {
      this._autoTimer = null;
      this.relay._safely('自动指派', () => this.autoAssign());
    }, this.debounceMs);
    this._autoTimer.unref?.();
  }

  /**
   * agent 派的活只留在它自己的项目里：发起会话归在哪个侧栏文件夹，就只派给这个文件夹里的会话、只在这个文件夹的项目目录开新会话；
   * 没归档就只在发起会话的机器和目录里。人从看板建的任务不受限。
   */
  _projectScope(owner, caller) {
    const folderId = projectFolders.folderOf(owner, caller.machineId, caller.sessionId);
    if (folderId) return { folderId };
    const cwd = this._sessionEntry(caller)?.cwd;
    return cwd ? { machineId: caller.machineId, cwd } : null;
  }

  inProject(task, machineId, sessionId, entry) {
    const scope = task.projectScope;
    if (!scope) return true;
    if (scope.folderId) return projectFolders.folderOf(task.owner, machineId, sessionId) === scope.folderId;
    return machineId === scope.machineId && ['same', 'sub'].includes(pathRelation(entry?.cwd, scope.cwd));
  }

  /** 项目在每台在线机器上的目录：文件夹里那台机器上最近活动的会话的目录（同网页「在文件夹里新建会话」）。不受限返回 null。 */
  projectDirectories(task) {
    const scope = task.projectScope;
    if (!scope) return null;
    if (!scope.folderId) return new Map([[scope.machineId, scope.cwd]]);
    const dirs = new Map(), latest = new Map();
    for (const [machineId, m] of this.relay.machines) {
      for (const s of m.sessions || []) {
        const sessionId = sessionIdOf(s);
        if (!s.cwd || projectFolders.folderOf(task.owner, machineId, sessionId) !== scope.folderId) continue;
        if ((s.mtime || 0) >= (latest.get(machineId) ?? -1)) { dirs.set(machineId, s.cwd); latest.set(machineId, s.mtime || 0); }
      }
    }
    return dirs;
  }

  autoMachine(task) {
    if (task.localOnlyMachine) return task.localOnlyMachine;
    const creator = task.createdBy.ref;
    return creator && isRestrictedToLocal(this.relay, creator.machineId) ? creator.machineId : null;
  }

  /** 给每个没人接的 auto 任务挑一个「接活」会话（同分按 machineId/sessionId 字典序）。 */
  autoAssign() {
    const pending = this.store.all().filter(t => t.auto && t.status === 'todo' && !t.assignee && !this.isBlocked(t))
      .sort((a, b) => (PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]) || (a.createdAt - b.createdAt));
    for (const task of pending) {
      if (this.relay._workerSpawns.isPending(task.id)) continue;
      const failed = this._failedTargets.get(task.id);
      const local = this.autoMachine(task);
      const sessions = this._sessionInputs((m, s, entry) => (!local || local === m)
        && this.acceptsWork(m, s, entry) && this.inProject(task, m, s, entry) && !failed?.has(workerKey(m, s)));
      const best = rankSessions({ sessions, requirements: task.requirements, principal: task.owner, now: this.now() })
        .find(c => !c.blockers.length);
      if (!best) {
        this.relay._workerSpawns.tryAuto(task);
        continue;
      }
      const r = { machineId: best.machineId, sessionId: best.sessionId };
      this._assign(task, r, this._sessionEntry(r), { human: true, name: SYSTEM, auto: true }, { kind: 'assign', note: `自动指派：${best.reasons.join('、')}` });
    }
  }

  // ── 会话生命周期（relay.js 接线） ───────────────────────────

  /** active_sessions 到达：记 phase 变化、跟随 conversationId、补发派活、排自动指派。 */
  onSessionsUpdated(machineId) {
    const m = this.relay.machines.get(machineId);
    if (!m) return;
    let becameIdle = false;
    const t = this.now();
    const seen = new Set();
    for (const s of m.sessions || []) {
      const sid = sessionIdOf(s);
      if (!sid) continue;
      const k = workerKey(machineId, sid);
      seen.add(k);
      const phase = s.phase || 'unknown';
      const prev = this._phases.get(k);
      if (!prev || prev.phase !== phase) {
        this._phases.set(k, { phase, since: t });
        if (phase === 'idle') becameIdle = true;
      }
    }
    const prefix = `${machineId}\0`;
    for (const k of [...this._phases.keys()]) if (k.startsWith(prefix) && !seen.has(k)) this._phases.delete(k);
    this.syncFolders();      // 新会话刚归进文件夹
    this._keepNames(machineId, m.sessions || []);
    if (!this._redispatched.has(machineId) && m.sessionsKnown) {
      this._redispatched.add(machineId);
      this._redispatch(machineId);
    }
    this._trackAssignees();
    for (const task of this.store.all()) {
      if (task.assignee?.machineId === machineId && task.pendingAssignment) this._reconcileAssignment(task);
      if (task.progress.total && (task.assignee ?? task.createdBy.ref)?.machineId === machineId) this._deliverChildReports(task);
    }
    if (becameIdle) this._scheduleAuto();
  }

  onMachineClosed(machineId) {
    this._redispatched.delete(machineId);
    const prefix = `${machineId}\0`;
    for (const k of [...this._phases.keys()]) if (k.startsWith(prefix)) this._phases.delete(k);
    this._trackAssignees();
  }

  /** 负载更新（machine_stats）：可能有机器腾出了 GPU / CPU，重看一次自动指派。 */
  onLoadChanged() {
    if (this.store.all().some(t => t.auto && t.status === 'todo' && !t.assignee)) this._scheduleAuto();
  }

  /**
   * relay 重启后：未确认送达的派活，在目标机重连后用**同一个 messageId** 重建并重发。
   * daemon 记着粘过的 id，已经粘过的只补回执（至多一次）。消息还在内存里的（只是机器断线重连）由消息模块自己重发。
   */
  _redispatch(machineId) {
    for (const t of this.store.all()) {
      const d = t.dispatch;
      if (!d || d.delivered || TERMINAL.has(t.status) || !DISPATCH_KINDS.has(d.kind)) continue;
      const to = d.kind === 'review' ? t.reviewer : t.assignee;
      if (!isRef(to) || to.machineId !== machineId) continue;
      if (this.relay._agents.store.get(d.messageId)) continue;
      const fits = (d.kind === 'assign' || d.kind === 'handoff') ? t.status === 'todo'
        : d.kind === 'review' ? t.status === 'in_review' : t.status === 'in_progress';
      if (!fits || !this._sessionEntry(to) || !this._capable(machineId)) continue;
      if (!this._dispatchAllowed(t, to, d.from)) {
        this._denyDispatch(t, to, d.kind);
        continue;
      }
      const noteKind = d.kind === 'handoff' ? 'handoff' : d.kind === 'changes' ? 'changes_requested' : null;
      const note = noteKind ? [...t.events].reverse().find(e => e.kind === noteKind)?.text || null : null;
      this._sendDispatch(t, d.kind, normRef(to), { id: d.messageId, from: d.from, note, workerLaunchId: d.workerLaunchId });
    }
  }

  /**
   * 认领会话的去向（设计 2.8 节）：还在就记下 conversationId；不在了先按 conversationId 找它的新会话（崩溃恢复 /
   * 迁移换了会话名），跟过去；机器在线而会话持续消失 autoReleaseMs → 自动释放；机器离线不计时。
   */
  _trackAssignees() {
    const t = this.now();
    for (const task of this.store.all()) {
      const a = task.assignee;
      const tracked = a && (task.status === 'in_progress' || task.status === 'in_review'
        || (task.status === 'todo' && (task.pendingAssignment || (task.dispatch && !task.dispatch.delivered))));
      if (!tracked) { this._missing.delete(task.id); continue; }
      const m = this.relay.machines.get(a.machineId);
      const entry = m?.sessionsKnown ? this._sessionEntry(a) : null;
      if (entry) {
        this._missing.delete(task.id);
        if (entry.conversationId && entry.conversationId !== a.conversationId) {
          this._commit(task, { assignee: { ...a, conversationId: entry.conversationId } });
        }
        continue;
      }
      const moved = a.conversationId ? this._findConversation(a.conversationId, task.owner) : null;
      if (moved) {
        this._missing.delete(task.id);
        this._commit(task, this._assigneePatch(moved.ref, moved.entry), [{
          actor: SYSTEM, kind: 'assigned', text: `对话 ${a.conversationId} 出现在 ${refText(moved.ref)}，任务跟过去（原 ${refText(a)}）`,
          code: 'task_followed_conversation', params: { conversationId: a.conversationId, target: refText(moved.ref), from: refText(a) },
        }]);
        continue;
      }
      if (!m?.sessionsKnown || task.status === 'in_review') { this._missing.delete(task.id); continue; }
      const since = this._missing.get(task.id) ?? t;
      this._missing.set(task.id, since);
      if (t - since < this.autoReleaseMs) continue;
      this._missing.delete(task.id);
      this._dropPendingDispatch(task);
      this._commit(task, { status: 'todo', assignee: null, dispatch: null, pendingAssignment: null }, [{
        actor: SYSTEM, kind: 'auto_released', text: `${refText(a)} 消失超过 ${Math.round(this.autoReleaseMs / 60_000)} 分钟`,
        code: 'task_auto_released', params: { target: refText(a), minutes: Math.round(this.autoReleaseMs / 60_000) },
      }]);
    }
  }

  _findConversation(conversationId, owner) {
    for (const [machineId, m] of this.relay.machines) {
      if (!m.sessionsKnown) continue;
      for (const s of m.sessions || []) {
        const sid = sessionIdOf(s);
        if (sid && s.conversationId === conversationId && effectiveOwner(machineId, sid)?.owner === owner) {
          return { ref: { machineId, sessionId: sid }, entry: s };
        }
      }
    }
    return null;
  }

  /** 会话改名：任务里的引用、接活标记跟到新 id。 */
  onSessionRenamed(machineId, oldId, newId) {
    if (!oldId || !newId || oldId === newId) return;
    const old = { machineId, sessionId: oldId };
    const to = { machineId, sessionId: newId };
    for (const t of this.store.all()) {
      const patch = movedTaskRefs(t, old, to, sessionName({ sessionId: newId }));
      if (Object.keys(patch).length) this._publish(this.store.update(t, patch));
    }
    this.syncFolders();      // 全部换完再看谁的项目变了，半路上算会少一个会话
    if (this.store.isWorker(machineId, oldId)) {
      this.store.setWorker(machineId, oldId, false);
      this.store.setWorker(machineId, newId, true);
      this._publishWorkers();
    }
    const ph = this._phases.get(workerKey(machineId, oldId));
    if (ph) { this._phases.delete(workerKey(machineId, oldId)); this._phases.set(workerKey(machineId, newId), ph); }
  }

  /**
   * 对话迁到了别的机器（migrations.js 收尾时调用，设计 2.8 / 5.2 ⑨）：认领者、reviewer、接活标记立即跟到新会话，
   * 不等源会话从列表里消失后再按 conversationId 找。
   */
  onConversationMoved(from, to, conversationId, agent) {
    for (const t of this.store.all()) {
      const patch = movedTaskRefs(t, from, normRef(to));
      if (!Object.keys(patch).length) continue;
      if (patch.assignee) {
        patch.assignee.agent = agent || t.assignee.agent;
        patch.assignee.conversationId = conversationId;
        this._missing.delete(t.id);
      }
      this._commit(t, patch, patch.assignee ? [{
        actor: SYSTEM, kind: 'assigned', text: `对话 ${conversationId} 迁移到 ${refText(to)}，任务跟过去（原 ${refText(from)}）`,
        code: 'task_moved_conversation', params: { conversationId, target: refText(to), from: refText(from) },
      }] : []);
    }
    if (this.store.isWorker(from.machineId, from.sessionId)) {
      this.store.setWorker(from.machineId, from.sessionId, false);
      this.store.setWorker(to.machineId, to.sessionId, true);
      this._publishWorkers();
    }
  }

  sessionWork(machineId, sessionId) {
    const tasks = this.store.all().filter(t => sameRef(t.assignee, { machineId, sessionId })
      && (t.status === 'in_progress' || (t.status === 'todo' && t.dispatch && !t.dispatch.delivered)));
    return {
      tasks: tasks.map(t => ({ id: t.id, claimedAt: t.claimedAt, dispatchId: t.dispatch?.messageId ?? null })),
      worker: this.store.workerGeneration(machineId, sessionId),
    };
  }

  /** 只释放已经退出的那一代会话原有的任务和接活标记。 */
  onSessionGone(machineId, sessionId, actor, work = this.sessionWork(machineId, sessionId)) {
    const r = { machineId, sessionId };
    // 它的归类马上要清掉：跟着它走的任务先记下现在的项目
    for (const t of this.store.all()) {
      const without = { ...(sameRef(t.assignee, r) && { assignee: null }), ...(sameRef(t.createdBy.ref, r) && { createdBy: { user: t.createdBy.user } }) };
      const kept = folderToKeep(t, without, this.store.get);
      if (kept.folderId) this._commit(t, kept);
    }
    for (const prior of work.tasks) {
      const t = this.store.get(prior.id);
      if (!t || !sameRef(t.assignee, r) || t.claimedAt !== prior.claimedAt || (t.dispatch?.messageId ?? null) !== prior.dispatchId) continue;
      if (t.status !== 'in_progress' && !(t.status === 'todo' && t.dispatch && !t.dispatch.delivered)) continue;
      this._dropPendingDispatch(t);
      this._commit(t, { status: 'todo', assignee: null, dispatch: null }, [{ actor, kind: 'released', text: `会话 ${refText(r)} 被停止或删除`, code: 'task_session_stopped', params: { target: refText(r) } }]);
    }
    if (work.worker !== null && work.worker === this.store.workerGeneration(machineId, sessionId)) {
      this.store.setWorker(machineId, sessionId, false);
      this._publishWorkers();
    }
  }

  // ── agent_list_sessions / agent_wait 用 ─────────────────────

  /** 会话正在做的任务号（只报调用方自己看板上的）。 */
  taskOfSession(machineId, sessionId, principal) {
    const r = { machineId, sessionId };
    const t = this.store.all().find(x => x.owner === principal && sameRef(x.assignee, r)
      && (x.status === 'in_progress' || x.status === 'in_review'));
    return t ? t.id : null;
  }

  waitSnapshot(caller, ids) {
    return new Map(ids.map(id => {
      const t = this.store.get(id);
      return [id, t && t.owner === caller.principal ? t.version : null];
    }));
  }

  waitSummaries(caller, ids) {
    return ids.map(id => {
      const t = this.store.get(id);
      return t && t.owner === caller.principal ? summary(t) : { id, status: 'not_found' };
    });
  }

  /** until=task_done：任一任务进终态；其余：任一任务 version 变了。看不到的任务直接 failed(not_found)。 */
  evalWait(caller, ids, snap, until) {
    if (until === 'task_done' || until === 'tasks_done') {
      const tasks = this.waitSummaries(caller, ids);
      const missing = tasks.find(t => t.status === 'not_found');
      if (missing) return { status: 'failed', task: missing };
      const first = tasks.find(t => TERMINAL.has(t.status));
      if (until === 'task_done' && first) return { status: until, task: first, tasks };
      if (until === 'tasks_done' && tasks.every(t => TERMINAL.has(t.status))) return { status: until, tasks };
      return null;
    }
    for (const id of ids) {
      const t = this.store.get(id);
      if (!t || t.owner !== caller.principal) return { status: 'failed', task: { id, status: 'not_found' } };
      if (t.version !== snap.get(id)) {
        return { status: TERMINAL.has(t.status) ? 'task_done' : 'task_changed', task: summary(t) };
      }
    }
    return null;
  }

  // ── 定时：自动释放与过期清理 ─────────────────────────────────

  tick() {
    this._trackAssignees();
    if (this.now() - this._lastPurge >= this.purgeIntervalMs) this.purge();
  }

  /** done / canceled 超过 30 天的删除，并通知看得见的浏览器。 */
  purge() {
    this._lastPurge = this.now();
    for (const { id, owner } of this.store.purgeExpired()) {
      this._failedTargets.delete(id);
      this._folders.delete(id);
      this.relay._broadcast({ type: 'task', taskId: id, deleted: true, _owner: owner });
    }
  }

  stop() {
    clearInterval(this._tickTimer);
    if (this._autoTimer) clearTimeout(this._autoTimer);
    this._autoTimer = null;
  }
}

module.exports = { AgentTasks, BROWSER_TYPES, TASKS_CAPABILITY, agentActor, cleanRequirements };
