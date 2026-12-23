import UsagePanel from '../UsagePanel';
import { Icon } from '../icons';
import { useT } from '../i18n/react';
import { useTheme } from '../theme';

/** 用量整页：右上角的关闭按钮 + 与桌面版同一个用量面板 */
export default function MobileUsage({ onClose, ...panel }) {
  const T = useTheme();
  const t = useT();
  return <>
    <button onClick={onClose} aria-label={t('common.close')} style={{
      minWidth: 44, minHeight: 44, display: 'flex', alignItems: 'center', justifyContent: 'center', alignSelf: 'flex-end', flexShrink: 0,
      background: 'none', border: 'none', color: T.textSecondary, fontSize: '1.05rem',
    }}><Icon name="close" size={20} /></button>
    <UsagePanel {...panel} />
  </>;
}
