// 会话状态灯：黄灯 = agent 正在工作，绿灯 = 空闲，红灯 = 有问题等你回答（agent 调了 hare_ask / msg ask，
// relay 给会话带 askOpen）。桌面版和手机版共用。
import { t, subscribeLocale } from './i18n';

// 三态的名字（当前界面语言）。是 live binding：切换语言时这里随之改写，导入方读到的永远是当前语言的；
// 但只在模块顶层读一次就存起来的地方不会跟着变 —— 需要跟着语言重新渲染的组件得自己 useT() / useLocale()。
export let SESSION_WORKING_LABEL = t('sessions.lightWorking');
export let SESSION_IDLE_LABEL = t('sessions.lightIdle');
export let SESSION_ASK_LABEL = t('sessions.lightAsk');
subscribeLocale(() => {
  SESSION_WORKING_LABEL = t('sessions.lightWorking');
  SESSION_IDLE_LABEL = t('sessions.lightIdle');
  SESSION_ASK_LABEL = t('sessions.lightAsk');
});

/** @param {boolean} [askOpen] 有没人答的提问时盖过工作中 / 空闲 */
export function sessionLightTitle(phase, askOpen = false) {
  if (askOpen) return t('sessions.lightAsk');
  if (phase === 'permission') return t('pixel.phasePermission');
  if (phase === 'done') return t('pixel.phaseDone');
  return t(phase === 'working' ? 'sessions.lightWorking' : 'sessions.lightIdle');
}

export function sessionLightStyle(T, phase, glowPx) {
  const color = phase === 'permission' ? T.danger : (phase === 'working' ? T.working : T.success);
  return {
    background: color,
    boxShadow: `0 0 ${glowPx}px ${color}`,
    animation: phase === 'permission' || phase === 'working' ? 'pulse 1.5s infinite' : undefined,
  };
}
