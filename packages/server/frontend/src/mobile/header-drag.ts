import { useEffect } from 'react';
import { LEFT, RIGHT, type Ref } from '../split/halves';
import { sessionDrag } from '../split/session-drag';
import { SIDES, type SideName } from '../split/side';
import { useCommittedCallback } from '../useCommittedCallback';
import { stage } from './stage';

/** 手指挪出这么远才算拿起来；往旁边再挪出这么远，才算要放到那一边。往下划一下、点按钮时手抖都不会分屏 */
const PICK_UP_PX = 16, ASIDE_PX = 64;

/** 能拖的顶栏。分着屏时，盖住一半的整页自己也有一条 */
const BAR = '.mobile-header, .mobile-half[data-side] .page-header';
/** 顶栏上会打开列表、菜单、设置的按钮：点它们键盘该收起来 */
const OPENS = '.mobile-header-details > button:not(.terminal-reconnect), .mobile-header-more:not(.mobile-header-split)';

/**
 * 一条顶栏。ref 是上面的会话；null：那一半没有会话，或者盖着文档页，拖过去是两边对调。
 * side：它现在在哪一边，分着屏时才有，拖回自己这边等于没拖。
 */
export interface Head { ref: Ref | null; title: string; side?: SideName }

/**
 * 手指开始拖东西时调一次：告诉浏览器这不是在滚动。touch-action: none 只是不让页面滚，松手之后 Chrome 仍以为在惯性滚动
 * （Linux 上看得到，安卓是同一套代码，mac 上没有），接下来半秒里点的第一下被它拿去停住滚动，按钮、输入框都收不到。
 */
export function notScrolling({ pointerType }: { pointerType: string }) {
  if (pointerType !== 'touch') return;
  const dragging = new AbortController(), options = { capture: true, signal: dragging.signal };
  window.addEventListener('touchmove', event => event.preventDefault(), { ...options, passive: false });
  for (const end of ['touchend', 'touchcancel']) window.addEventListener(end, () => dragging.abort(), options);
}

/** 手指按在一条顶栏上：挪开就拿起来，松手放下 */
function press({ ref, title, side: from }: Head, { clientX, clientY }: PointerEvent) {
  let picked = false;
  const released = new AbortController(), options = { capture: true, signal: released.signal };
  window.addEventListener('contextmenu', event => event.preventDefault(), options);   // 按住不放不是要菜单
  window.addEventListener('pointermove', event => {
    if (picked || !event.isPrimary || Math.hypot(event.clientX - clientX, event.clientY - clientY) < PICK_UP_PX) return;
    picked = true;
    notScrolling(event);
    sessionDrag.start(ref, title, ({ x }) => {
      const { left, width } = stage(), side = x < left + width / 2 ? LEFT : RIGHT;
      return Math.abs(x - clientX) < ASIDE_PX || SIDES[side] === from ? null : side;
    });
  }, options);
  window.addEventListener('pointerup', event => {
    if (!event.isPrimary) return;
    released.abort();
    if (!picked) return;
    // 松手的地方也许正是一个按钮：这一下不算点它
    const swallow = (click: MouseEvent) => { click.stopPropagation(); click.preventDefault(); };
    window.addEventListener('click', swallow, true);
    setTimeout(() => window.removeEventListener('click', swallow, true));
    sessionDrag.drop();
  }, options);
  window.addEventListener('pointercancel', event => {
    if (!event.isPrimary) return;
    released.abort();
    sessionDrag.cancel();
  }, options);
}

/** 分着屏时点一条顶栏，是换到那一半接着打字：不让它拿走焦点，键盘开着就还开着 */
function keepFocus(event: MouseEvent) {
  const target = event.target as Element;
  if (target.closest('.mobile-header[data-side]') && !target.closest(OPENS)) event.preventDefault();
}

/** 拖着顶栏把会话放到左边或右边 */
export function useHeaderDrag(heads: Head[]) {
  const onPointerDown = useCommittedCallback((event: PointerEvent) => {
    const target = event.target as Element, bar = target.closest(BAR);
    if (!bar || target.closest('.doc-tabs-list') || event.button !== 0 || !event.isPrimary) return;   // 标签条横着划是在翻标签
    const side = bar.closest<HTMLElement>('[data-side]')?.dataset.side, head = heads.find(head => head.side === side);
    if (head) press(head, event);
  });
  useEffect(() => {
    window.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('mousedown', keepFocus);
    return () => { window.removeEventListener('pointerdown', onPointerDown); window.removeEventListener('mousedown', keepFocus); };
  }, [onPointerDown]);
}
