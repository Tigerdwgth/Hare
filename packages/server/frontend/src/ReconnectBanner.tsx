import { useEffect, useState, type CSSProperties } from 'react';
import { useT } from './i18n/react';
import { useTheme } from './theme';

/** 和 relay 断开这么久才显示横幅：一两秒就连回来的，终端不变高矮，选中的文字、看的位置都不动 */
export const BANNER_DELAY_MS = 2000;

/** 「N 秒后重试」：换了重连时刻就按 key 重新挂载，起点取挂载这一刻，之后每秒走一次（只重渲染它自己）。 */
function RetryCountdown({ at }: { at: number }) {
  const t = useT();
  const T = useTheme();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span style={{ color: T.textMuted }}>{t('common.retryIn', { seconds: Math.max(0, Math.ceil((at - now) / 1000)) })}</span>;
}

const barStyle = (T: ReturnType<typeof useTheme>): CSSProperties => ({
  flexShrink: 0, background: T.bgCard, color: T.textPrimary, borderBottom: `1px solid ${T.border}`,
  display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, padding: '7px 12px', fontSize: T.fontCaption,
});
const actionStyle = (T: ReturnType<typeof useTheme>): CSSProperties => ({
  marginLeft: 'auto', background: T.accentDim, color: T.accent, border: `1px solid ${T.borderAccent}`,
  borderRadius: T.radiusSm, padding: '2px 10px', font: 'inherit', fontWeight: 600, cursor: 'pointer',
});

/**
 * 连接中断的横幅。
 * - 不带 machineId：页面和 relay 断了，过 BANNER_DELAY_MS 才显示。retryAt 是下一次自动重连的时刻，有就显示倒计时和「立即重连」；
 *   正在连（或续期中）时 retryAt 为 null，只显示「正在重连」。
 * - 带 machineId：这个终端所在的开发机不在线（没有倒计时，等开发机自己连回来）。
 * 倒计时不放进 role=status，读屏不会每秒念一遍。
 */
export default function ReconnectBanner({ machineId, retryAt = null, onRetry }: { machineId?: string; retryAt?: number | null; onRetry?: () => void }) {
  const t = useT();
  const T = useTheme();
  const [shown, setShown] = useState(machineId !== undefined);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), BANNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!shown) return null;
  return <div className="reconnect-banner" style={barStyle(T)}>
    <span aria-hidden="true" style={{ background: T.textMuted, width: 8, height: 8, borderRadius: '50%' }} />
    <span role="status">{machineId === undefined ? t('common.reconnecting') : t('errors.machine_offline', { machineId })}</span>
    {retryAt !== null && <RetryCountdown key={retryAt} at={retryAt} />}
    {retryAt !== null && onRetry && <button type="button" onClick={onRetry} style={actionStyle(T)}>{t('common.reconnectNow')}</button>}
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
