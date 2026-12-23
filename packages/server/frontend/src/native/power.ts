// 省电：安卓的前台服务会让切到后台的页面继续跑，终端输出和直连心跳就一直占着网络。
// 切走满一分钟断开 relay 连接（终端随之退掉直连），回到前台由 relay-reconnect.ts 马上连上。
import type { RelayConnection } from '../relay-reconnect';
import { uploading } from '../upload-transport';

export const HIDDEN_PAUSE_MS = 60_000;
/** 到点时还有上传、或正在续期：过这么久再看 */
export const PAUSE_RETRY_MS = 5000;

export function savePower(relay: Pick<RelayConnection, 'pause'>): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pause = () => {
    if (uploading() || !relay.pause()) timer = setTimeout(pause, PAUSE_RETRY_MS);
  };
  const onVisibility = () => {
    clearTimeout(timer);
    if (document.visibilityState === 'hidden') timer = setTimeout(pause, HIDDEN_PAUSE_MS);
  };
  onVisibility();
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
