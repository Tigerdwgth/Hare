import { useEffect, useState } from 'react';
import { actionStyle, barStyle, dotStyle } from './banner-style';
import { useT } from './i18n/react';
import { useTheme } from './theme';

/** 和 relay 断开这么久才显示横幅：一两秒就连回来的，终端不变高矮，选中的文字、看的位置都不动 */
const BANNER_DELAY_MS = 2000;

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

/**
 * 页面和 relay 断了的横幅，过 BANNER_DELAY_MS 才显示。retryAt 是下一次自动重连的时刻，有就显示倒计时和「立即重连」；
 * 正在连（或续期中）时 retryAt 为 null，只显示「正在重连」。倒计时不放进 role=status，读屏不会每秒念一遍。
 */
export default function ReconnectBanner({ retryAt, onRetry }: { retryAt: number | null; onRetry: () => void }) {
  const t = useT();
  const T = useTheme();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), BANNER_DELAY_MS);
    return () => clearTimeout(timer);
  }, []);
  return shown && <div className="reconnect-banner" style={barStyle(T)}>
    <span aria-hidden="true" style={dotStyle(T)} />
    <span role="status">{t('common.reconnecting')}</span>
    {retryAt !== null && <>
      <RetryCountdown key={retryAt} at={retryAt} />
      <button type="button" onClick={onRetry} style={actionStyle(T)}>{t('common.reconnectNow')}</button>
    </>}
  </div>;
}
