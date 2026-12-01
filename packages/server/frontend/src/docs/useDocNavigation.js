import { useCallback, useRef, useState } from 'react';

/**
 * 文档之间的跳转记录（点清单、点文档里的链接都算一步，可以退回上一篇）。
 * @returns {{ current: { path: string, hash: string, search: string, seq: number } | null, canGoBack: boolean,
 *   open: (path: string, hash?: string, search?: string) => void, openIfEmpty: (path: string) => void, back: () => void }}
 *   openIfEmpty：还什么都没打开时才打开（面板拿到清单后自动开第一篇用）。判断放在状态更新里做：
 *   清单刚画出来、自动打开还没执行的那一刻用户已经点了一篇的话，不能再把第一篇压到它上面
 */
export default function useDocNavigation() {
  const [stack, setStack] = useState([]);
  const seqRef = useRef(0);
  const open = useCallback((path, hash = '', search = '') => {
    const entry = { path, hash, search, seq: ++seqRef.current };
    setStack((s) => {
      // 还在同一篇（只是换了个锚点）：替换当前这一步，不往记录里堆
      const current = s.at(-1);
      if (current && current.path === path && current.search === search) return [...s.slice(0, -1), entry];
      return [...s, entry];
    });
  }, []);
  const openIfEmpty = useCallback((path) => {
    setStack((s) => (s.length ? s : [{ path, hash: '', search: '', seq: ++seqRef.current }]));
  }, []);
  const back = useCallback(() => setStack(s => s.slice(0, -1)), []);
  return { current: stack[stack.length - 1] || null, canGoBack: stack.length > 1, open, openIfEmpty, back };
}
