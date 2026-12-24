import { afterEach, beforeEach, expect, test } from 'vitest';
import { blurWhenKeyboardCloses } from '../src/mobile/keyboard-focus';

/** 尺寸能改的可视视口：jsdom 没有，真键盘只有真机有 */
class Viewport extends EventTarget {
  width = 400; height = 869; scale = 1;
  to(size: Partial<Pick<Viewport, 'width' | 'height' | 'scale'>>) { Object.assign(this, size); this.dispatchEvent(new Event('resize')); }
}
let viewport: Viewport, box: HTMLTextAreaElement, stop: () => void;
beforeEach(() => {
  viewport = new Viewport();
  stop = blurWhenKeyboardCloses(viewport as unknown as VisualViewport);
  box = document.body.appendChild(document.createElement('textarea'));
  box.focus();
});
afterEach(() => { stop(); box.remove(); });
const focused = () => document.activeElement === box;

test('键盘收起时输入框失去焦点，滚动就不会再把键盘带出来', () => {
  viewport.to({ height: 543 });
  expect(focused()).toBe(true);
  viewport.to({ height: 600 });   // 换了个矮一点的键盘
  expect(focused()).toBe(true);
  viewport.to({ height: 869 });
  expect(focused()).toBe(false);
});

test('地址栏收放、双指放大、转屏都不算键盘', () => {
  viewport.to({ height: 813 });
  viewport.to({ height: 869 });
  viewport.to({ height: 435, scale: 2 });
  viewport.to({ height: 869, scale: 1 });
  viewport.to({ width: 869, height: 400 });
  viewport.to({ width: 400, height: 869 });
  expect(focused()).toBe(true);
});
