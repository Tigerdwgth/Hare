import { useCallback, useEffect, useRef, useState } from 'react';

// 桌面版文档面板的摆法：开没开、多宽、是不是铺满整宽。按浏览器记在 localStorage 里（和侧栏宽度一样，换台电脑各记各的）。

const STORAGE_KEY = 'hare-docs-panel';
const DEFAULT_WIDTH = 520;
export const MIN_PANEL_WIDTH = 320;      // 面板最窄
export const MIN_TERMINAL_WIDTH = 320;   // 并排时至少给终端留这么宽
export const WIDE_PANEL_WIDTH = 760;     // 面板到这个宽度，清单从上面挪到左边

/** 并排时面板外壳的 width：窗口窄的时候由后一项兜住，给终端留够 MIN_TERMINAL_WIDTH */
export function panelWidthCss(width) {
  return `min(${width}px, calc(100% - ${MIN_TERMINAL_WIDTH}px))`;
}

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
 * @returns {{ open: boolean, isOpen: (scope: string) => boolean, setOpenOf: (scope: string, open: boolean) => void, expanded: boolean, width: number, dragging: boolean,
 *   attachRow: (el: HTMLElement | null) => void, toggleOpen: () => void, close: () => void,
 *   toggleExpanded: () => void, present: () => void, halve: () => void, onResizeStart: (e: PointerEvent) => void,
 *   nudge: (delta: number) => void, maxWidth: number }}
 *   attachRow 当作 ref 挂在「终端 + 面板」那一行上：拖动时按它的右边缘和宽度算面板宽度
 */
export default function useDocsPanelLayout(scope = '') {
  const [layout, setLayout] = useState(load);
  const initialLayout = useRef(layout);
  const [dragging, setDragging] = useState(false);
  const rowRef = useRef(null);
  // 「终端 + 面板」那一行有多宽：面板最宽能拉到哪（分隔条的 aria-valuemax、键盘调宽的上限）跟着它
  const [rowWidth, setRowWidth] = useState(0);
  const rowObserver = useRef(null);
  const attachRow = useCallback((el) => {
    rowObserver.current?.disconnect();
    rowRef.current = el;
    if (!el) return;
    rowObserver.current = new ResizeObserver(() => setRowWidth(el.getBoundingClientRect().width));
    rowObserver.current.observe(el);
  }, []);
  const maxWidth = Math.max(MIN_PANEL_WIDTH, rowWidth - MIN_TERMINAL_WIDTH);

  // 拖动过程中不逐帧写 localStorage，松手后再落盘
  useEffect(() => {
    if (!dragging && layout !== initialLayout.current) localStorage.setItem(STORAGE_KEY, JSON.stringify(layout));
  }, [layout, dragging]);

  const [sessionOpens, setSessionOpens] = useState(() => JSON.parse(sessionStorage.getItem('hare-show-panels') ?? '{}'));
  /** 打开或收起某个会话的面板，不管现在看的是不是它 */
  const setOpenOf = useCallback((of, value) => setSessionOpens(previous => ({ ...previous, [of]: value })), []);
  /** 某个会话的面板开没开；没单独开关过的跟着 layout.open */
  const isOpen = of => of && Object.hasOwn(sessionOpens, of) ? sessionOpens[of] : layout.open;
  const open = isOpen(scope);
  const setSessionOpen = useCallback(value => {
    if (!scope) return;
    setSessionOpens(previous => ({...previous, [scope]: value}));
  }, [scope]);
  useEffect(() => {
    if (Object.keys(sessionOpens).length) sessionStorage.setItem('hare-show-panels', JSON.stringify(sessionOpens));
  }, [sessionOpens]);
  const toggleOpen = useCallback(() => {
    if (scope) setSessionOpen(!open);
    else setLayout(prev => ({ ...prev, open: !prev.open }));
  }, [scope, open, setSessionOpen]);
  const close = useCallback(() => {
    if (scope) setSessionOpen(false);
    else setLayout(prev => ({ ...prev, open: false }));
  }, [scope, setSessionOpen]);
  const toggleExpanded = useCallback(() => setLayout(prev => ({ ...prev, expanded: !prev.expanded })), []);
  const present = useCallback(() => {
    const half = Math.ceil(rowRef.current.getBoundingClientRect().width / 2);
    setSessionOpen(true);
    setLayout(prev => ({ ...prev, width: prev.sized ? prev.width : Math.max(prev.width, half), sized: true }));
  }, [setSessionOpen]);

  const halve = useCallback(() => {
    const { width } = rowRef.current.getBoundingClientRect();
    setLayout(prev => ({ ...prev, width: Math.max(MIN_PANEL_WIDTH, Math.round(width / 2)), sized: true }));
  }, []);

  // 拖动把手是面板外壳的直接子元素：拖动中按帧直接改外壳宽度，不经 React（每个 pointermove 都重渲染整页太贵）；
  // 跨过宽排版阈值时提交一次（清单要换到左边），松手才写 state，再由上面的效应落盘
  const shellRef = useRef(null);
  const onResizeStart = useCallback((e) => {
    e.preventDefault();
    shellRef.current = e.currentTarget.parentElement;
    setDragging(true);
  }, []);

  useEffect(() => {
    if (!dragging) return undefined;
    const shell = shellRef.current;
    let latest = null;
    let wide = layout.width >= WIDE_PANEL_WIDTH;
    let frame = 0;
    const paint = () => {
      frame = 0;
      shell.style.width = panelWidthCss(latest);
    };
    const onMove = (e) => {
      const rect = rowRef.current.getBoundingClientRect();
      const max = Math.max(MIN_PANEL_WIDTH, rect.width - MIN_TERMINAL_WIDTH);
      latest = Math.round(Math.min(max, Math.max(MIN_PANEL_WIDTH, rect.right - e.clientX)));
      if ((latest >= WIDE_PANEL_WIDTH) !== wide) {
        wide = !wide;
        const width = latest;
        setLayout(prev => ({ ...prev, width, sized: true }));
      }
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const onUp = () => {
      cancelAnimationFrame(frame);
      if (latest !== null) {
        paint();
        const width = latest;
        setLayout(prev => ({ ...prev, width, sized: true }));
      }
      setDragging(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
  }, [dragging]);

  // 键盘调宽：面板在右边、分隔条在它左边缘，所以 ← 变宽、→ 变窄（delta 为正 = 变宽）
  const nudge = useCallback((delta) => {
    const { width: row } = rowRef.current.getBoundingClientRect();
    setRowWidth(row);
    const max = Math.max(MIN_PANEL_WIDTH, row - MIN_TERMINAL_WIDTH);
    setLayout(prev => ({ ...prev, width: Math.round(Math.min(max, Math.max(MIN_PANEL_WIDTH, prev.width + delta))), sized: true }));
  }, []);

  return { ...layout, open, isOpen, setOpenOf, dragging, attachRow, toggleOpen, close, toggleExpanded, onResizeStart, present, halve, nudge, maxWidth };
}
