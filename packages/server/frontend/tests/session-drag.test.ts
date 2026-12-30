// 拖着会话去终端区的左半、右半（src/split/session-drag.ts）：指针在哪算哪一半，什么时候松手有用。
import { afterEach, expect, test, vi } from 'vitest';
import { LEFT, RIGHT } from '../src/split/halves';
import { sessionDrag, setDropArea } from '../src/split/session-drag';

const ref = { machineId: 'workbox', sessionId: 'notes' };
const pointer = (type: 'pointerdown' | 'pointermove', x: number, y: number, isPrimary = true) => window.dispatchEvent(new PointerEvent(type, { clientX: x, clientY: y, isPrimary }));
/** 终端区在 (200, 50)，宽 1000，高 600；分界在四成的地方 */
function area() {
  const el = document.createElement('div'), onDrop = vi.fn();
  el.getBoundingClientRect = () => new DOMRect(200, 50, 1000, 600);
  return { el, middle: 0.4, onDrop };
}
afterEach(() => { sessionDrag.cancel(); setDropArea(null); });

test('指针在分界哪边就放在哪边；在外面、刚过上沿的那一点都不算', () => {
  for (const [x, y, side] of [[590, 300, LEFT], [610, 300, RIGHT], [100, 300, null], [610, 60, null], [610, 700, null]] as const) {
    const at = area();
    pointer('pointerdown', 80, 300);
    sessionDrag.start(ref, 'notes');
    setDropArea(at);
    expect(sessionDrag.over()).toBe(false);
    pointer('pointermove', x, y);
    expect([x, y, sessionDrag.over()]).toEqual([x, y, side !== null]);
    expect(sessionDrag.drop()).toBe(side !== null);
    expect(at.onDrop.mock.calls).toEqual(side === null ? [] : [[ref, side]]);
  }
});

test('移出去、取消了，松手就什么都不发生；没拿着会话时移过去也一样', () => {
  const at = area();
  pointer('pointerdown', 80, 300);
  sessionDrag.start(ref, 'notes');
  setDropArea(at);
  pointer('pointermove', 610, 300);
  pointer('pointermove', 80, 300);
  pointer('pointermove', 610, 300, false);   // 另一根手指
  expect(sessionDrag.drop()).toBe(false);
  sessionDrag.start(ref, 'notes');
  pointer('pointermove', 610, 300);
  sessionDrag.cancel();
  pointer('pointermove', 620, 300);
  expect([sessionDrag.over(), sessionDrag.drop()]).toEqual([false, false]);
  expect(at.onDrop).not.toHaveBeenCalled();
});

test('页面慢：指针已经停在终端区上，拖动才开始、落点才出现，也算上；手指按着没动时不拿上一次的位置', () => {
  const at = area();
  pointer('pointerdown', 80, 300);
  pointer('pointermove', 610, 300);
  sessionDrag.start(ref, 'notes');
  setDropArea(at);
  expect(sessionDrag.drop()).toBe(true);
  expect(at.onDrop).toHaveBeenCalledExactlyOnceWith(ref, RIGHT);

  setDropArea(null);
  pointer('pointerdown', 80, 300);
  sessionDrag.start(ref, 'notes');
  setDropArea(at);
  expect(sessionDrag.over()).toBe(false);
});
