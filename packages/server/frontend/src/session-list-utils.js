import { shortMachineId, compareMachineId } from './machine-name';
import { sessionKey } from './session-key';
import { t, formatRelativeTime } from './i18n';
import { describeServerMessage } from './i18n/server-errors';
import { isAutoSessionId, stripSessionPrefix } from '../../../../lib/session-title.mts';

// 自动起的会话名怎么认、怎么去前缀：开发机、relay、页面用同一份
export { isAutoSessionId, stripSessionPrefix };

/** 会话行尾那一小列：刚刚 / 5m / 3h / 2d（英文 now / 5m / 3h / 2d）。 */
export function timeAgo(ts) {
  if (!ts) return '';
  return formatRelativeTime(new Date(ts).getTime(), { style: 'short' });
}

export function toolName(command) {
  if (!Array.isArray(command) || command.length === 0) return 'claude';
  const bin = command[0];
  if (!bin || bin === 'cc') return 'claude';
  return bin;
}

/**
 * 列表、标签、菜单和对话框里显示的会话名。session.title 是会话里 agent 的标题，开发机只在该显示它时才带。
 * 自动弹出来的东西（通知、提问卡片）不能用它：agent 生成的标题概括的是用户的提问，见 session-phase.js 的 runningSessionTitle。
 */
export function getRunningSessionTitle(session) {
  // 改名已发出、开发机还没回话：先显示新名（usePendingSessionActions.ts）
  const shown = session?.pendingName || session?.title;
  if (shown) return shown;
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

/** 会话的地址，和 hare 命令里的写法一样。改标题不会变，改名会变。 */
export const sessionAddress = ({ machineId, sessionId }) => `${machineId}/${sessionId}`;

/** 名字是人起的，或者派活时起的；不是自动生成的那种 */
const hasOwnName = ({ sessionId, autoSpawned }) => autoSpawned || !isAutoSessionId(sessionId);

/**
 * 同一台机器上两个会话显示同一个名字时靠什么分清：自动起的 id 取末四位（开头是时间戳，前几位都一样），起过的名字用整个。
 * @param {{ sessionId: string, autoSpawned?: boolean }} session
 */
export const distinctIdPart = session => (
  hasOwnName(session) ? session.sessionId : stripSessionPrefix(session.sessionId).slice(-4));

/**
 * 几个会话放在一起时各自显示的名字：列表、标签、下拉框、消息和任务里都用它。显示着 agent 标题、又和别的会话重名的，
 * 后面加上机器名；同一台机器上的加 id 的一段。没有标题的会话和原来一样，不加。改名框要预填的是 getRunningSessionTitle，不是这个。
 * @param {object[]} sessions 看得见的全部会话
 * @param {boolean} [withMachine] 写成「机器短名/名字」，用在不按机器分组的地方
 * @returns {Map<string, string>} sessionKey → 名字
 */
export function distinctSessionTitles(sessions, withMachine) {
  return new Map(withTwins(sessions).map(({ s, name, onMachine, elsewhere }) => {
    const machine = shortMachineId(s.machineId);
    const mark = name === s.title && (onMachine ? distinctIdPart(s) : !withMachine && elsewhere && machine);
    return [sessionKey(s.machineId || 'local', s.sessionId), (withMachine ? machine + '/' : '') + name + (mark ? ' · ' + mark : '')];
  }));
}

/** 每个会话显示的名字，以及有没有别的会话显示成同一个：onMachine 在同一台机器上，elsewhere 在别的机器上 */
function withTwins(sessions) {
  const seen = new Map();
  const add = key => seen.set(key, (seen.get(key) || 0) + 1);
  const rows = sessions.map(s => {
    const name = getRunningSessionTitle(s), here = JSON.stringify([name, s.machineId]);
    add(name);
    add(here);
    return { s, name, here };
  });
  return rows.map(({ s, name, here }) => ({ s, name, here, onMachine: seen.get(here) > 1, elsewhere: seen.get(name) > seen.get(here) }));
}

/**
 * 起过的名字里和同组其余的不一样的那一段：窄行里只放得下开头几个字，不能都用在相同的部分上。
 * @param {string} id
 * @param {string[]} group 同组起过的名字，含 id 自己
 */
function differingPart(id, group) {
  const words = name => name.match(/[^-_]*[-_]*/g);
  const first = words(id).findIndex((word, i) => group.some(other => words(other)[i] !== word));
  return words(id).slice(Math.max(first, 0)).join('');
}

/**
 * 「需要你」的行只写名字，机器和目录在悬停提示里。和别的会话显示成同一个名字时（不管名字从哪来），后面跟这一小段分清：
 * 同一台机器上的用 id 的一段（自动起的 id 取末四位，起过的名字取不一样的那段），别的机器上的用机器短名。
 * @param {object[]} sessions 看得见的全部会话
 * @returns {Map<string, string>} sessionKey → 那一小段，只有重名的会话有
 */
export function sameNameMarks(sessions) {
  const rows = withTwins(sessions);
  const idMark = ({ s, name, here }) => {
    if (!hasOwnName(s) || s.sessionId === name) return distinctIdPart(s);
    return differingPart(s.sessionId, rows.filter(row => row.here === here && hasOwnName(row.s)).map(row => row.s.sessionId));
  };
  return new Map(rows.flatMap(row => {
    const { s, name, onMachine, elsewhere } = row;
    const mark = onMachine ? idMark(row) : elsewhere && shortMachineId(s.machineId);
    return mark && mark !== name ? [[sessionKey(s.machineId || 'local', s.sessionId), mark]] : [];
  }));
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
  const shown = session ? getRunningSessionTitle(session) : sessionId;
  const name = session?.title === shown ? `${shown} (${sessionId})` : shown;   // 标题可能重复：写明停的是哪一个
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
 * 「机器短名/会话名」，给不在列表里的会话（用 sessionId 去前缀）和单独显示的一个会话用；
 * 列表里的会话用 distinctSessionTitles(sessions, true)，重名的才分得清。
 * @param {object|null|undefined} session 列表里找到的会话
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
