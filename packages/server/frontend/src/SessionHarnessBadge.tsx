import { useMemo } from 'react';
import { Icon } from './icons';
import ProviderLogo from './ProviderLogo';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import { deriveAccent } from './accent/derive';
import { sessionHarness, type HarnessSession } from './session-harness';

export default function SessionHarnessBadge({ session }: { session: HarnessSession }) {
  const T = useTheme();
  const t = useT();
  const harness = sessionHarness(session);
  const base = harness ? T[harness.color] : T.textSecondary;
  // Existing semantic tokens need the same light-surface contrast adjustment as accents.
  const color = useMemo(() => deriveAccent(base, {
    mode: T.mode, surfaces: [T.bgBase, T.bgPanel, T.bgCard, T.bgHover],
  }).accent, [base, T]);
  if (!harness) return null;
  return <span className="session-harness" data-harness={harness.id} style={{
    display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0,
    color, fontSize: '0.64rem', lineHeight: 1.5, fontFamily: T.fontSans, whiteSpace: 'nowrap',
  }}>{'logo' in harness ? <ProviderLogo provider={harness.logo} size={12} className="session-harness-logo" /> : <Icon name={harness.icon} size={12} />}
    {t(harness.labelKey)}</span>;
}
