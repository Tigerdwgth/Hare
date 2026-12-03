import { useT } from './i18n/react';
import { useTheme } from './theme';

export default function ReconnectBanner({ machineId }: { machineId?: string }) {
  const t = useT();
  const T = useTheme();
  return <div role="status" className="reconnect-banner" style={{
    flexShrink: 0, background: T.bgCard, color: T.textPrimary, borderBottom: `1px solid ${T.border}`,
    display: 'flex', alignItems: 'center', gap: 8, padding: '7px 12px', fontSize: T.fontCaption,
  }}>
    <span aria-hidden="true" style={{ background: T.textMuted, width: 8, height: 8, borderRadius: '50%' }} />
    {machineId === undefined ? t('common.reconnecting') : t('errors.machine_offline', { machineId })}
  </div>;
}
