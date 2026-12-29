// agent 跨机迁移的纯逻辑（docs/machine-load-and-migration.md 5.2 / 5.7 / 6.1 / 6.2 节）。桌面迁移对话框、会话行标记、手机列表共用，可单测。
//
// 前端不保存迁移真值：全量（migrations）与单条变更（migration）都由 relay 按用户投影下发，这里只负责
// 归并、按会话找迁移、状态 → 步骤名、进度、能不能确认 / 取消 / 重试这类按状态机推出来的判断。

import { sessionKey } from './session-key';
import { shortMachineId } from './machine-name';
import { t, getLocale, formatBytes as formatSize } from './i18n';

/**
 * 存键、读时取词的只读表：keys 是「值 → 词条键」，返回的表里 表[值] 每次读都是当前界面语言的文字
 * （模块加载时不取词，切换语言后再读就是新语言）。
 */
function labelTable(keys) {
  const table = {};
  for (const [name, key] of Object.entries(keys)) Object.defineProperty(table, name, { enumerable: true, get: () => t(key) });
  return Object.freeze(table);
}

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

/** 还没结束（含规划中 / 待确认）：会话菜单里「迁移到…」改成「迁移中…」，点开看同一条。 */
export const isOpenMigration = (m) => !!m && !TERMINAL_STATES.has(m.state);
/** 已经开始搬（冻结之后）：界面上显示步骤进度。 */
export const isRunningMigration = (m) => RUNNING_STATES.has(m?.state);

/** 状态 → 步骤名（读时按当前语言取词；copying 另带百分比，见 stepLabel）。 */
export const MIGRATION_STATE_LABEL = labelTable({
  planning: 'migrate.statePlanning',
  planned: 'migrate.statePlanned',
  blocked: 'migrate.stateBlocked',
  canceled: 'migrate.stateCanceled',
  freezing: 'migrate.stateFreezing',
  copying: 'migrate.stateCopying',
  starting: 'migrate.stateStarting',
  verifying: 'migrate.stateVerifying',
  finishing: 'migrate.stateFinishing',
  done: 'migrate.stateDone',
  rolling_back: 'migrate.stateRollingBack',
  rolled_back: 'migrate.stateRolledBack',
  failed: 'migrate.stateFailed',
});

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

/** 出错的那一步的显示名：是状态名就翻译，不是（daemon 给的细分步骤）就原样。 */
export function errorStepLabel(step) {
  if (!step) return '';
  return MIGRATION_STATE_LABEL[step] || step;
}

/** 人能确认：计划已出、没有 blocker。 */
export const canConfirmMigration = (m) => m?.state === 'planned' && !(m.plan?.blockers?.length);
/** 已受阻的计划已释放租约，只能关闭或重新选择目标机。 */
export const canCancelMigration = (m) => ['planning', 'planned'].includes(m?.state);

/** 能重试的话，按钮上写什么：失败 → 重试回滚；已完成但收尾没做完 → 重试收尾；否则 null。 */
export function retryAction(m) {
  if (m?.state === 'failed') return t('migrate.retryRollback');
  if (m?.state === 'done' && m.finishPending?.length) return t('migrate.retryFinish');
  return null;
}

/**
 * 会话能不能发起迁移：agent 是三家之一、绑定了对话、是自己的（共享进来的不行，5.5 节只有主人本人能迁）。
 * 旧开发机不带 conversationId，就没有入口。
 */
export function canMigrate(session) {
  return !!session && MIGRATABLE_AGENTS.has(session.agent) && !!session.conversationId && !session.sharedBy;
}

/** 迁移里的字节数：还没算出来（缺字段）时显示「—」，其余同全站的 formatBytes。 */
export function formatBytes(n) {
  return Number.isFinite(n) && n >= 0 ? formatSize(n) : '—';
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
  const sep = t('migrate.reasonSeparator');
  for (const m of sortMigrations(list)) {
    const to = shortMachineId(m.target?.machineId);
    const from = shortMachineId(m.source?.machineId);
    const step = stepLabel(m);
    const base = { migrationId: m.id };
    if (isOpenMigration(m)) {
      const pending = m.state === 'planning' || m.state === 'planned';
      put(m.source, {
        ...base, tone: pending ? 'muted' : 'accent',
        text: t(pending ? 'migrate.badgePending' : 'migrate.badgeMigrating', { to }),
        title: t('migrate.badgeMigratingTitle', { target: `${m.target?.machineId}`, step }),
      });
      if (isRunningMigration(m)) {
        put(m.target, { ...base, tone: 'accent', text: t('migrate.badgeIncoming', { from }), title: t('migrate.badgeIncomingTitle', { source: `${m.source?.machineId}`, step }) });
      }
    } else if (m.state === 'failed') {
      put(m.source, { ...base, tone: 'danger', text: t('migrate.badgeFailed'), title: t('migrate.badgeFailedTitle', { target: `${m.target?.machineId}`, reason: m.error?.message || '' }) });
    } else if (m.state === 'done') {
      if (m.finishPending?.length) {
        put(m.target, { ...base, tone: 'warning', text: t('migrate.badgeFinishPending'), title: t('migrate.badgeFinishPendingTitle', { items: m.finishPending.join(sep) }) });
      }
      if (now - (m.updatedAt ?? 0) <= RECENT_DONE_MS) {
        put(m.source, { ...base, tone: 'muted', text: t('migrate.badgeMigratedTo', { to }), title: t('migrate.badgeMigratedToTitle', { target: `${m.target?.machineId}/${m.target?.sessionId}` }) });
        put(m.target, { ...base, tone: 'muted', text: t('migrate.badgeMigratedFrom', { from }), title: t('migrate.badgeMigratedFromTitle', { source: `${m.source?.machineId}/${m.source?.sessionId}` }) });
      }
    }
  }
  return map;
}

// ── 显示用的文字 ───────────────────────────────────────────────

export const FILE_KIND_LABEL = labelTable({
  conversation: 'migrate.fileConversation',
  bundle: 'migrate.fileBundle',
  patch: 'migrate.filePatch',
  untracked: 'migrate.fileUntracked',
});

/** 代码同步方式的一句话（5.3 节）。 */
export function gitModeText(git) {
  if (!git) return t('migrate.gitNone');
  const branch = `${git.branch}`;
  switch (git.mode) {
    case 'worktree': return t('migrate.gitWorktree', { branch });
    case 'reuse': return t('migrate.gitReuse', { branch });
    case 'clone': return t('migrate.gitClone', { branch });
    default: return git.mode || '';
  }
}

/** 「机器短名/会话」。 */
export function migrationRefLabel(ref) {
  if (!ref?.machineId) return '';
  return ref.sessionId ? `${shortMachineId(ref.machineId)}/${ref.sessionId}` : shortMachineId(ref.machineId);
}

const ERROR_TEXT = labelTable({
  migration_agents_disabled: 'errors.migration_agents_disabled',
  no_binding: 'errors.no_binding',
  no_target: 'errors.no_target',
  not_agent: 'errors.not_agent',
  not_found: 'migrate.errorNotFound',
  denied: 'migrate.errorDenied',
  busy: 'migrate.errorBusy',
  conflict: 'migrate.errorConflict',
  bad_state: 'migrate.errorBadState',
  bad_request: 'migrate.errorBadRequest',
  offline: 'migrate.errorOffline',
  unsupported_daemon: 'migrate.errorUnsupportedDaemon',
  rate_limited: 'migrate.errorRateLimited',
  connection_lost: 'migrate.errorConnectionLost',   // 本页自己给的：断线时请求还没回话
});

/** migration_error 的人话：码对应的说法（中文界面再括上 relay 给的说明，它是中文原文，英文界面只显示说法）。码不认识时显示说明原文。 */
export function migrationErrorText(error) {
  const base = ERROR_TEXT[error?.code], detail = String(error?.message || '').trim();
  if (base && detail && detail !== base && getLocale() === 'zh-CN') return t('migrate.errorWithDetail', { base, detail });
  return base || detail || t('dashboard.unknownError');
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

/** 事件时间线上的时刻：今天只写时分，别的日子带月日。 */
export function formatEventTime(at, now = Date.now()) {
  if (!at) return '';
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return d.toDateString() === new Date(now).toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
