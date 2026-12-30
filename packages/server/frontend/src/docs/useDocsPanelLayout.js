import { useCallback, useEffect, useRef, useState } from 'react';

// 桌面版文档面板的摆法：开没开、多宽、是不是铺满整宽。按浏览器记在 localStorage 里（和侧栏宽度一样，换台电脑各记各的）。

const STORAGE_KEY = 'hare-docs-panel';
const DEFAULT_WIDTH = 520;

function load() {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
  return {
    open: saved.open === true,
    expanded: saved.expanded === true,
    width: Number.isFinite(saved.width) ? saved.width : DEFAULT_WIDTH,
    ...(saved.sized || (saved.width !== undefined && saved.width !== DEFAULT_WIDTH) ? {sized: true} : {}),
  };
}

/**
 * @param {string} scope 眼前是哪一组文档
 * @param {number} rowWidth 「终端 + 面板」那一行有多宽
 * @returns {{ open: boolean, isOpen: (scope: string) => boolean, setOpenOf: (scope: string, open: boolean) => void, expanded: boolean, width: number,
 *   moveOpen: (from: string, to: string) => void, toggleExpanded: () => void, present: () => void, setWidth: (width: number) => void }}
 */
export default function useDocsPanelLayout(scope, rowWidth) {
  const [layout, setLayout] = useState(load);
  const initialLayout = useRef(layout);
  useEffect(() => {
    if (layout !== initialLayout.current) localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  }, [layout]);

  const [sessionOpens, setSessionOpens] = useState(() => JSON.parse(sessionStorage.getItem('hare-show-panels') ?? '{}'));
  /** 打开或收起某个会话的面板，不管现在看的是不是它。of 是空串：relay 不会按会话分，所有会话共用一个 */
  const setOpenOf = useCallback((of, value) => {
    if (of) setSessionOpens(previous => ({ ...previous, [of]: value }));
    else setLayout(prev => ({ ...prev, open: value }));
  }, []);
  /** 会话改名：它的面板开没开跟着走 */
  const moveOpen = useCallback((from, to) => setSessionOpens(({ [from]: value, ...rest }) => value === undefined ? rest : { ...rest, [to]: value }), []);
  /** 某个会话的面板开没开；没单独开关过的跟着 layout.open */
  const isOpen = of => of && Object.hasOwn(sessionOpens, of) ? sessionOpens[of] : layout.open;
  const open = isOpen(scope);
  useEffect(() => {
    if (Object.keys(sessionOpens).length) sessionStorage.setItem('hare-show-panels', JSON.stringify(sessionOpens));
  }, [sessionOpens]);
  const toggleExpanded = useCallback(() => setLayout(prev => ({ ...prev, expanded: !prev.expanded })), []);
  const present = useCallback(() => {
    setOpenOf(scope, true);
    setLayout(prev => ({ ...prev, width: prev.sized ? prev.width : Math.max(prev.width, Math.ceil(rowWidth / 2)), sized: true }));
  }, [scope, rowWidth, setOpenOf]);

  const setWidth = useCallback(width => setLayout(prev => ({ ...prev, width: Math.round(width), sized: true })), []);

  return { ...layout, open, isOpen, setOpenOf, moveOpen, toggleExpanded, present, setWidth };
}
