import { useSyncExternalStore } from 'react';
import { LEFT, RIGHT, type Ref, type Side } from './halves';

// 把会话拖到终端区的左半、右半。侧栏和上方的标签各有自己的一套 dnd-kit，终端区不在它们里面：
// 两边都在这里说拿起、放下了哪个会话，终端区（DropZones.tsx）只看这里。

export interface Held { ref: Ref; title: string; /** 指针在哪一半上面；null：还没拖到终端区 */ side: Side | null }
interface Area { el: HTMLElement; /** 左右两半的分界，占整宽的几分之几 */ middle: number; onDrop: (ref: Ref, side: Side) => void }
/** 刚过终端区上边还不算：在标签条上左右拖着换位，手会往下漏一点 */
const GRACE_PX = 24;

let held: Held | null = null;
let area: Area | null = null;
/** 指针在哪 */
let at = { x: 0, y: 0 };
const listeners = new Set<() => void>();
function change(next: Held | null) {
  held = next;
  for (const listener of [...listeners]) listener();
}

/** 拖着的时候：指针在哪一半上面 */
function aim() {
  if (!held || !area) return;
  const rect = area.el.getBoundingClientRect();
  const inside = at.x >= rect.left && at.x <= rect.right && at.y >= rect.top + GRACE_PX && at.y <= rect.bottom;
  const side = !inside ? null : at.x < rect.left + rect.width * area.middle ? LEFT : RIGHT;
  if (side !== held.side) change({ ...held, side });
}

// 指针自己跟，不问 dnd-kit：让拖动开始的那一下它不报告，页面忙的时候几下挤成一下，它连停在哪都没说
for (const type of ['pointerdown', 'pointermove'] as const) window.addEventListener(type, event => {
  if (!event.isPrimary) return;   // 触屏上的第二根手指
  at = { x: event.clientX, y: event.clientY };
  aim();
}, { capture: true, passive: true });

/** 落点那一块用到才加载：它出现时指针也许已经停在上面了 */
export function setDropArea(next: Area | null) { area = next; aim(); }

export const sessionDrag = {
  start(ref: Ref, title: string) { change({ ref, title, side: null }); },
  /** 正悬在终端区上面 */
  over: () => held !== null && held.side !== null,
  /** 松手。放在了哪一半上返回 true */
  drop(): boolean {
    const last = held;
    change(null);
    if (!last || last.side === null) return false;
    area!.onDrop(last.ref, last.side);
    return true;
  },
  cancel() { change(null); },
};

export const useSessionDrag = () => useSyncExternalStore(
  listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  () => held,
);
