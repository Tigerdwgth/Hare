import { afterEach, beforeEach, expect, test } from 'vitest';
import { applyEdges } from '../src/native/edges';

const root = document.documentElement;
const set = () => Object.fromEntries([...root.style].filter(name => name.startsWith('--')).map(name => [name, root.style.getPropertyValue(name)]));
const phone = { top: 48, right: 0, bottom: 20, left: 0 };
const safe = { '--safe-top': '48px', '--safe-right': '0px', '--safe-bottom': '20px', '--safe-left': '0px' };
/** 页面和屏幕各多宽 */
const size = (page: number, screen = page) => {
  Object.defineProperty(window, 'innerWidth', { value: page, configurable: true });
  Object.defineProperty(window.screen, 'width', { value: screen, configurable: true });
};
beforeEach(() => size(400));
afterEach(() => root.removeAttribute('style'));
/** 摄像头两边都有地方：文档的名字要让到下一行 */
const between = () => root.hasAttribute('data-camera-between');

test('摄像头在中间：顶栏上到那一行，标题到它左边为止', () => {
  applyEdges({ ...phone, hole: { left: 188, right: 212 } });
  expect(between()).toBe(true);
  expect(set()).toEqual({ ...safe, '--header-top': '0px', '--header-title': '180px', '--header-after': '220px', '--header-quota': '0px' });
});

test('摄像头在角上：顶栏让到另一侧', () => {
  applyEdges({ ...phone, hole: { left: 12, right: 44 } });
  expect(set()).toEqual({ ...safe, '--header-top': '0px', '--header-left': '44px' });
  expect(between()).toBe(false);
  applyEdges({ ...phone, hole: { left: 356, right: 388 } });
  expect(set()).toEqual({ ...safe, '--header-top': '0px', '--header-right': '44px' });
});

test('宽刘海、没有摄像头：顶栏还在安全区下面；转成横屏后上一次的不留下', () => {
  applyEdges({ ...phone, hole: { left: 188, right: 212 } });
  applyEdges({ ...phone, hole: { left: 90, right: 310 } });
  expect(set()).toEqual(safe);
  expect(between()).toBe(false);
  size(800);
  applyEdges({ top: 0, right: 0, bottom: 20, left: 48 });
  expect(set()).toEqual({ '--safe-top': '0px', '--safe-right': '0px', '--safe-bottom': '20px', '--safe-left': '48px' });
});

test('app 刚打开、页面还没按手机宽度排版：摄像头照样算在中间', () => {
  size(980, 400);
  applyEdges({ ...phone, hole: { left: 188, right: 212 } });
  expect(set()).toEqual({ ...safe, '--header-top': '0px', '--header-title': '180px', '--header-after': '220px', '--header-quota': '0px' });
});

test('宽度后来才变对（分屏的那一半）：按最后收到的重算', () => {
  size(980, 1200);
  applyEdges({ ...phone, hole: { left: 188, right: 212 } });
  expect(set()).toHaveProperty('--header-left');
  size(400, 1200);
  window.dispatchEvent(new Event('resize'));
  expect(set()).toEqual({ ...safe, '--header-top': '0px', '--header-title': '180px', '--header-after': '220px', '--header-quota': '0px' });
});
