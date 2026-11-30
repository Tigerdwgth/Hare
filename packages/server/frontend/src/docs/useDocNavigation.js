import { useCallback, useRef, useState } from 'react';

const HISTORY_LIMIT = 50;

/**
 * 文档之间的跳转记录（点清单、点文档里的链接都算一步，可以退回上一篇）。
 * @returns {{ current: { path: string, hash: string, seq: number } | null, canGoBack: boolean,
 *   open: (path: string, hash?: string) => void, back: () => void }}
 */
export default function useDocNavigation() {
  const [stack, setStack] = useState([]);
  const seqRef = useRef(0);
  const open = useCallback((path, hash = '') => {
    const entry = { path, hash, seq: ++seqRef.current };
    setStack((s) => {
      // 还在同一篇（只是换了个锚点）：替换当前这一步，不往记录里堆
      if (s.length && s[s.length - 1].path === path) return [...s.slice(0, -1), entry];
      return [...s, entry].slice(-HISTORY_LIMIT);
    });
  }, []);
  const back = useCallback(() => setStack(s => s.slice(0, -1)), []);
  return { current: stack[stack.length - 1] || null, canGoBack: stack.length > 1, open, back };
}
