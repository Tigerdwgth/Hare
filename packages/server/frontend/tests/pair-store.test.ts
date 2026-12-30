// 配成一对的会话怎么记（src/mobile/pair-store.ts）。规则在 pairs.test.ts。
import { beforeEach, expect, test } from 'vitest';
import * as store from '../src/mobile/pair-store';

const ref = (sessionId: string) => ({ machineId: 'workbox', sessionId });
beforeEach(() => localStorage.clear());

test('记在这台设备上，知道另一个在哪一边；拆开后不留', () => {
  store.pair({ ...ref('a'), cwd: '/srv' } as ReturnType<typeof ref>, ref('b'));
  expect(JSON.parse(localStorage.getItem('splitPairs')!)).toEqual([[ref('a'), ref('b')]]);
  expect(store.mateOf(ref('a'))).toEqual({ mate: ref('b'), onLeft: false });
  expect(store.mateOf(ref('b'))).toEqual({ mate: ref('a'), onLeft: true });
  expect(store.mateOf(ref('c'))).toBeUndefined();
  store.rename('workbox', 'b', 'n');
  expect(store.isPaired(ref('n'), ref('a'))).toBe(true);
  store.unpair(ref('a'));
  expect(localStorage.getItem('splitPairs')).toBeNull();
});

test('收起一半时只拆开这两个：其中一个和别人配的不动', () => {
  store.pair(ref('a'), ref('b'));
  store.part(ref('b'), ref('c'));
  expect(store.isPaired(ref('a'), ref('b'))).toBe(true);
  store.part(ref('b'), ref('a'));
  expect(store.isPaired(ref('a'), ref('b'))).toBe(false);
});

test('同一个浏览器开着两个窗口：另一个窗口刚配的还在', () => {
  store.pair(ref('a'), ref('b'));
  localStorage.setItem('splitPairs', JSON.stringify([[ref('c'), ref('d')], ...JSON.parse(localStorage.getItem('splitPairs')!)]));
  store.pair(ref('e'), ref('f'));
  expect(['a', 'c', 'e'].map(name => store.mateOf(ref(name))?.mate.sessionId)).toEqual(['b', 'd', 'f']);
});
