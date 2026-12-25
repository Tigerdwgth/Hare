import { useEffect, useRef, type MouseEvent, type PointerEvent } from 'react';
import { useCommittedCallback } from '../useCommittedCallback';
import { KEY_PRESS, release } from './key-press';

/** 按住多久开始连发、之后每隔多久一次 */
export const REPEAT_DELAY_MS = 400;
export const REPEAT_EVERY_MS = 60;

/**
 * 按住连发的键：点一下发一次，按住到点后一直发到松手。返回值展开在按钮上。
 *
 * 「点一下」在松手时发，不等 click：手指在键里挪了十几像素，浏览器就不给 click 了。读屏和键盘只有 click，照样收。
 * 手指滑出按钮要自己量：触摸一按下，浏览器就把后面的事件都算给这个按钮，不会有 pointerleave（那是给鼠标的）。
 * @param enabled 变成 false（断线、切走会话）就立刻停
 */
export function useKeyRepeat(send: () => void, enabled: boolean) {
  const fire = useCommittedCallback(send);
  // sent：这一次按下已经发过，后面跟来的 click 不再发
  const press = useRef<{ pointerId?: number; timer: number; sent: boolean }>({ timer: 0, sent: false });
  const stop = () => {
    clearTimeout(press.current.timer);
    press.current.pointerId = undefined;
  };
  const repeat = () => {
    press.current.sent = true;
    press.current.timer = window.setTimeout(repeat, REPEAT_EVERY_MS);
    fire();
  };
  useEffect(() => {
    if (!enabled) return undefined;
    document.addEventListener('visibilitychange', stop);
    return () => {
      document.removeEventListener('visibilitychange', stop);
      stop();
    };
  }, [enabled]);

  const end = (event: PointerEvent<HTMLElement>) => { release(event.currentTarget); stop(); };
  return {
    ...KEY_PRESS,
    onPointerDown(event: PointerEvent<HTMLElement>) {
      KEY_PRESS.onPointerDown(event);
      stop();
      if (enabled && event.button === 0) press.current = { pointerId: event.pointerId, timer: window.setTimeout(repeat, REPEAT_DELAY_MS), sent: false };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      if (event.pointerId !== press.current.pointerId) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) end(event);
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      if (event.pointerId === press.current.pointerId && !press.current.sent) {
        press.current.sent = true;
        fire();
      }
      end(event);
    },
    onPointerCancel: end,
    onPointerLeave: end,
    onClick(event: MouseEvent) {
      // detail 为 0 的是键盘或读屏点的，和手指无关
      if (!press.current.sent || event.detail === 0) fire();
    },
  };
}
