import { useEffect, useState, type RefObject } from 'react';

/**
 * 一条横向滚动、藏起滚动条的内容（顶部额度条、会话标签）：竖着滚的滚轮也横着走，并说明两头还有没有看不见的。
 * count：里面有几项，变了就重新量。返回值里的 onScroll 挂在同一个元素上。
 */
export function useSidewaysScroll(scroller: RefObject<HTMLElement | null>, count: number) {
  const [more, setMore] = useState({ before: false, after: false });
  function measure() {
    const el = scroller.current!;
    const before = el.scrollLeft > 1, after = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setMore(m => m.before === before && m.after === after ? m : { before, after });
  }
  useEffect(() => {
    const el = scroller.current!;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    // The scrollbar is hidden, so a vertical wheel scrolls the strip sideways.
    const wheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => { observer.disconnect(); el.removeEventListener('wheel', wheel); };
  }, [count]);   // eslint-disable-line react-hooks/exhaustive-deps
  return { ...more, onScroll: measure };
}
