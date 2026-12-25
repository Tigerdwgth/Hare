import type { MouseEvent, PointerEvent } from 'react';

/** 不再显示按下的样子 */
export function release(key: HTMLElement) {
  key.removeAttribute('data-pressed');
}

/**
 * 手机上每个键都展开这一份：不抢输入框的焦点（键盘不收），长按不出系统菜单，按下时带 data-pressed。
 * 按下的样子不用 :active：触摸时浏览器要等一会儿才给，认出长按以后又收回。断线时灰着的键不亮。
 */
export const KEY_PRESS = {
  onPointerDown(event: PointerEvent<HTMLElement>) {
    event.preventDefault();
    if (event.currentTarget.matches(':enabled')) event.currentTarget.setAttribute('data-pressed', '');
  },
  onPointerUp: (event: PointerEvent<HTMLElement>) => release(event.currentTarget),
  onPointerCancel: (event: PointerEvent<HTMLElement>) => release(event.currentTarget),
  onPointerLeave: (event: PointerEvent<HTMLElement>) => release(event.currentTarget),
  onContextMenu: (event: MouseEvent) => event.preventDefault(),
};
