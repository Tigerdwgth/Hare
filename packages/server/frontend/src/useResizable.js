import { useState, useCallback, useEffect } from 'react';

export default function useResizable({
  min = 196, max = 400, defaultWidth = 240,
  collapseThreshold = 120, collapsedWidth = 48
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

  const onPointerDown = useCallback((e) => {
    e.preventDefault();
    setDragging(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
  }, []);

  useEffect(() => {
    if (!dragging) return;
    let latestWidth = width;
    let latestCollapsed = collapsed;
    const onMove = (e) => {
      if (e.clientX < collapseThreshold) {
        latestCollapsed = true;
        setCollapsed(true);
      } else {
        const newWidth = Math.min(max, Math.max(min, e.clientX));
        latestCollapsed = false;
        latestWidth = newWidth;
        setCollapsed(false);
        setWidth(newWidth);
      }
    };
    const onUp = () => {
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
