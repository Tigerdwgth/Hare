import { t } from './i18n';

export function sessionLightTitle(phase) {
  return t(`status.${phase}`);
}

export function sessionLightStyle(T, phase, glowPx) {
  const waiting = phase === 'permission' || phase === 'question';
  const color = waiting ? T.danger : (phase === 'working' ? T.working : T.success);
  return {
    background: color,
    boxShadow: `0 0 ${glowPx}px ${color}`,
    animation: waiting || phase === 'working' ? 'pulse 1.5s infinite' : undefined,
  };
}
