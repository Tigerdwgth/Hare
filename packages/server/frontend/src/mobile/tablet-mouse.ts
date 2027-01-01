import { useEffect } from 'react';
import './tablet-mouse.css';

// 平板接着鼠标、触控板（docs/split-view.md 第 7 节）：右键就是那里的 ⋯，停在上面的亮一点。终端里点链接、拖着选见 MobileTerminal.jsx。

/** 右键点在哪里，那里的 ⋯ 是哪一个：行里的、顶栏里的；终端的在它下面那排键里。顶栏收成一行时没有 */
function moreOf(target: Element) {
  const place = target.closest('.mobile-session-row, [data-folder-id], .mobile-header') ?? target.closest('.mobile-terminal-screen')?.parentElement;
  const more = place?.querySelector<HTMLElement>('[data-more]');
  return more?.getClientRects().length ? more : undefined;
}

export function useTabletMouse() {
  useEffect(() => {
    const root = document.documentElement;
    /** 正用着鼠标。网页问不到：接着触控板时系统仍说主要用手指，手指点过的地方浏览器也算「停在上面」 */
    const onPointer = (e: PointerEvent) => { root.toggleAttribute('data-mouse', e.pointerType === 'mouse'); };
    // 键盘留在原来的地方：不然菜单关掉以后，回车按下的是右键点过的那一行
    const onMouseDown = (e: MouseEvent) => { if (e.button === 2 && moreOf(e.target as Element)) e.preventDefault(); };
    const onContextMenu = (e: MouseEvent) => {
      const more = root.hasAttribute('data-mouse') && moreOf(e.target as Element);   // 安卓上手指长按也送这个
      if (!more) return;
      e.preventDefault();
      more.click();
    };
    window.addEventListener('pointermove', onPointer, true);
    window.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('contextmenu', onContextMenu);
    return () => {
      window.removeEventListener('pointermove', onPointer, true);
      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('contextmenu', onContextMenu);
      root.removeAttribute('data-mouse');
    };
  }, []);
}
