// 和 relay 断线后的重连节奏。桌面版 Dashboard 与手机版 useRelay 共用。
//
// 指数退避：1 秒起，每次翻倍，最多 30 秒；连上就回到 1 秒。
// 切回前台 / 网络恢复（笔记本休眠唤醒、手机解锁）时取消剩下的等待立刻重连；横幅上的「立即重连」同理。
// 只接管「已断开、定时器在等」这一种状态：连接中 / 已连上的不碰，4001 续期还在路上时也没有定时器，
// 不会和续期抢着拿旧票重连。

export const INITIAL_RECONNECT_DELAY = 1000;
export const MAX_RECONNECT_DELAY = 30_000;

export interface Reconnector {
  /** 连接断了：按当前退避排下一次重连 */
  schedule(): void;
  /** 连上了：退避回到起点 */
  connected(): void;
  /** 有定时器在等就立刻重连（横幅按钮、切回前台、网络恢复） */
  now(): void;
  dispose(): void;
}

/**
 * @param connect 建一条新连接
 * @param onRetryAt 下一次自动重连的时刻（毫秒时间戳）；null = 没有在等（正在连 / 已连上 / 续期中）
 */
export function createReconnector(connect: () => void, onRetryAt: (at: number | null) => void): Reconnector {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let delay = INITIAL_RECONNECT_DELAY;
  let disposed = false;

  function fire() {
    timer = null;
    onRetryAt(null);
    connect();
  }

  function now() {
    if (disposed || !timer) return;
    clearTimeout(timer);
    delay = INITIAL_RECONNECT_DELAY;
    fire();
  }

  const onWake = () => { if (document.visibilityState !== 'hidden') now(); };
  document.addEventListener('visibilitychange', onWake);
  window.addEventListener('online', onWake);

  return {
    schedule() {
      if (disposed) return;
      const wait = delay;
      delay = Math.min(delay * 2, MAX_RECONNECT_DELAY);
      timer = setTimeout(fire, wait);
      onRetryAt(Date.now() + wait);
    },
    connected() { delay = INITIAL_RECONNECT_DELAY; },
    now,
    dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('online', onWake);
    },
  };
}
