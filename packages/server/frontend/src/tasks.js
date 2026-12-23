// 任务看板的纯逻辑（docs/agent-tasks.md 2.1 / 2.2 / 6 节）。桌面看板、手机看板、会话行共用，可单测。
//
// 前端不保存任务真值：列表（tasks）与单条变更（task）都由 relay 按用户投影下发，这里只负责
// 归并、分列、排序、过滤，以及「人能把卡片拖到哪一列」这类按状态机推出来的判断。
// 线上字段以三方契约为准（任务对象 = 摘要 + 可选的 events）。

import { sessionKey } from './session-key';
import { shortMachineId } from './machine-name';
import { t, getLocale, formatDuration } from './i18n';

/**
 * 存键、读时取词的只读表：keys 是「值 → 词条键」，返回的表里 表[值] 每次读都是当前界面语言的文字
 * （模块加载时不取词，切换语言后再读就是新语言）。Object.keys 与原来的常量表一样。
 */
export function labelTable(keys) {
  const table = {};
  for (const [name, key] of Object.entries(keys)) {
    Object.defineProperty(table, name, { enumerable: true, get: () => t(key) });
  }
  return Object.freeze(table);
}

/**
 * 带错误码的回执（task_error / migration_error）的人话：base 是码对应的说法（已按当前语言取好，码不认识时为空串）。
 * 中文界面在 base 后面括上 relay 给的说明；relay 的说明是中文原文，英文界面只显示 base。码不认识时照旧显示说明原文。
 */
export function codedErrorText(base, error) {
  const detail = String(error?.message || '').trim();
  if (base && detail && detail !== base && getLocale() === 'zh-CN') return t('tasks.errorWithDetail', { base, detail });
  return base || detail || t('tasks.errorUnknown');
}

/** 看板的四列。已取消的不单独成列，折叠在 Done 下面。 */
export const TASK_COLUMNS = [
  { status: 'todo', label: 'Todo' },
  { status: 'in_progress', label: 'In progress' },
  { status: 'in_review', label: 'In review' },
  { status: 'done', label: 'Done' },
];

/** 状态名（读时按当前语言取词；手机看板等直接按状态下标取）。 */
export const TASK_STATUS_LABEL = labelTable({
  todo: 'tasks.statusTodo',
  in_progress: 'tasks.statusInProgress',
  in_review: 'tasks.statusInReview',
  done: 'tasks.statusDone',
  canceled: 'tasks.statusCanceled',
});

/** 一个状态的显示名；不认识的状态原样。 */
export const taskStatusLabel = (status) => TASK_STATUS_LABEL[status] || status;

export const TASK_PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
export const DEFAULT_PRIORITY = 'P2';
// 标题 / 正文的长度上限，与 relay 的 task-store.js（MAX_TITLE / MAX_TEXT）一致
export const TASK_TITLE_MAX = 200;
export const TASK_BODY_MAX = 8000;

/** 浏览器发起的看板请求类型：relay 拒绝时回 task_error；万一回了 pty_error 也不能当成「无权会话」去关终端标签。 */
export const TASK_REQUEST_TYPES = new Set([
  'list_tasks', 'get_task', 'create_task', 'update_task', 'assign_task', 'review_task',
  'set_task_worker', 'suggest_task', 'suggest_machines', 'fanout_tasks', 'spawn_worker',
]);

const TERMINAL = new Set(['done', 'canceled']);
export const isTerminalStatus = (status) => TERMINAL.has(status);

// 人（Dashboard 用户）能做的状态迁移（设计 2.2 节的表里「人」那一栏）：
//  · todo → in_progress 只能由认领 / 派活送达触发，人要「开始」就去指派；
//  · in_progress → in_review 是认领者提交审核，人不代提交；
//  · in_review → done / in_progress = 人通过 / 打回；
//  · done / canceled → todo = 重开；任意非终态 → canceled。
const HUMAN_TRANSITIONS = {
  todo: ['canceled'],
  in_progress: ['todo', 'done', 'canceled'],
  in_review: ['done', 'in_progress', 'canceled'],
  done: ['todo'],
  canceled: ['todo'],
};

/** 人能不能把这个任务改成 to 状态（拖列、抽屉按钮共用）。 */
export function canMoveTask(task, to) {
  if (!task || !to || task.status === to) return false;
  return (HUMAN_TRANSITIONS[task.status] || []).includes(to);
}

/** 人能把这个任务挪去的列（桌面拖列的落点、手机「移到」按钮共用），按看板列序。 */
export function moveTargets(task) {
  return TASK_COLUMNS.filter(c => canMoveTask(task, c.status));
}

const PRIORITY_RANK = { P0: 0, P1: 1, P2: 2, P3: 3 };

/** 看板排序：优先级（P0 在前）→ 更新时间（新的在前）→ 任务号（结果稳定可断言）。 */
export function compareTasks(a, b) {
  const pa = PRIORITY_RANK[a.priority] ?? PRIORITY_RANK[DEFAULT_PRIORITY];
  const pb = PRIORITY_RANK[b.priority] ?? PRIORITY_RANK[DEFAULT_PRIORITY];
  if (pa !== pb) return pa - pb;
  const ua = a.updatedAt || 0;
  const ub = b.updatedAt || 0;
  if (ua !== ub) return ub - ua;
  return taskNumber(a.id) - taskNumber(b.id);
}

function taskNumber(id) {
  const n = Number(String(id || '').replace(/^\D+/, ''));
  return Number.isFinite(n) ? n : 0;
}

// ── 归并 relay 下发的消息 ──────────────────────────────────────

export const EMPTY_TASK_STATE = Object.freeze({ loaded: false, tasks: {}, workers: [] });

/**
 * 同一任务的新旧两份合成一份：版本旧的不覆盖新的（get_task 的回执可能晚于变更推送）；
 * 摘要（没有 events）不冲掉已经拿到的事件，eventsVersion 记下这些事件属于哪个版本，详情据此决定要不要重取。
 */
export function mergeTask(prev, next) {
  if (!next) return prev;
  if (!prev) return next;
  if ((prev.version ?? 0) > (next.version ?? 0)) return prev;
  if (!next.events && prev.events) return { ...next, events: prev.events, eventsVersion: prev.eventsVersion ?? prev.version };
  return next;
}

/**
 * 把一条 relay 消息归并进看板状态。不认识的消息原样返回同一个对象。
 * @param {{loaded:boolean, tasks:Record<string,object>, workers:object[]}} state
 * @param {object} msg tasks / task / task_workers / task_result / task_error
 */
export function applyTaskMessage(state, msg) {
  switch (msg?.type) {
    case 'tasks': {
      const tasks = {};
      for (const t of msg.tasks || []) {
        if (t?.id) tasks[t.id] = mergeTask(state.tasks[t.id], t);
      }
      return { loaded: true, tasks, workers: Array.isArray(msg.workers) ? msg.workers : state.workers };
    }
    case 'task': {
      if (msg.deleted) {
        if (!msg.taskId || !state.tasks[msg.taskId]) return state;
        const tasks = { ...state.tasks };
        delete tasks[msg.taskId];
        return { ...state, tasks };
      }
      return upsert(state, msg.task);
    }
    case 'task_workers':
      return { ...state, workers: Array.isArray(msg.workers) ? msg.workers : [] };
    case 'task_result':
    case 'task_error':
      return msg.task ? upsert(state, msg.task) : state;
    case 'task_fanout_result':
      return msg.tasks.reduce(upsert, upsert(state, msg.parent));
    default:
      return state;
  }
}

function upsert(state, task) {
  if (!task?.id) return state;
  const merged = mergeTask(state.tasks[task.id], task);
  if (merged === state.tasks[task.id]) return state;
  return { ...state, tasks: { ...state.tasks, [task.id]: merged } };
}

// ── 分列、过滤、会话 → 任务 ────────────────────────────────────

/** 按列分组，各列已排好序。canceled 单独一组（界面上折叠在 Done 下）。 */
export function groupTasksByColumn(list) {
  const groups = { todo: [], in_progress: [], in_review: [], done: [], canceled: [] };
  for (const t of list) (groups[t.status] || groups.todo).push(t);
  for (const k of Object.keys(groups)) groups[k].sort(compareTasks);
  return groups;
}

/**
 * 看板顶部的过滤。
 * @param {object[]} list
 * @param {{machineId?:string, agent?:string, mine?:boolean, username?:string}} filter
 *   machineId / agent：认领者在这台机器 / 是这家 agent，或任务要求里指定了它；
 *   mine：看板归属是我（管理员看全部时有用；普通用户看到的本来就全是自己的）
 */
export function filterTasks(list, { machineId, agent, mine, username } = {}) {
  return list.filter((t) => {
    if (machineId && t.assignee?.machineId !== machineId && t.requirements?.machine !== machineId) return false;
    if (agent && t.assignee?.agent !== agent && t.requirements?.agent !== agent) return false;
    if (mine && t.owner !== username) return false;
    return true;
  });
}

/** 过滤下拉里的候选：出现过的机器与 agent。 */
export function filterOptions(list) {
  const machines = new Set();
  const agents = new Set();
  for (const t of list) {
    if (t.assignee?.machineId) machines.add(t.assignee.machineId);
    if (t.requirements?.machine) machines.add(t.requirements.machine);
    if (t.assignee?.agent) agents.add(t.assignee.agent);
    if (t.requirements?.agent) agents.add(t.requirements.agent);
  }
  return { machines: [...machines].sort(), agents: [...agents].sort() };
}

/**
 * 会话 → 它正在做的任务号（进行中、认领者是它）。一个会话可能同时做几个（allowMultiple），按看板顺序排。
 * @returns {Map<string, string[]>} sessionKey → 任务号列表
 */
export function sessionTaskIds(list) {
  const map = new Map();
  for (const t of [...list].sort(compareTasks)) {
    if (t.status !== 'in_progress' || !t.assignee?.machineId || !t.assignee?.sessionId) continue;
    const k = sessionKey(t.assignee.machineId, t.assignee.sessionId);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(t.id);
  }
  return map;
}

/** 接活标记（{machineId, sessionId} 列表）里有没有这个会话。 */
export function isTaskWorker(workers, machineId, sessionId) {
  return (workers || []).some(w => w.machineId === machineId && w.sessionId === sessionId);
}

/** auto 任务还在 Todo、没人接 —— 卡片上显示「等空闲 worker」。 */
export function isWaitingForWorker(task) {
  return !!task.auto && task.status === 'todo' && !task.assignee;
}

// ── 显示用的文字 ───────────────────────────────────────────────

export const EVENT_KIND_LABEL = labelTable({
  created: 'tasks.eventCreated',
  assigned: 'tasks.eventAssigned',
  dispatched: 'tasks.eventDispatched',
  claimed: 'tasks.eventClaimed',
  note: 'tasks.eventNote',
  report: 'tasks.eventReport',
  handoff: 'tasks.eventHandoff',
  review_requested: 'tasks.eventReviewRequested',
  approved: 'tasks.eventApproved',
  changes_requested: 'tasks.eventChangesRequested',
  released: 'tasks.eventReleased',
  auto_released: 'tasks.eventAutoReleased',
  dispatch_failed: 'tasks.eventDispatchFailed',
  reopened: 'tasks.eventReopened',
  canceled: 'tasks.eventCanceled',
});

/** 事件里的 actor：人是用户名；agent 是「主人@机器/会话」，看板上只留「机器短名/会话」。 */
export function actorLabel(actor) {
  const s = String(actor || '');
  const at = s.indexOf('@');
  if (at < 0) return s;
  const ref = s.slice(at + 1);
  const slash = ref.indexOf('/');
  if (slash < 0) return ref;
  return `${ref.slice(0, slash).split('.')[0]}${ref.slice(slash)}`;
}

/**
 * 事件里的说明文字（relay 拼好的中文句子）。新产生的事件带 `code` + `params`（docs/i18n.md 第 5 节）：
 * 认识的 code 按当前语言渲染，存量数据没有 code、或 code 不认识时显示原文 `text`。
 */
const EVENT_TEXT = {
  spawn_failed: 'tasks.workerSpawnDetail',
  task_dispatched: 'tasks.evtDispatched',
  task_dispatch_no_receipt: 'tasks.evtDispatchNoReceipt',
  task_dispatch_delivered: 'tasks.evtDispatchDelivered',
  task_dispatch_failed: 'tasks.evtDispatchFailed',
  task_auto_assign_waiting: 'tasks.evtAutoAssignWaiting',
  task_auto_released: 'tasks.evtAutoReleased',
  task_followed_conversation: 'tasks.evtFollowedConversation',
  task_moved_conversation: 'tasks.evtMovedConversation',
  task_session_stopped: 'tasks.evtSessionStopped',
  task_reviewer: 'tasks.evtReviewer',
  task_reviewer_human: 'tasks.evtReviewerHuman',
};

/** 一条事件的说明文字：认识的 code → 当前语言的词条；否则原文 text。 */
export function taskEventText(ev) {
  const key = ev?.code && EVENT_TEXT[ev.code];
  if (key) return t(key, ev?.params || {});
  return String(ev?.text || '');
}

/** 一条事件的一行摘要（卡片底部、手机列表用）。 */
export function eventSummary(ev) {
  if (!ev) return '';
  const action = EVENT_KIND_LABEL[ev.kind] || ev.kind;
  const text = taskEventText(ev).split('\n')[0].trim();
  const actor = actorLabel(ev.actor);
  return text ? t('tasks.eventSummaryWithText', { actor, action, text }) : t('tasks.eventSummary', { actor, action });
}

/** 任务的「要求」一行字：机器 · agent · cwd · GPU 空闲下限（抽屉与手机详情的「要求」行）。 */
export function requirementsText(req) {
  if (!req) return '';
  const parts = [];
  if (req.machine) parts.push(t('tasks.requirementMachine', { machine: shortMachineId(req.machine) }));
  if (req.agent) parts.push(req.agent);
  if (req.cwd) parts.push(req.cwd);
  if (req.gpu?.minFreeMB) parts.push(t('tasks.requirementGpu', { gb: Math.round(req.gpu.minFreeMB / 1024) }));
  return parts.join(' · ');
}

/** 在当前列待了多久（statusSince → 现在）。 */
export function formatSince(since, now = Date.now()) {
  if (!since) return '';
  return formatDuration(now - since);
}

/** 事件时间线上的时刻：今天只写时分，别的日子带月日。 */
export function formatEventTime(at, now = Date.now()) {
  if (!at) return '';
  const d = new Date(at);
  const today = new Date(now);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === today.toDateString()) return hm;
  return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

const ERROR_TEXT = labelTable({
  dependency_cycle: 'errors.dependency_cycle',
  task_blocked: 'errors.task_blocked',
  children_unfinished: 'errors.children_unfinished',
  worker_limit: 'errors.worker_limit',
  spawn_failed: 'errors.spawn_failed',
  no_target: 'errors.no_target',
  migrating: 'errors.migrating',
  save_failed: 'errors.save_failed',
  not_found: 'tasks.errorNotFound',
  conflict: 'tasks.errorConflict',
  bad_transition: 'tasks.errorBadTransition',
  busy: 'tasks.errorBusy',
  assignee_not_owner: 'tasks.errorAssigneeNotOwner',
  unsupported_daemon: 'tasks.errorUnsupportedDaemon',
  rate_limited: 'tasks.errorRateLimited',
  bad_request: 'tasks.errorBadRequest',
  denied: 'tasks.errorDenied',
});

/** task_error 的人话：码对应的说法（中文界面再括上 relay 给的说明，见 codedErrorText）。 */
export function taskErrorText(error) {
  return codedErrorText(ERROR_TEXT[error?.code] || '', error);
}

/** 推荐候选里排第一、且没有 blockers 的那个（都被挡住时为 null）。 */
export function topCandidate(candidates) {
  return (candidates || []).find(c => !c.blockers?.length) || null;
}

/** 候选按契约排好序（blockers 非空的在后）；这里只做兜底的稳定排序，不改 relay 给的相对顺序。 */
export function orderCandidates(candidates) {
  const list = [...(candidates || [])];
  return [...list.filter(c => !c.blockers?.length), ...list.filter(c => c.blockers?.length)];
}

/** 能接任务的会话：在跑 agent（不是 shell）、自己的（共享进来的不行，设计 2.4 节）。 */
export function assignableSessions(activeSessions) {
  return (activeSessions || []).filter(s => !s.sharedBy && s.agent !== 'shell' && s.tool !== 'bash' && s.tool !== 'zsh');
}

/**
 * 新建任务表单 → create_task 的字段（不含 type / requestId）。
 * @param {{title:string, body?:string, priority?:string, needReview:boolean,
 *          dispatch:'none'|'auto'|'assign', target?:{machineId:string, sessionId:string}|null,
 *          cwd?:string, agent?:string}} form
 */
export function buildCreatePayload(form) {
  const payload = {
    title: String(form.title || '').trim(),
    priority: form.priority || DEFAULT_PRIORITY,
    reviewer: form.needReview ? 'human' : null,
    assign: form.dispatch === 'auto' ? 'auto'
      : (form.dispatch === 'assign' && form.target ? { machineId: form.target.machineId, sessionId: form.target.sessionId } : null),
  };
  const body = String(form.body || '').trim();
  if (body) payload.body = body;
  const requirements = {};
  const cwd = String(form.cwd || '').trim();
  if (cwd) requirements.cwd = cwd;
  if (form.agent) requirements.agent = form.agent;
  if (Object.keys(requirements).length) payload.requirements = requirements;
  return payload;
}

/**
 * reviewer 在编辑表单里的选项：'human'（我审）/ 'none'（不需要）/ 'session'（某个会话审 —— 只能保持原样，
 * 人在界面上不指定会话当 reviewer，那是 agent 用 hare_task_update 设的）。
 */
export function reviewerChoice(task) {
  if (task?.reviewer === 'human') return 'human';
  if (task?.reviewer?.sessionId) return 'session';
  return 'none';
}

/** 编辑表单的初值（从打开表单时的任务快照来）。 */
export function editFormFromTask(task) {
  return {
    title: task.title || '',
    body: task.body || '',
    priority: task.priority || DEFAULT_PRIORITY,
    reviewer: reviewerChoice(task),
    note: '',
  };
}

/**
 * 编辑表单 → update_task 的字段（不含 type / requestId / taskId / ifVersion）：只带改了的；备注非空时带 note
 * （relay 把字段修改与备注合成一次提交，version 只加 1）。都没改时返回空对象。
 * @param {object} task 打开表单时的任务快照
 * @param {{title:string, body:string, priority:string, reviewer:'human'|'none'|'session', note:string}} form
 */
export function buildEditPatch(task, form) {
  const base = editFormFromTask(task);
  const patch = {};
  const title = String(form.title || '').trim();
  if (title && title !== base.title) patch.title = title;
  const body = String(form.body || '').trim();
  if (body !== base.body.trim()) patch.body = body;
  if (form.priority && form.priority !== base.priority) patch.priority = form.priority;
  if (form.reviewer !== base.reviewer && form.reviewer !== 'session') patch.reviewer = form.reviewer === 'human' ? 'human' : null;
  const note = String(form.note || '').trim();
  if (note) patch.note = note;
  return patch;
}
