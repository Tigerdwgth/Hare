// 标签换位置时侧栏的宽度一步到位，不走过渡动画。画面跟不上时，新宽度可能很久才画出来：没画之前把动画放回去，
// 侧栏照样慢慢变窄，终端跟着重排好几次。真 React；帧由测试一帧一帧地给。
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useSidebarFollowsTabs, type TabsPosition } from '../src/session-tabs-position';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); });
afterEach(() => { vi.useRealTimers(); });

test('新宽度画出来之前，过渡动画一直关着', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (paint: FrameRequestCallback) => frames.push(paint));
  const nextFrame = () => act(() => { for (const paint of frames.splice(0)) paint(0); });
  const toggle = vi.fn();
  const seen: boolean[] = [];
  function Page({ position }: { position: TabsPosition }) {
    const moving = useSidebarFollowsTabs(position, { collapsed: false, toggle });
    useEffect(() => { seen.push(moving); });
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Page position="left" />));
  nextFrame();
  nextFrame();
  act(() => root.render(<Page position="top" />));
  expect([toggle.mock.calls.length, seen.at(-1)]).toEqual([1, true]);
  act(() => { vi.advanceTimersByTime(5000); });
  expect(seen.at(-1)).toBe(true);
  nextFrame();   // 这一帧才画新宽度
  expect(seen.at(-1)).toBe(true);
  nextFrame();
  expect(seen.at(-1)).toBe(false);
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
