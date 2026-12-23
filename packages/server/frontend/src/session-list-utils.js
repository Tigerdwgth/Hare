import { shortMachineId, compareMachineId } from './machine-name';
import { t, formatRelativeTime } from './i18n';
import { describeServerMessage } from './i18n/server-errors';

/** 会话行尾那一小列：刚刚 / 5m / 3h / 2d（英文 now / 5m / 3h / 2d）。 */
export function timeAgo(ts) {
  if (!ts) return '';
  return formatRelativeTime(new Date(ts).getTime(), { style: 'short' });
}

const SESSION_PREFIXES = [
  'new-claude-',
  'new-codex-',
  'new-agy-',
  'new-opencode-',
  'new-bash-',
  'new-zsh-',
  'new-vim-',
  'codex-',
  'agy-',
  'bash-',
  'zsh-',
  'cc-',
];

export function toolName(command) {
  if (!Array.isArray(command) || command.length === 0) return 'claude';
  const bin = command[0];
  if (!bin || bin === 'cc') return 'claude';
  return bin;
}

export function stripSessionPrefix(sessionId) {
  if (!sessionId) return '';
  for (const prefix of SESSION_PREFIXES) {
    if (sessionId.startsWith(prefix)) return sessionId.slice(prefix.length);
  }
  return sessionId;
}

// 自动生成的 sessionId：dashboard 自建（cc-/new-* 前缀）或 claude 的 UUID 会话。
// 这类名字无意义，标题用 cwd 末段更友好；其余（手动创建 / 用户重命名的会话名）
// 本身就是有意义的名字，应直接作为标题显示。
export function isAutoSessionId(sessionId) {
  const sid = String(sessionId || '');
  if (!sid) return true;
  if (/^(cc-|new-(claude|codex|agy|opencode|bash|zsh|vim)-)/.test(sid)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sid)) return true;
  return false;
}

export function getRunningSessionTitle(session) {
  // 改名已发出、开发机还没回话：先显示新名（usePendingSessionActions.ts）
  if (session?.pendingName) return session.pendingName;
  const sid = String(session?.sessionId || '');
  // 用户重命名 / 手动创建的会话：sessionId 即用户起的会话名 → 直接显示
  if (sid && (session.autoSpawned || !isAutoSessionId(sid))) return sid;
  // 自动会话：用 cwd 末段
  const cwd = String(session?.cwd || '').trim();
  if (cwd) {
    const parts = cwd.split('/').filter(Boolean);
    return parts[parts.length - 1] || '/';
  }
  return stripSessionPrefix(sid) || sid || '/';
}

export function getRunningSessionDetail(session) {
  return String(session?.cwd || session?.sessionId || '');
}

/**
 * 会话行上 git 标记要显示的内容。数据是开发机问 git 得到的 session.git（docs/git-worktree-display.md）：
 * { root, repoRoot, repoName, branch, head, linked, worktree }；会话不在 git 工作区里时没有这个字段。
 * @returns {null | { repoName: string, ref: string, detached: boolean, worktree: string|null, title: string }}
 *   ref       分支名；分离头指针时是短提交号
 *   worktree  链接工作树（git worktree add 出来的）的名字；主工作区为 null
 *   title     悬停提示：仓库与主仓库路径、分支 / 提交、工作树名与它的完整路径
 */
export function getSessionGitLabel(session) {
  const git = session?.git;
  if (!git) return null;
  const detached = !git.branch;
  const lines = [
    t('sessions.gitRepo', { name: git.repoName, root: git.repoRoot }),
    detached ? t('sessions.gitDetached', { head: git.head }) : t('sessions.gitBranch', { branch: git.branch }),
  ];
  if (git.linked) lines.push(t('sessions.gitWorktree', { name: git.worktree, root: git.root }));
  return {
    repoName: git.repoName,
    ref: detached ? git.head : git.branch,
    detached,
    worktree: git.linked ? git.worktree : null,
    title: lines.join('\n'),
  };
}

export function getRunningSessionCommand(session) {
  const tool = toolName([session?.tool || 'claude']);
  if (tool === 'claude' && session?.sessionId && !String(session.sessionId).startsWith('new-claude-')) {
    return ['claude', '--resume', session.sessionId];
  }
  return [tool];
}

/**
 * 停止会话前的确认语：写明是哪台机器上的哪个会话、里面在跑什么，免得误杀。
 * 工具来自开发机扫描（session.tool）；拿不到就不写，不猜。
 * @param {string} machineId
 * @param {object|undefined} session 列表里的会话（找不到时只写 sessionId）
 * @param {string} sessionId
 */
export function stopSessionPrompt(machineId, session, sessionId) {
  const name = session ? getRunningSessionTitle(session) : sessionId;
  const tool = session?.tool ? String(session.tool) : '';
  const target = `${machineId}:${name}`;
  return tool ? t('sessions.stopPromptTool', { target, tool }) : t('sessions.stopPrompt', { target });
}

/**
 * 开发机怎么规整新会话名（与 lib/messaging/protocol.js 的 sanitizeTmuxName 同一规则，tests/server-parity.test.js 核对）：
 * 去首尾空白，空白 / 点 / 冒号连成一个连字符，再去掉首尾连字符。改名后先按它显示，免得回执来了名字又变一下。
 * @param {string} name
 */
export function sanitizeSessionName(name) {
  return String(name || '').trim().replace(/[.:\s]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * 能不能在列表里停止这个会话：别人共享进来的（sharedBy 有值 = 我不是主人）不给停止入口 ——
 * 共享是让人一起看、一起敲，不是把杀进程的权力也交出去。
 */
export function canStopSession(session) {
  return !session?.sharedBy;
}

/**
 * relay 回「停止失败」（pty_error，action = stop_terminal）时给人看的那句话：确认框开着时开发机下线了，
 * 或者共享进来的会话（只有主人和管理员能停）。进程还在跑，桌面版与手机版都要让人知道没停掉。
 * @param {import('./i18n/server-errors').ServerMessage} msg
 */
export function stopErrorText(msg) {
  const reason = describeServerMessage(msg, t('sessions.unknownError'));
  if (msg.code === 'stop_failed' || msg.code === 'stop_cleanup_failed') return reason;
  return t('sessions.stopFailed', { reason: reason === 'Machine unavailable' ? t('sessions.stopMachineOffline') : reason });
}

/**
 * 「机器短名/会话名」：会话还在列表里就用列表里的标题，不在了用 sessionId 去前缀。
 * 会话间消息与任务看板共用（认领者、reviewer、派活目标的显示）。
 * @param {object|undefined} session 列表里找到的会话
 * @param {{machineId:string, sessionId:string}} ref
 */
export function sessionRefLabel(session, ref) {
  const name = session ? getRunningSessionTitle(session) : (stripSessionPrefix(ref.sessionId) || ref.sessionId);
  return `${shortMachineId(ref.machineId)}/${name}`;
}

/** mtime is epoch milliseconds from the daemon or an ISO timestamp. */
export function compareSessionActivity(a, b) {
  const time = s => s.mtime == null ? 0 : new Date(s.mtime).getTime();
  return time(b) - time(a)
    || compareMachineId(a.machineId, b.machineId)
    || getRunningSessionTitle(a).localeCompare(getRunningSessionTitle(b), 'en', { numeric: true })
    || a.sessionId.localeCompare(b.sessionId, 'en');
}
