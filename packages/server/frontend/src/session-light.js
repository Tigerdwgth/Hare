// 会话状态灯：黄灯 = agent 正在工作，绿灯 = 空闲，红灯 = 有问题等你回答（agent 调了 hare_ask / msg ask，
// relay 给会话带 askOpen）。桌面版和手机版共用。
export const SESSION_WORKING_LABEL = '工作中';
export const SESSION_IDLE_LABEL = '空闲';
export const SESSION_ASK_LABEL = '等你回答';

/** @param {boolean} [askOpen] 有没人答的提问时盖过工作中 / 空闲 */
export function sessionLightTitle(isRunning, askOpen = false) {
  if (askOpen) return SESSION_ASK_LABEL;
  return isRunning ? SESSION_WORKING_LABEL : SESSION_IDLE_LABEL;
}

export function sessionLightStyle(T, isRunning, glowPx, askOpen = false) {
  const color = askOpen ? T.danger : (isRunning ? T.working : T.success);
  return {
    background: color,
    boxShadow: `0 0 ${glowPx}px ${color}`,
    animation: askOpen || isRunning ? 'pulse 1.5s infinite' : undefined,
  };
}
