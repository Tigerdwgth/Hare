// packages/server/session-phase.js
// Canonical session status. The relay projects the result to web, mobile and menu clients.

const { stripSessionPrefix, isAutoSessionId } = require('../../lib/session-title.mts');

// 与 hooks/status.js 的 WAITING_NOTIFICATIONS 对齐、去掉 idle_prompt；ask_user = agent 调了 AskUserQuestion 等在问人
const PERMISSION_NOTIFICATIONS = new Set(['permission_prompt', 'elicitation_dialog']);

/** 每轮会话列表到达时的阶段推进：「干完了」只认列表自己从在跑变成不在跑。 */
function phaseFromRunning(cur, wasRunning, running) {
  if (running) return 'working';
  if (cur === 'working' && wasRunning === true) return 'done';
  return cur ?? 'idle';
}

/** hook 事件带来的阶段变化；与阶段无关的事件返回 cur 原样。 */
function phaseFromHook(cur, hook) {
  switch (hook.hookEvent) {
    case 'UserPromptSubmit':
      return 'working';
    case 'PermissionRequest':
      return 'permission';
    case 'PreToolUse':
      if (hook.notificationType === 'ask_user') return 'question';
      return hook.notificationType && PERMISSION_NOTIFICATIONS.has(hook.notificationType) ? 'permission' : cur;
    case 'Notification':
      if (hook.notificationType === 'ask_user') return 'question';
      if (hook.notificationType) return PERMISSION_NOTIFICATIONS.has(hook.notificationType) ? 'permission' : cur;
      return cur === 'working' ? 'permission' : cur;
    case 'Stop':
    case 'StopFailure':
      return 'done';
    case 'Interrupt':
    case 'SessionEnd':
      return cur === undefined ? cur : 'idle';
    default:
      return cur;
  }
}

/** 旧版开发机只提供 waiting；已由 hook 识别出的提问在后续 waiting 列表中继续保留。 */
function applyDaemonPhase(phase, daemonPhase, running) {
  if (!daemonPhase || running) return phase;
  if (daemonPhase === 'waiting') return phase === 'question' ? 'question' : 'permission';
  if (phase === 'permission' || phase === 'question') return 'done';
  return phase;
}

/**
 * 通知里用的会话名：有意义的 zmx 名原样用，自动起的名字改用 cwd 末段。
 * 绝不读 session.title：agent 生成的标题概括的是用户的提问，不能进任何通知（docs/notifications.md 第 1 节）。
 * 列表里显示的名字是另一个函数：frontend/src/session-list-utils.js 的 getRunningSessionTitle。
 */
function runningSessionTitle(session) {
  const sid = String(session?.sessionId || '');
  if (sid && (session.autoSpawned || !isAutoSessionId(sid))) return sid;
  const cwd = String(session?.cwd || '').trim();
  if (cwd) {
    const parts = cwd.split('/').filter(Boolean);
    return parts[parts.length - 1] || '/';
  }
  return stripSessionPrefix(sid) || sid || '/';
}

/** 机器短名：只剥 DNS 域名（laptop-a.xxx.ts.net → laptop-a），不按 - 截断。 */
function shortMachineId(mid) {
  if (!mid || mid === 'local') return 'local';
  const first = mid.split('.')[0];
  return first || mid;
}

module.exports = {
  PERMISSION_NOTIFICATIONS, phaseFromRunning, phaseFromHook, applyDaemonPhase,
  stripSessionPrefix, isAutoSessionId, runningSessionTitle, shortMachineId,
};
