import { useEffect, useState } from 'react';
import { actionStyle, barStyle, dotStyle } from './banner-style';
import { useT } from './i18n/react';
import { useTheme } from './theme';

/** 页面和 relay 断开超过两秒（composer-session.ts 的 useTerminalLink）。retryAt 是下一次自动重连的时刻，正在连或续期中时是 null */
export interface Offline { retryAt: number | null; onRetry: () => void }

/** 换了重连时刻就按 key 重新挂载，起点取挂载这一刻，之后每秒走一次（只重渲染它自己）。不能放进 role=status，读屏会每秒念一遍。 */
function RetryCountdown({ at, text }: { at: number; text: 'common.retryIn' | 'common.offlineRetryIn' }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span style={{ fontVariantNumeric: 'tabular-nums' }}>{t(text, { seconds: Math.max(0, Math.ceil((at - now) / 1000)) })}</span>;
}

/** 写在终端标题行里的那一句 */
export function OfflineText({ retryAt }: { retryAt: number | null }) {
  const t = useT();
  return <>
    {t(retryAt === null ? 'common.reconnectingNow' : 'common.offline')}
    {retryAt !== null && <RetryCountdown key={retryAt} at={retryAt} text="common.offlineRetryIn" />}
  </>;
}

/** 屏幕上没有终端标题时（列表、用量、像素、空页）的断线横幅 */
export default function ReconnectBanner({ retryAt, onRetry }: Offline) {
  const t = useT();
  const T = useTheme();
  return <div className="reconnect-banner" style={barStyle(T)}>
    <span aria-hidden="true" style={dotStyle(T)} />
    <span role="status">{t('common.reconnecting')}</span>
    {retryAt !== null && <>
      <span style={{ color: T.textMuted }}><RetryCountdown key={retryAt} at={retryAt} text="common.retryIn" /></span>
      <button type="button" onClick={onRetry} style={actionStyle(T)}>{t('common.reconnectNow')}</button>
    </>}
  </div>;
}
