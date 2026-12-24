import { afterEach, expect, test } from 'vitest';
import { applyEdges } from '../src/native/edges';

const root = document.documentElement;
const set = () => Object.fromEntries([...root.style].filter(name => name.startsWith('--')).map(name => [name, root.style.getPropertyValue(name)]));
const phone = { top: 48, right: 0, bottom: 20, left: 0 };
const safe = { '--safe-top': '48px', '--safe-right': '0px', '--safe-bottom': '20px', '--safe-left': '0px' };
afterEach(() => root.removeAttribute('style'));

test('摄像头在中间：顶栏上到那一行，标题到它左边为止', () => {
  applyEdges({ ...phone, hole: { left: 188, right: 212 } }, 400);
  expect(set()).toEqual({ ...safe, '--header-top': '0px', '--header-title': '180px', '--header-quota': '0px' });
});

test('摄像头在角上：顶栏让到另一侧', () => {
  applyEdges({ ...phone, hole: { left: 12, right: 44 } }, 400);
  expect(set()).toEqual({ ...safe, '--header-top': '0px', '--header-left': '44px' });
  applyEdges({ ...phone, hole: { left: 356, right: 388 } }, 400);
  expect(set()).toEqual({ ...safe, '--header-top': '0px', '--header-right': '44px' });
});

test('宽刘海、没有摄像头：顶栏还在安全区下面；转成横屏后上一次的不留下', () => {
  applyEdges({ ...phone, hole: { left: 188, right: 212 } }, 400);
  applyEdges({ ...phone, hole: { left: 90, right: 310 } }, 400);
  expect(set()).toEqual(safe);
  applyEdges({ top: 0, right: 0, bottom: 20, left: 48 }, 800);
  expect(set()).toEqual({ '--safe-top': '0px', '--safe-right': '0px', '--safe-bottom': '20px', '--safe-left': '48px' });
});
