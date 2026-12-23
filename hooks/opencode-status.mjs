// OpenCode 状态上报插件：把 session.status 等事件转成 hooks/status.js 认识的事件。
// 由 `--install-status-hooks` 生成的 ~/.config/opencode/plugins/hare-status.js 加载。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const STATUS_SCRIPT = fileURLToPath(new URL('./status.js', import.meta.url));

/**
 * 子会话和主会话共用一个终端会话，所以按「还有没有会话在忙」上报，
 * 否则子代理一结束灯就灭了，而主会话还在工作。
 * @param {(hookEvent: string, sessionId: string, extra?: object) => void} report
 */
export function createStatusTracker(report) {
  const busy = new Set();

  function markBusy(sessionId) {
    const wasIdle = busy.size === 0;
    busy.add(sessionId);
    if (wasIdle) report('UserPromptSubmit', sessionId);
  }

  function markIdle(sessionId) {
    if (busy.delete(sessionId) && busy.size === 0) report('Stop', sessionId);
  }

  return (event) => {
    const props = event.properties || {};
    switch (event.type) {
      case 'session.status':
        if (props.status?.type === 'idle') markIdle(props.sessionID);
        else markBusy(props.sessionID);
        break;
      case 'session.idle':
      case 'session.deleted':
        markIdle(props.sessionID ?? props.info?.id);
        break;
      case 'permission.asked':
      case 'question.asked':
        report('Notification', props.sessionID, { notification_type: 'permission_prompt' });
        break;
      case 'permission.replied':
      case 'question.replied':
      case 'question.rejected':
        if (busy.size > 0) report('UserPromptSubmit', props.sessionID);
        break;
      default:
    }
  };
}

function reportToStatusScript(node, cwd, hookEvent, sessionId, extra = {}) {
  const child = spawn(node, [STATUS_SCRIPT], { stdio: ['pipe', 'ignore', 'ignore'] });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  // hare_agent：status.js 据此认出是 OpenCode（会话间消息的 ls / whoami 要显示是哪家 agent）
  child.stdin.end(JSON.stringify({ hook_event_name: hookEvent, session_id: sessionId, cwd, hare_agent: 'opencode', ...extra }));
}

/**
 * @param {{ node: string }} options 跑 status.js 的 Node（≥ 22.18）。安装时写死绝对路径：插件跑在 OpenCode 自己的进程里，
 *   process.execPath 是 OpenCode，PATH 里的 node 可能是跑不了 .mts 的旧版本。
 */
export function createHareStatus({ node }) {
  return async ({ directory }) => {
    const onEvent = createStatusTracker((...args) => reportToStatusScript(node, directory, ...args));
    return { event: async ({ event }) => onEvent(event) };
  };
}

// 从前装的插件文件引的是这个名字（hare doctor 会提醒重装）
export const HareStatus = createHareStatus({ node: 'node' });
