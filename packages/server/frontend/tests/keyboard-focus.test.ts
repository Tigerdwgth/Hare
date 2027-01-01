import { afterEach, beforeEach, expect, test } from 'vitest';
import { followKeyboard } from '../src/mobile/keyboard-focus';

/** 尺寸能改的可视视口：jsdom 没有，真键盘只有真机有 */
class Viewport extends EventTarget {
  width = 400; height = 869; scale = 1;
  to(size: Partial<Pick<Viewport, 'width' | 'height' | 'scale'>>) { Object.assign(this, size); this.dispatchEvent(new Event('resize')); }
}
let viewport: Viewport, box: HTMLTextAreaElement, stop: () => void;
beforeEach(() => {
  viewport = new Viewport();
  stop = followKeyboard(viewport as unknown as VisualViewport);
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

/** 各种屏幕，从头照看一遍 */
function screen(width: number, height: number) {
  stop();
  (document.activeElement as HTMLElement).blur();
  viewport = Object.assign(new Viewport(), { width, height });
  stop = followKeyboard(viewport as unknown as VisualViewport);
}
const marks = () => [document.documentElement.dataset.keyboard, document.documentElement.hasAttribute('data-low')];
function terminal() {
  const el = document.body.appendChild(document.createElement('div'));
  el.className = 'mobile-terminal';
  return el.appendChild(document.createElement('textarea'));
}

test('横着又矮（data-low）：横过来的手机、矮窗口一直是；平板横着在终端里打字时也是，键盘收起就不是', () => {
  const field = terminal();
  screen(844, 390);
  expect(marks()).toEqual([undefined, true]);
  screen(390, 844);
  field.focus();
  viewport.to({ height: 480 });
  expect(marks()).toEqual(['terminal', false]);
  for (const [width, height, visible] of [[960, 592, 300], [1133, 744, 334], [1210, 834, 420]]) {
    screen(width, height);
    expect(marks()).toEqual([undefined, false]);
    field.focus();
    viewport.to({ height: visible });
    expect(marks()).toEqual(['terminal', true]);
    viewport.to({ height });
    expect(marks()).toEqual([undefined, false]);
  }
  field.parentElement!.remove();
});

test('平板横着在列表里搜索：键盘弹出来，搜索框不能从手指底下挪走；接着去终端里打字才收，这时再回去搜索也不展开', () => {
  const field = terminal();
  screen(1210, 834);
  box.focus();
  viewport.to({ height: 420 });
  expect(marks()).toEqual(['', false]);
  field.focus();
  expect(marks()).toEqual(['terminal', true]);
  box.focus();
  viewport.to({ height: 400 });
  expect(marks()).toEqual(['terminal', true]);
  // iOS 收键盘时输入框先放开，屏幕再一步步露出来
  box.blur();
  viewport.to({ height: 540 });
  expect(marks()).toEqual(['terminal', true]);
  viewport.to({ height: 834 });
  expect(marks()).toEqual([undefined, false]);
  field.parentElement!.remove();
});

test('外接键盘时的快捷栏不算软键盘，窗口也没有因此变矮', () => {
  const field = terminal();
  screen(1000, 600);
  field.focus();
  viewport.to({ height: 545 });
  expect(marks()).toEqual([undefined, false]);
  field.parentElement!.remove();
});

test('没在打字时变矮的是窗口自己：拖矮了，或者系统把屏幕分给了两个应用，不当成键盘开着', () => {
  screen(1200, 860);
  viewport.to({ height: 700 });
  expect(marks()).toEqual([undefined, false]);
  viewport.to({ height: 540 });
  expect(marks()).toEqual([undefined, true]);
  box.focus();
  viewport.to({ height: 860 });
  expect(marks()).toEqual([undefined, false]);
  // 网页里的输入框：看得见的焦点是那个网页
  const page = document.body.appendChild(document.createElement('iframe'));
  screen(1200, 860);
  page.focus();
  viewport.to({ height: 440 });
  expect(marks()).toEqual(['', false]);
  page.remove();
  stop();
  viewport.to({ height: 860 });
  expect(marks()).toEqual(['', false]);   // 不再照看了
});
