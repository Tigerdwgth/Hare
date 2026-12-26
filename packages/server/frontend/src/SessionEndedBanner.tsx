import { actionStyle, barStyle } from './banner-style';
import { useT } from './i18n/react';
import { useTheme } from './theme';

/** 手机上：开发机在线、列表也到了，里面却没有这个会话，自己退出了，或者现在的筛选看不见它。标签没有别处可关，这里给一个按钮。 */
export default function SessionEndedBanner({ onClose }: { onClose: () => void }) {
  const t = useT();
  const T = useTheme();
  return <div className="session-ended-banner" style={barStyle(T)}>
    <span role="status">{t('terminal.sessionEnded')}</span>
    <button type="button" onClick={onClose} style={actionStyle(T)}>{t('mobile.closeTab')}</button>
  </div>;
}
