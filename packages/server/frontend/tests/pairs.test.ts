// 配对的规则（src/split/pairs.ts）
import { expect, test } from 'vitest';
import { isPaired, pairOf, pairUp, renamePaired, unpair } from '../src/split/pairs';

const ref = (sessionId: string, machineId = 'workbox') => ({ machineId, sessionId });
const one = pairUp([], ref('a'), ref('b'));

test('配成一对之后，从哪一个都找得到，记着谁在左边', () => {
  expect(pairOf(one, ref('a'))).toEqual([ref('a'), ref('b')]);
  expect(pairOf(one, ref('b'))).toEqual([ref('a'), ref('b')]);
  expect(pairOf(one, ref('a', 'laptop-a'))).toBeUndefined();
  expect(isPaired(one, ref('b'), ref('a'))).toBe(true);
  expect(isPaired(one, ref('a'), ref('c'))).toBe(false);
});

test('一个会话只在一对里：和别人配了，原来那一对就拆开', () => {
  const next = pairUp(one, ref('c'), ref('a'));
  expect(pairOf(next, ref('a'))).toEqual([ref('c'), ref('a')]);
  expect(pairOf(next, ref('b'))).toBeUndefined();
});

test('拆开；没有配过时原样返回', () => {
  expect(unpair(one, ref('b'))).toEqual([]);
  expect(unpair(one, ref('c'))).toBe(one);
});

test('改名跟着换', () => {
  expect(renamePaired(one, 'workbox', 'b', 'n')).toEqual([[ref('a'), ref('n')]]);
  expect(renamePaired(one, 'laptop-a', 'b', 'n')).toBe(one);
});

test('改成一个已经结束的会话的名字：那个会话的一对不作数，不和自己配，也不同时在两对里', () => {
  expect(renamePaired(one, 'workbox', 'a', 'b')).toEqual([]);
  const two = pairUp(one, ref('c'), ref('d'));
  expect(renamePaired(two, 'workbox', 'a', 'c')).toEqual([[ref('c'), ref('b')]]);
  // 同一次改名报两遍：第二遍不能把刚改好的拆了
  expect(renamePaired(renamePaired(one, 'workbox', 'b', 'n'), 'workbox', 'b', 'n')).toEqual([[ref('a'), ref('n')]]);
});

test('只留最近的 30 对', () => {
  let pairs = one;
  for (let i = 0; i < 40; i++) pairs = pairUp(pairs, ref(`l${i}`), ref(`r${i}`));
  expect(pairs.length).toBe(30);
  expect(pairOf(pairs, ref('l39'))).toBeDefined();
  expect(pairOf(pairs, ref('a'))).toBeUndefined();
});
