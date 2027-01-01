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

test('大平板左边站着会话列表：它右边的顶栏从它右边算起，盖满窗口的设置、迁移还是从窗口的边；列表收起、放回时重算；摄像头在列表上面时，列表从那一行的下面开始', async () => {
  const landscape = { top: 24, right: 0, bottom: 20, left: 0 };
  const column = async (shown: boolean) => { root.toggleAttribute('data-list-column', shown); await new Promise(done => setTimeout(done)); };
  const header = () => Object.fromEntries(Object.entries(set()).filter(([name]) => /^--(header|column)/.test(name)));
  size(1376);
  await column(true);
  applyEdges({ ...landscape, hole: { left: 668, right: 708 } });
  const whole = { '--header-top': '0px', '--header-title': '660px', '--header-after': '716px', '--header-quota': '0px' };
  // 右边那一块宽 1056：摄像头在它的 348–388
  expect(header()).toEqual({ ...whole, '--column-top': '0px',
    '--header-top-of-stage': '0px', '--header-title-of-stage': '340px', '--header-after-of-stage': '396px', '--header-quota-of-stage': '0px' });
  await column(false);
  expect(header()).toEqual(whole);
  applyEdges({ ...landscape, hole: { left: 20, right: 60 } });
  expect(header()).toEqual({ '--header-top': '0px', '--header-left': '60px' });
  await column(true);
  expect(header()).toEqual({ '--header-top': '0px', '--header-left': '60px', '--header-top-of-stage': '0px' });
  // 在窗口的中间，在右边那一块里是靠左：文档的名字不用让到下一行
  applyEdges({ ...landscape, hole: { left: 470, right: 510 } });
  expect([header()['--header-left-of-stage'], between()]).toEqual(['190px', false]);
  await column(false);
  expect(between()).toBe(true);
});

test('平板左右分屏：摄像头在正中，左半从右边让开，右半从左边让开；在一半的中间时标题到它左边为止', () => {
  const height = Object.getOwnPropertyDescriptor(window.screen, 'height');
  Object.defineProperty(window.screen, 'height', { value: 800, configurable: true });
  size(1280);
  applyEdges({ ...phone, hole: { left: 620, right: 660 } });
  const halves = () => Object.fromEntries(Object.entries(set()).filter(([name]) => name.includes('-of-')));
  expect(halves()).toEqual({ '--header-right-of-left': '14px', '--header-left-of-right': '14px' });   // 中间本来就空着 12px
  applyEdges({ ...phone, hole: { left: 940, right: 980 } });
  expect(halves()).toEqual({ '--header-title-of-right': '286px', '--header-after-of-right': '342px', '--header-quota-of-right': '0px' });
  expect([root.hasAttribute('data-camera-between-left'), root.hasAttribute('data-camera-between-right')]).toEqual([false, true]);
  applyEdges(phone);
  expect(halves()).toEqual({});
  // 左边站着会话列表：两半在它右边，各宽 (1376 - 320 - 12) / 2
  size(1376);
  root.toggleAttribute('data-list-column', true);
  applyEdges({ ...phone, hole: { left: 668, right: 708 } });
  expect(halves()['--header-right-of-left']).toBe('174px');
  root.toggleAttribute('data-list-column', false);
  if (height) Object.defineProperty(window.screen, 'height', height);
  else delete (window.screen as { height?: number }).height;
});
