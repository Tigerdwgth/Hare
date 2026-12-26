import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { loadTabsPosition, saveTabsPosition } from './machine-prefs';
import { sessionKey } from './session-key';

// 会话标签位置（docs/appearance.md）：左侧 = 只有侧栏里的会话列表；顶部 = 开着的会话另在终端上方排成一条标签。
// 按设备记（machine-prefs.js），改了当场生效，同一个浏览器里别的标签页也跟着变。

export type TabsPosition = 'left' | 'top';

const listeners = new Set<() => void>();

export function chooseTabsPosition(position: TabsPosition) {
  saveTabsPosition(position);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function useTabsPosition(): TabsPosition {
  return useSyncExternalStore(subscribe, loadTabsPosition);
}

/**
 * 换位置的那一刻侧栏跟着变：放到顶部就收成窄条、把宽度让给终端，放回左侧就展开。
 * 只认「变了」，不认「现在是哪个」：之后用户自己展开或收起侧栏，刷新页面也不会被改回去。
 * @returns 正在换：这一下侧栏宽度不走过渡动画，终端的高和宽一起变，只重排、只通知开发机一次
 */
export function useSidebarFollowsTabs(position: TabsPosition, sidebar: { collapsed: boolean; toggle: () => void }): boolean {
  const applied = useRef(position);
  useLayoutEffect(() => {
    if (applied.current === position) return;
    applied.current = position;
    if (sidebar.collapsed !== (position === 'top')) sidebar.toggle();
  }, [position, sidebar]);
  const [settled, setSettled] = useState(position);
  useEffect(() => {
    // 等新宽度画出来，再把过渡动画放回去：第一帧画它，第二帧到了才算画过。按时间等不行：画面跟不上时还没画就放回去了，照样走动画
    let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => setSettled(position)); });
    return () => cancelAnimationFrame(frame);
  }, [position]);
  return settled !== position;
}

/** 终端面板在页面里的次序：先打开的在前，拖动标签不改它。挪动页面上的 xterm 会丢掉它的焦点和滚动位置。 */
export function useOpeningOrder<T extends { machineId: string; sessionId: string }>(terminals: T[]): T[] {
  const [opened] = useState(() => new Map<string, number>());
  return useMemo(() => {
    const at = (term: T) => {
      const key = sessionKey(term.machineId, term.sessionId);
      if (!opened.has(key)) opened.set(key, opened.size);
      return opened.get(key)!;
    };
    return terminals.map(term => ({ term, at: at(term) })).sort((a, b) => a.at - b.at).map(({ term }) => term);
  }, [terminals, opened]);
}
