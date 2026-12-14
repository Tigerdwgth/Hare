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
  // 只显示图标，名字放在悬停提示和读屏标签里
  const name = t(harness.labelKey);
  return <span className="session-harness" data-harness={harness.id} role="img" title={name} aria-label={name} style={{
    display: 'inline-flex', alignItems: 'center', flexShrink: 0, color, lineHeight: 1.5,
  }}>{'logo' in harness ? <ProviderLogo provider={harness.logo} size={12} className="session-harness-logo" /> : <Icon name={harness.icon} size={12} />}</span>;
}
