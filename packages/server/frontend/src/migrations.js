// agent 跨机迁移的纯逻辑（docs/agent-tasks.md 5.2 / 5.7 / 6.1 / 6.2 节）。桌面迁移对话框、会话行标记、手机列表共用，可单测。
//
// 前端不保存迁移真值：全量（migrations）与单条变更（migration）都由 relay 按用户投影下发，这里只负责
// 归并、按会话找迁移、状态 → 中文步骤名、进度、能不能确认 / 取消 / 重试这类按状态机推出来的判断。

import { sessionKey } from './session-key';
import { shortMachineId } from './machine-name';

/** 浏览器发起的迁移请求：relay 拒绝时回 migration_error；万一回了 pty_error 也不能当成「无权会话」去关终端标签。 */
export const MIGRATION_REQUEST_TYPES = new Set([
  'migrate_candidates', 'migrate_plan', 'migrate_confirm', 'migrate_cancel', 'migrate_retry', 'list_migrations',
]);

/** 能迁移的 agent（三家都查过对话存储与恢复方式，5.1 节）。shell / unknown 不行。 */
export const MIGRATABLE_AGENTS = new Set(['claude', 'codex', 'opencode']);

/** 终态：不会再变。failed 也是终态，但租约还挂着（宁可两边都不跑），要人处理。 */
const TERMINAL_STATES = new Set(['done', 'canceled', 'rolled_back', 'failed', 'blocked']);
/** 已经动手的阶段（冻结之后、到结束之前）：源会话此时不能再碰。 */
const RUNNING_STATES = new Set(['freezing', 'copying', 'starting', 'verifying', 'finishing', 'rolling_back']);

export const isTerminalMigration = (m) => TERMINAL_STATES.has(m?.state);
/** 还没结束（含规划中 / 待确认）：会话菜单里「迁移到…」改成「迁移中…」，点开看同一条。 */
export const isOpenMigration = (m) => !!m && !TERMINAL_STATES.has(m.state);
/** 已经开始搬（冻结之后）：界面上显示步骤进度。 */
export const isRunningMigration = (m) => RUNNING_STATES.has(m?.state);

/** 状态 → 中文步骤名（copying 另带百分比，见 stepLabel）。 */
export const MIGRATION_STATE_LABEL = {
  planning: '规划中',
  planned: '待确认',
  blocked: '无法迁移',
  canceled: '已取消',
  freezing: '冻结',
  copying: '传输',
  starting: '启动',
  verifying: '验证',
  finishing: '收尾',
  done: '已完成',
  rolling_back: '回滚中',
  rolled_back: '已回滚',
  failed: '失败',
};

/** 确认之后逐步显示的五步（5.2 节 ④–⑨）。 */
export const MIGRATION_STEPS = ['freezing', 'copying', 'starting', 'verifying', 'finishing'];

/** 传输进度百分比（0–100 的整数）；没有进度或总量为 0 时为 null。 */
export function progressPercent(m) {
  const p = m?.progress;
  if (!p || !(p.totalBytes > 0)) return null;
  return Math.max(0, Math.min(100, Math.floor((p.bytes / p.totalBytes) * 100)));
}

/** 一条迁移现在的步骤名：传输带百分比（「传输 42%」），其余照表。 */
export function stepLabel(m) {
  if (!m) return '';
  const base = MIGRATION_STATE_LABEL[m.state] || m.state;
  if (m.state !== 'copying') return base;
  const pct = progressPercent(m);
  return pct == null ? base : `${base} ${pct}%`;
}

/**
 * 进度条上每一步的状态：done / current / pending。
 * 回滚中、已回滚、失败时，出错的那一步（error.step）标 failed，它之前的算 done。
 */
export function stepStatus(m, step) {
  const idx = MIGRATION_STEPS.indexOf(step);
  if (!m || idx < 0) return 'pending';
  if (m.state === 'done') return 'done';
  const cur = MIGRATION_STEPS.indexOf(m.state);
  if (cur >= 0) return idx < cur ? 'done' : idx === cur ? 'current' : 'pending';
  const failedAt = MIGRATION_STEPS.indexOf(m.error?.step);
  if (failedAt >= 0) return idx < failedAt ? 'done' : idx === failedAt ? 'failed' : 'pending';
  return 'pending';
}

/** 出错的那一步的中文名：是状态名就翻译，不是（daemon 给的细分步骤）就原样。 */
export function errorStepLabel(step) {
  if (!step) return '';
  return MIGRATION_STATE_LABEL[step] || step;
}

/** 人能确认：计划已出、没有 blocker。 */
export const canConfirmMigration = (m) => m?.state === 'planned' && !(m.plan?.blockers?.length);
/** 人能取消：还没动手（规划中 / 待确认 / 被挡住）。 */
export const canCancelMigration = (m) => ['planning', 'planned', 'blocked'].includes(m?.state);

/** 能重试的话，按钮上写什么：失败 → 重试回滚；已完成但收尾没做完 → 重试收尾；否则 null。 */
export function retryAction(m) {
  if (m?.state === 'failed') return '重试回滚';
  if (m?.state === 'done' && m.finishPending?.length) return '重试收尾';
  return null;
}

/**
 * 会话能不能发起迁移：agent 是三家之一、绑定了对话、是自己的（共享进来的不行，5.5 节只有主人本人能迁）。
 * 旧开发机不带 conversationId，就没有入口。
 */
export function canMigrate(session) {
  return !!session && MIGRATABLE_AGENTS.has(session.agent) && !!session.conversationId && !session.sharedBy;
}

/** 字节数 → 「1.5 MB」这样的人话（1024 进制，一位小数；整字节不带小数）。 */
export function formatBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v < 1024) return `${Math.round(v)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) { x /= 1024; i++; }
  return `${x >= 100 ? Math.round(x) : Math.round(x * 10) / 10} ${units[i]}`;
}

// ── 归并 relay 下发的消息 ──────────────────────────────────────

export const EMPTY_MIGRATION_STATE = Object.freeze({ loaded: false, byId: {}, byRequest: {} });

/** 同一条迁移的新旧两份：updatedAt 旧的不覆盖新的（migrate_plan 的回执可能晚于状态推送）。 */
export function mergeMigration(prev, next) {
  if (!next) return prev;
  if (!prev) return next;
  if ((prev.updatedAt ?? 0) > (next.updatedAt ?? 0)) return prev;
  return next;
}

/**
 * 把一条 relay 消息归并进迁移状态。不认识的消息原样返回同一个对象。
 * byRequest 记 requestId → 迁移 id：对话框发了 migrate_plan 之后靠它认出「我发起的那一条」。
 * @param {{loaded:boolean, byId:Record<string,object>, byRequest:Record<string,string>}} state
 * @param {object} msg migrations / migration
 */
export function applyMigrationMessage(state, msg) {
  switch (msg?.type) {
    case 'migrations': {
      const byId = {};
      for (const m of msg.migrations || []) {
        if (m?.id) byId[m.id] = mergeMigration(state.byId[m.id], m);
      }
      return { ...state, loaded: true, byId };
    }
    case 'migration': {
      const m = msg.migration;
      if (!m?.id) return state;
      const merged = mergeMigration(state.byId[m.id], m);
      const byRequest = msg.requestId ? { ...state.byRequest, [msg.requestId]: m.id } : state.byRequest;
      if (merged === state.byId[m.id] && byRequest === state.byRequest) return state;
      return { ...state, byId: { ...state.byId, [m.id]: merged }, byRequest };
    }
    default:
      return state;
  }
}

/** 新的在前（updatedAt 倒序，同时刻按 id 稳定）。 */
export function sortMigrations(list) {
  return [...list].sort((a, b) => ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)) || String(a.id).localeCompare(String(b.id)));
}

/**
 * 源是这个会话的迁移里「该给人看的那一条」：没结束的优先，其次最近的一条。没有为 null。
 */
export function migrationForSession(list, machineId, sessionId) {
  let latest = null;
  for (const m of sortMigrations(list)) {
    if (m.source?.machineId !== machineId || m.source?.sessionId !== sessionId) continue;
    if (isOpenMigration(m)) return m;
    if (!latest) latest = m;
  }
  return latest;
}

/** 刚完成的迁移在源 / 目标会话行上留多久的「已迁到 / 迁自」标记。 */
export const RECENT_DONE_MS = 10 * 60_000;

/**
 * 会话行上的迁移标记：sessionKey → { migrationId, tone, text, title }。
 *   · 没结束：源会话「待迁移 → 目标机」（规划中 / 待确认）或「迁移中 → 目标机」，目标会话（已建出来时）「迁入中」；
 *   · 失败（回滚也失败了，租约还挂着）：源会话「迁移失败」，要人处理；
 *   · 刚完成：源会话（还在列表里的话）「已迁到 目标机」，目标会话「迁自 源机」；收尾没做完时目标会话标「收尾未完」。
 * 同一会话有几条时，按 updatedAt 新的优先。
 * @returns {Map<string, {migrationId:string, tone:'accent'|'warning'|'danger'|'muted', text:string, title:string}>}
 */
export function sessionMigrationBadges(list, now = Date.now()) {
  const map = new Map();
  const put = (ref, badge) => {
    if (!ref?.machineId || !ref?.sessionId) return;
    const k = sessionKey(ref.machineId, ref.sessionId);
    if (!map.has(k)) map.set(k, badge);
  };
  for (const m of sortMigrations(list)) {
    const to = shortMachineId(m.target?.machineId);
    const from = shortMachineId(m.source?.machineId);
    const step = stepLabel(m);
    const base = { migrationId: m.id };
    if (isOpenMigration(m)) {
      const pending = m.state === 'planning' || m.state === 'planned';
      put(m.source, { ...base, tone: pending ? 'muted' : 'accent', text: `${pending ? '待迁移' : '迁移中'} → ${to}`, title: `迁移到 ${m.target?.machineId}：${step}` });
      if (isRunningMigration(m)) put(m.target, { ...base, tone: 'accent', text: `迁入中 ← ${from}`, title: `从 ${m.source?.machineId} 迁入：${step}` });
    } else if (m.state === 'failed') {
      put(m.source, { ...base, tone: 'danger', text: '迁移失败', title: `迁移到 ${m.target?.machineId} 失败：${m.error?.message || ''}` });
    } else if (m.state === 'done') {
      if (m.finishPending?.length) {
        put(m.target, { ...base, tone: 'warning', text: '收尾未完', title: `迁移收尾未完成：${m.finishPending.join('；')}` });
      }
      if (now - (m.updatedAt ?? 0) <= RECENT_DONE_MS) {
        put(m.source, { ...base, tone: 'muted', text: `已迁到 ${to}`, title: `已迁到 ${m.target?.machineId}/${m.target?.sessionId}` });
        put(m.target, { ...base, tone: 'muted', text: `迁自 ${from}`, title: `从 ${m.source?.machineId}/${m.source?.sessionId} 迁来` });
      }
    }
  }
  return map;
}

// ── 显示用的文字 ───────────────────────────────────────────────

export const FILE_KIND_LABEL = {
  conversation: '对话记录',
  bundle: '未推送的提交（bundle）',
  patch: '未提交的改动（补丁）',
  untracked: '未跟踪文件',
};

/** 代码同步方式的一句话（5.3 节）。 */
export function gitModeText(git) {
  if (!git) return '不同步代码';
  switch (git.mode) {
    case 'worktree': return `目标仓库里开新 worktree（分支 ${git.branch}）`;
    case 'reuse': return `直接用目标机上的仓库（分支 ${git.branch}，同一提交且干净）`;
    case 'clone': return `在目标机 clone 仓库后开 worktree（分支 ${git.branch}）`;
    default: return git.mode || '';
  }
}

/** 「机器短名/会话」。 */
export function migrationRefLabel(ref) {
  if (!ref?.machineId) return '';
  return ref.sessionId ? `${shortMachineId(ref.machineId)}/${ref.sessionId}` : shortMachineId(ref.machineId);
}

const ERROR_TEXT = {
  not_found: '迁移记录不存在或无权访问',
  denied: '没有权限（只有会话的主人能迁移）',
  busy: '会话正忙（只有空闲的会话能迁移）',
  conflict: '这个对话已经在迁移或有任务在途',
  bad_state: '当前状态不能这样操作',
  bad_request: '请求不合法',
  offline: '机器不在线',
  unsupported_daemon: '那台开发机的 daemon 版本太旧，不支持迁移',
  rate_limited: '操作太频繁，稍后再试',
};

/** migration_error 的人话：码对应的说法 + relay 给的说明。 */
export function migrationErrorText(error) {
  const base = ERROR_TEXT[error?.code] || '';
  const detail = String(error?.message || '').trim();
  if (base && detail && detail !== base) return `${base}（${detail}）`;
  return base || detail || '未知错误';
}

/** 候选里排第一、且没有 blockers 的那个（推荐）；都被挡住时为 null。 */
export function recommendedCandidate(candidates) {
  return (candidates || []).find(c => !c.blockers?.length) || null;
}

/** 候选按契约排好序（blockers 非空的在后）；这里只做兜底的稳定分组，不改 relay 给的相对顺序。 */
export function orderMigrationCandidates(candidates) {
  const list = [...(candidates || [])];
  return [...list.filter(c => !c.blockers?.length), ...list.filter(c => c.blockers?.length)];
}
