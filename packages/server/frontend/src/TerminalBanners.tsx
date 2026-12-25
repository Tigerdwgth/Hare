import { actionStyle, barStyle, dotStyle } from './banner-style';
import { useT } from './i18n/react';
import { useTheme } from './theme';

/** 这个终端所在的开发机不在线：没有倒计时，等开发机自己连回来 */
export function MachineOfflineBanner({ machineId }: { machineId: string }) {
  const t = useT();
  const T = useTheme();
  return <div className="reconnect-banner" style={barStyle(T)}>
    <span aria-hidden="true" style={dotStyle(T)} />
    <span role="status">{t('errors.machine_offline', { machineId })}</span>
  </div>;
}

/** 开发机在线、列表也到了，里面却没有这个会话：自己退出了，或者现在的筛选看不见它。手机的标签没有别处可关，给一个按钮。 */
export function SessionEndedBanner({ onClose }: { onClose?: () => void }) {
  const t = useT();
  const T = useTheme();
  return <div className="session-ended-banner" style={barStyle(T)}>
    <span role="status">{t('terminal.sessionEnded')}</span>
    {onClose && <button type="button" onClick={onClose} style={actionStyle(T)}>{t('mobile.closeTab')}</button>}
  </div>;
}
