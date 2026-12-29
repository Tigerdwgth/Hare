import { useT } from './i18n/react';
import { useTheme } from './theme';
import { Icon } from './icons';
import { shortMachineId } from './machine-name';
import { useMachineLoad, type MachineLoadStore } from './machine-load-store';

export interface Suggestion { machineId: string; sessionId: string; to: string }

export default function RebalanceSuggestions({ loads, onPick }: {
  loads: MachineLoadStore; onPick(s: Suggestion): void;
}) {
  const T = useTheme();
  const t = useT();
  const { rebalanceSuggestions: suggestions } = useMachineLoad(loads);
  if (!suggestions.length) return null;
  return <section aria-label={t('migrate.rebalance')} style={{ padding: '8px 12px', borderBottom: `1px solid ${T.border}`,
    display: 'flex', flexWrap: 'wrap', gap: '5px 10px', alignItems: 'center', color: T.textSecondary, fontSize: T.fontCaption }}>
    <strong>{t('migrate.rebalance')}</strong>
    {suggestions.map(s => <button key={JSON.stringify([s.machineId, s.sessionId, s.to])} type="button" onClick={() => onPick(s)}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, borderRadius: T.radiusSm, border: `1px solid ${T.borderAccent}`,
        font: 'inherit', color: T.accent, background: T.accentDim, padding: '5px 8px', cursor: 'pointer', overflowWrap: 'anywhere' }}>
      <Icon name="truck" size={14} />{t('migrate.rebalanceRoute', { session: shortMachineId(s.machineId) + '/' + s.sessionId, to: shortMachineId(s.to) })}
    </button>)}
  </section>;
}
