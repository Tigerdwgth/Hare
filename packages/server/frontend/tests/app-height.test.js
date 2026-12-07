// --app-height 校准：桌面版与手机版两个入口都靠它撑满屏幕。
//
// 手机上真实可视高度随地址栏收放、软键盘弹出实时变化，100vh/100dvh 都量不准；
// 量错的表现是底部露白条，或者软键盘把终端工具条压在屏幕外。
// jsdom 没有 visualViewport（宿主缺口），这里补一个**真 EventTarget** 当它，
// 被测的仍然是 installAppHeightSync 自己的接线。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { installAppHeightSync } from '../src/app-height.js';

const appHeight = () => document.documentElement.style.getPropertyValue('--app-height');

function setScroll(y) {
  Object.defineProperty(window, 'scrollY', { value: y, configurable: true, writable: true });
}

function setInnerHeight(h) {
  Object.defineProperty(window, 'innerHeight', { value: h, configurable: true, writable: true });
}

/** 按规范补一个 visualViewport：它本身就是 EventTarget，这里用到 height 与 scale（没缩放时是 1）。 */
function installVisualViewport(height, scale = 1) {
  const vv = new window.EventTarget();
  vv.height = height;
  vv.scale = scale;
  Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
  return vv;
}

function removeVisualViewport() {
  Object.defineProperty(window, 'visualViewport', { value: undefined, configurable: true });
}

let dispose = null;

beforeEach(() => {
  document.documentElement.style.removeProperty('--app-height');
  setInnerHeight(800);
  setScroll(0);
});

afterEach(() => {
  dispose?.();
  dispose = null;
  removeVisualViewport();
});

describe('installAppHeightSync', () => {
  test('装上就先量一次，不用等任何事件', () => {
    installVisualViewport(640);
    dispose = installAppHeightSync();
    expect(appHeight()).toBe('640px');
  });

  test('优先用 visualViewport.height —— 它才是「真正看得见的那块」', () => {
    setInnerHeight(800);
    installVisualViewport(500);   // 软键盘弹起来了：布局视口仍是 800，可视只剩 500
    dispose = installAppHeightSync();
    expect(appHeight()).toBe('500px');
  });

  test('页面被捏合放大时版面高度不变 —— 否则页面缩成 1/scale，下面露出一截白底', () => {
    setInnerHeight(860);
    installVisualViewport(688, 1.25);   // 放大 1.25 倍：看得见的只剩 688，布局视口仍是 860
    dispose = installAppHeightSync();
    expect(appHeight()).toBe('860px');
  });

  test('放大着的时候软键盘弹出，照样按看得见的高度收', () => {
    const vv = installVisualViewport(400, 2);   // 放大 2 倍
    dispose = installAppHeightSync();
    expect(appHeight()).toBe('800px');
    vv.height = 250;                            // 键盘弹出：可视只剩 500（放大后是 250）
    vv.dispatchEvent(new window.Event('resize'));
    expect(appHeight()).toBe('500px');
  });

  test('没有 visualViewport 的浏览器回落到 innerHeight', () => {
    removeVisualViewport();
    setInnerHeight(720);
    dispose = installAppHeightSync();
    expect(appHeight()).toBe('720px');
  });

  test('visualViewport resize（软键盘弹出/收起）会重新校准', () => {
    const vv = installVisualViewport(700);
    dispose = installAppHeightSync();
    vv.height = 320;
    vv.dispatchEvent(new window.Event('resize'));
    expect(appHeight()).toBe('320px');
  });

  test('visualViewport scroll（页面被键盘上推）也会重新校准', () => {
    const vv = installVisualViewport(700);
    dispose = installAppHeightSync();
    vv.height = 410;
    vv.dispatchEvent(new window.Event('scroll'));
    expect(appHeight()).toBe('410px');
  });

  test('iPad 键盘弹出时页面被推上去：没缩放就推回顶，底部不留白条', () => {
    const vv = installVisualViewport(700);
    const calls = [];
    window.scrollTo = (x, y) => { calls.push([x, y]); setScroll(0); };
    dispose = installAppHeightSync();
    expect(calls).toEqual([]);   // 本来就在顶上，不动
    vv.height = 420;
    setScroll(180);              // Safari 为了让输入框露出来把整页上推 180
    vv.dispatchEvent(new window.Event('resize'));
    expect(appHeight()).toBe('420px');
    expect(calls).toEqual([[0, 0]]);
    setScroll(60);               // 只发了 window scroll 也要推回
    window.dispatchEvent(new window.Event('scroll'));
    expect(calls).toEqual([[0, 0], [0, 0]]);
  });

  test('放大着的时候不动滚动位置 —— 那是用户在拖放大镜', () => {
    const vv = installVisualViewport(400, 2);
    const calls = [];
    window.scrollTo = (x, y) => calls.push([x, y]);
    setScroll(150);
    dispose = installAppHeightSync();
    vv.dispatchEvent(new window.Event('scroll'));
    expect(calls).toEqual([]);
  });

  test('window resize（地址栏收放）会重新校准', () => {
    removeVisualViewport();
    dispose = installAppHeightSync();
    setInnerHeight(560);
    window.dispatchEvent(new window.Event('resize'));
    expect(appHeight()).toBe('560px');
  });

  test('卸载后不再改 --app-height（页面切走了还在写就是内存泄漏）', () => {
    const vv = installVisualViewport(700);
    const stop = installAppHeightSync();
    stop();
    const calls = [];
    window.scrollTo = () => calls.push(1);
    setScroll(90);
    window.dispatchEvent(new window.Event('scroll'));
    expect(calls).toEqual([]);
    vv.height = 100;
    vv.dispatchEvent(new window.Event('resize'));
    setInnerHeight(123);
    window.dispatchEvent(new window.Event('resize'));
    expect(appHeight()).toBe('700px');
  });
});
