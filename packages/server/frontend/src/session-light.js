import { t } from './i18n';

export function sessionLightTitle(phase) {
  return t(`status.${phase}`);
}

/** 只有黄灯在动（motion.css）：红灯一直亮着，一眼就能数清有几个在等人 */
export function sessionLightStyle(T, phase, glowPx) {
  const waiting = phase === 'permission' || phase === 'question';
  const color = waiting ? T.danger : (phase === 'working' ? T.working : T.success);
  return {
    background: color,
    boxShadow: `0 0 ${glowPx}px ${color}`,
    animation: phase === 'working' ? 'hare-working 1.5s infinite' : undefined,
  };
}
