import { useSyncExternalStore } from 'react';

/** 订阅一条媒体查询（例如 '(hover: none)' = 主要输入是触屏，没有悬停），系统设置或外接设备变了会跟着变 */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    () => window.matchMedia(query).matches,
  );
}
