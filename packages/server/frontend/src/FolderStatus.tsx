import { useT } from './i18n/react';
import { phasesByAttention } from './pixel-office/sessionPhase';
import type { AgentPhase } from './pixel-office/types';
import { sessionLightStyle, sessionLightTitle } from './session-light';
import { useTheme } from './theme';

const countKeys = {
  permission: 'sessions.groupWaiting', done: 'sessions.groupDone', working: 'sessions.groupWorking',
} as const;

export function FolderStatus({ counts }: { counts: Record<AgentPhase, number> }) {
  const T = useTheme();
  const t = useT();
  const phase = phasesByAttention.find(p => counts[p] > 0);
  if (!phase) return null;
  const text = phasesByAttention.filter(p => p !== 'idle')
    .filter(p => counts[p] > 0).map(p => t(countKeys[p], { count: counts[p] })).join(' · ');
  const label = text || sessionLightTitle(phase);
  return (
    <span className="folder-status" data-phase={phase} role="img" aria-label={label} title={label}
      style={{
        display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, color: T.textSecondary,
        fontSize: '0.7rem', lineHeight: 1.4,
        ...(text ? { order: 1, flexBasis: '100%', paddingInlineStart: 17 } : {}),
      }}>
      <span aria-hidden="true" style={{ width: 7, height: 7, flexShrink: 0, borderRadius: '50%', ...sessionLightStyle(T, phase, 3) }} />
      {text}
    </span>
  );
}
