import { useT } from './i18n/react';
import { phasesByAttention } from './pixel-office/sessionPhase';
import type { AgentPhase } from './pixel-office/types';
import { sessionLightStyle, sessionLightTitle } from './session-light';
import { useTheme } from './theme';

/** plain: only the light, its words in the tooltip. */
export function FolderStatus({ counts, plain }: { counts: Record<AgentPhase, number>; plain?: boolean }) {
  const T = useTheme();
  const t = useT();
  const phase = phasesByAttention.find(p => counts[p] > 0);
  if (!phase) return null;
  const text = phasesByAttention.filter(p => p !== 'idle')
    .filter(p => counts[p] > 0).map(p => t('sessions.phaseCount', { count: counts[p], status: sessionLightTitle(p) })).join(' · ');
  const label = text || sessionLightTitle(phase);
  return (
    <span className="folder-status" data-phase={phase} role="img" aria-label={label} title={label}
      style={{
        display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, color: T.textSecondary,
        fontSize: T.fontCaption, lineHeight: 1.4, whiteSpace: 'normal',
        ...(text && !plain ? { order: 1, flexBasis: '100%', paddingInlineStart: 17 } : {}),
      }}>
      <span aria-hidden="true" style={{ width: 7, height: 7, flexShrink: 0, borderRadius: '50%', ...sessionLightStyle(T, phase, 3) }} />
      {!plain && text}
    </span>
  );
}
