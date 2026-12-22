import { useState, useCallback, useEffect, useRef } from 'react';

// 拖动把手必须是被调宽那一列的直接子元素：按下时取它的父元素，拖动中按帧直接改父元素的宽度，
// 不经 React（每个 pointermove 都重渲染整页，会话多、终端多时就拖不动）。
// 只在拖进 / 拖出折叠区、跨过 breakpoints 里的宽度（调用方据此换布局）时提交一次，松手才写 state 与 localStorage。
export default function useResizable({
  min = 196, max = 400, defaultWidth = 240,
  collapseThreshold = 120, collapsedWidth = 48, breakpoints = []
} = {}) {
  const [width, setWidth] = useState(() => {
    const saved = localStorage.getItem('sidebar-width');
    if (saved === null) return defaultWidth;
    const parsed = Number(saved);
    const width = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : defaultWidth;
    if (width !== parsed) localStorage.setItem('sidebar-width', String(width));
    return width;
  });
  const [collapsed, setCollapsed] = useState(() => {
    return localStorage.getItem('sidebar-collapsed') === 'true';
  });
  const [dragging, setDragging] = useState(false);
  const columnRef = useRef(null);

  const onPointerDown = useCallback((e) => {
    e.preventDefault();
    columnRef.current = e.currentTarget.parentElement;
    setDragging(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  }, []);

  useEffect(() => {
    if (!dragging) return;
    const column = columnRef.current;
    let latestWidth = width;
    let latestCollapsed = collapsed;
    let committed = { width, collapsed };
    let frame = 0;
    const band = (w) => breakpoints.filter(b => w < b).length;
    const paint = () => {
      frame = 0;
      column.style.width = `${latestCollapsed ? collapsedWidth : latestWidth}px`;
    };
    const onMove = (e) => {
      latestCollapsed = e.clientX < collapseThreshold;
      if (!latestCollapsed) latestWidth = Math.min(max, Math.max(min, e.clientX));
      if (latestCollapsed !== committed.collapsed || band(latestWidth) !== band(committed.width)) {
        committed = { width: latestWidth, collapsed: latestCollapsed };
        setCollapsed(latestCollapsed);
        setWidth(latestWidth);
      }
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const onUp = () => {
      cancelAnimationFrame(frame);
      paint();
      setCollapsed(latestCollapsed);
      setWidth(latestWidth);
      setDragging(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      localStorage.setItem('sidebar-width', String(latestWidth));
      localStorage.setItem('sidebar-collapsed', String(latestCollapsed));
    };
    // 用 Pointer Events 统一鼠标与触屏：平板/触摸屏也能拖拽调宽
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

  const onDoubleClick = useCallback(() => {
    setCollapsed(false);
    setWidth(defaultWidth);
    localStorage.setItem('sidebar-width', String(defaultWidth));
    localStorage.setItem('sidebar-collapsed', 'false');
  }, [defaultWidth]);

  // 键盘调宽（分隔条上的 ←/→）：只在 min~max 之间挪，不会因此收起；收着时按 → 先展开
  const nudge = useCallback((delta) => {
    if (collapsed) {
      if (delta <= 0) return;
      setCollapsed(false);
      localStorage.setItem('sidebar-collapsed', 'false');
      return;
    }
    const next = Math.min(max, Math.max(min, width + delta));
    setWidth(next);
    localStorage.setItem('sidebar-width', String(next));
  }, [collapsed, width, min, max]);

  const toggle = useCallback(() => {
    setCollapsed(c => {
      localStorage.setItem('sidebar-collapsed', String(!c));
      return !c;
    });
  }, []);

  return {
    width: collapsed ? collapsedWidth : width,
    collapsed, dragging, onPointerDown, onDoubleClick, toggle, nudge, min, max,
  };
}
