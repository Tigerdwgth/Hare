import type { MouseEvent, PointerEvent } from 'react';

const keep = (event: { preventDefault: () => void }) => event.preventDefault();
/**
 * 按它不抢输入框的焦点，键盘不收。两个都要拦：拦下 pointerdown，别的浏览器就不再送 mousedown 了；
 * iPadOS 26、iOS 26 的 WebKit 照样送，焦点就是在 mousedown 那时走掉的。
 */
export const KEEP_FOCUS = { onPointerDown: keep, onMouseDown: keep };

/** 不再显示按下的样子 */
export function release(key: HTMLElement) {
  key.removeAttribute('data-pressed');
}

/**
 * 手机上每个键都展开这一份：不抢输入框的焦点（键盘不收），长按不出系统菜单，按下时带 data-pressed。
 * 按下的样子不用 :active：触摸时浏览器要等一会儿才给，认出长按以后又收回。断线时灰着的键不亮。
 */
export const KEY_PRESS = {
  ...KEEP_FOCUS,
  onPointerDown(event: PointerEvent<HTMLElement>) {
    keep(event);
    if (event.currentTarget.matches(':enabled')) event.currentTarget.setAttribute('data-pressed', '');
  },
  onPointerUp: (event: PointerEvent<HTMLElement>) => release(event.currentTarget),
  onPointerCancel: (event: PointerEvent<HTMLElement>) => release(event.currentTarget),
  onPointerLeave: (event: PointerEvent<HTMLElement>) => release(event.currentTarget),
  onContextMenu: (event: MouseEvent) => event.preventDefault(),
};
