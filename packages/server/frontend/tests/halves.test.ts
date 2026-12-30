// 左右分屏的规则（src/split/halves.ts）：每个操作之后左边是谁、右边是谁、键盘在哪一半。
import { describe, expect, test } from 'vitest';
import {
  activate, activeHalf, beside, close, cover, drop, LEFT, leave, open, rename, restore, RIGHT, split, swap, whole, type Halves,
} from '../src/split/halves';

const ref = (sessionId: string, machineId = 'workbox') => ({ machineId, sessionId });
/** 「左|右」，键盘所在的那一半加星号，被文档盖住的加括号，空着的是下划线 */
const read = (halves: Halves) => halves.shown.map(half => {
  const name = half.session?.sessionId ?? '_';
  return (half.docs ? `(${name})` : name) + (half.id === halves.active ? '*' : '');
}).join('|');
const alone = whole(ref('a'));
const both = beside(alone, ref('b'));

describe('开始分屏', () => {
  test('分屏打开：放在当前会话右边，键盘过去', () => {
    expect(read(both)).toBe('a|b*');
    expect(read(alone)).toBe('a*');
  });

  test('什么都没开着、或者点的就是眼前这个：没有什么可以并排，照常打开', () => {
    expect(read(beside(whole(null), ref('b')))).toBe('b*');
    expect(read(beside(alone, ref('a')))).toBe('a*');
  });

  test('分屏按钮：另一半空着，再点哪个会话就放进去，不管键盘在哪一半', () => {
    const waiting = split(alone);
    expect(read(waiting)).toBe('a|_*');
    expect(read(open(waiting, ref('b')))).toBe('a|b*');
    expect(read(open(activate(waiting, 'a'), ref('b')))).toBe('a|b*');
    expect(read(split(alone, LEFT))).toBe('_*|a');
    expect(split(both)).toBe(both);
  });

  test('拖到哪边就在哪边；拖的是眼前这个，它停在那边，另一半空着', () => {
    expect(read(drop(alone, ref('b'), RIGHT))).toBe('a|b*');
    expect(read(drop(alone, ref('b'), LEFT))).toBe('b*|a');
    expect(read(drop(alone, ref('a'), LEFT))).toBe('a|_*');
    expect(read(drop(alone, ref('a'), RIGHT))).toBe('_*|a');
    expect(read(drop(whole(null), ref('b'), RIGHT))).toBe('b*');
  });

  test('原来盖着文档的，分屏后看的是终端', () => {
    expect(read(beside(cover(alone, 'a', true), ref('b')))).toBe('a|b*');
  });
});

describe('分着屏', () => {
  test('打开别的会话换掉当前那一半；已经在另一半就只换过去', () => {
    expect(read(open(both, ref('c')))).toBe('a|c*');
    expect(read(open(activate(both, 'a'), ref('c')))).toBe('c*|b');
    expect(read(open(both, ref('a')))).toBe('a*|b');
  });

  test('同名会话在两台机器上是两个会话', () => {
    expect(read(open(both, ref('a', 'laptop-a')))).toBe('a|a*');
  });

  test('指明放在哪一半：在另一半的那个过来，两边对换；空着的跟着换过去', () => {
    expect(read(open(both, ref('a'), 'b'))).toBe('b|a*');
    expect(read(open(both, ref('c'), 'a'))).toBe('c*|b');
    expect(read(open(split(alone), ref('a'), 'b'))).toBe('_|a*');
  });

  test('分屏打开换掉的是另一半；拖过去换掉的是放下的那一半，在对面的就对调', () => {
    expect(read(beside(both, ref('c')))).toBe('c*|b');
    expect(read(drop(both, ref('c'), LEFT))).toBe('c*|b');
    expect(read(drop(both, ref('b'), LEFT))).toBe('b*|a');
    expect(read(drop(both, ref('b'), RIGHT))).toBe('a|b*');
  });

  test('左右对调，键盘跟着会话', () => {
    expect(read(swap(both))).toBe('b*|a');
    expect(swap(swap(both))).toEqual(both);
  });

  test('打开会话是要看它的终端：盖着的文档收起来，另一半的不动', () => {
    const covered = cover(cover(both, 'a', true), 'b', true);
    expect(read(covered)).toBe('(a)|(b)*');
    expect(read(open(covered, ref('a')))).toBe('a*|(b)');
    expect(read(open(covered, ref('c')))).toBe('(a)|c*');
  });

  test('没有会话、放着文档的一半不算空着：换掉的是当前那一半', () => {
    const page = cover(split(alone), 'b', true);
    expect(read(page)).toBe('a|(_)*');
    expect(read(open(activate(page, 'a'), ref('c')))).toBe('c*|(_)');
    expect(read(open(page, ref('c')))).toBe('a|c*');
  });
});

describe('结束分屏', () => {
  test('收起一半，另一半占满；只剩一半时没什么可收', () => {
    expect(read(close(both, 'b'))).toBe('a*');
    expect(read(close(both, 'a'))).toBe('b*');
    expect(close(alone, 'a')).toBe(alone);
    const kept = close(cover(both, 'a', true), 'b');
    expect(read(kept)).toBe('(a)*');
    expect(read(beside(kept, ref('c')))).toBe('a|c*');
  });

  test('留下的是右边那一半，再分屏还是两半，编号不撞', () => {
    const again = beside(close(both, 'a'), ref('c'));
    expect(read(again)).toBe('b|c*');
    expect(new Set(again.shown.map(half => half.id)).size).toBe(2);
  });

  test('关掉标签：它那一半收起；没分屏、两半都关掉时换成下一个', () => {
    expect(read(leave(both, [ref('b')], ref('c')))).toBe('a*');
    expect(read(leave(activate(both, 'a'), [ref('b')], ref('c')))).toBe('a*');
    expect(read(leave(alone, [ref('a')], ref('c')))).toBe('c*');
    expect(read(leave(alone, [ref('a')], null))).toBe('_*');
    expect(read(leave(both, [ref('a'), ref('b')], ref('c')))).toBe('c*');
    expect(leave(both, [ref('x')], ref('c'))).toBe(both);
  });

  test('另一半空着时关掉这个会话：不留两个空的', () => {
    expect(read(leave(split(alone), [ref('a')], ref('c')))).toBe('_*');
  });
});

test('改名跟着换，哪一半都一样；没有它、没变时原样返回，页面不用重画', () => {
  expect(read(rename(both, 'workbox', 'a', 'n'))).toBe('n|b*');
  expect(read(rename(both, 'workbox', 'b', 'n'))).toBe('a|n*');
  expect(rename(both, 'laptop-a', 'a', 'n')).toBe(both);
  expect(activate(both, 'b')).toBe(both);
  expect(cover(both, 'b', null)).toBe(both);
});

describe('刷新之后', () => {
  const reload = (halves: Halves, ...tabs: ReturnType<typeof ref>[]) => {
    const kept = restore(JSON.parse(JSON.stringify(halves)) as Halves, tabs);
    return kept && read(kept);
  };

  test('两半、键盘在哪一半、盖着的文档都还在', () => {
    expect(reload(both, ref('a'), ref('b'), ref('c'))).toBe('a|b*');
    expect(reload(cover(activate(both, 'a'), 'b', true), ref('a'), ref('b'))).toBe('a*|(b)');
  });

  test('标签已经关了的、空着的、重复的那一半不要', () => {
    expect(reload(both, ref('a'))).toBe('a*');
    expect(reload(split(alone), ref('a'))).toBe('a*');
    expect(reload(both)).toBeUndefined();
    const twice: Halves = { active: 'b', shown: [{ id: 'a', session: ref('a'), docs: null }, { id: 'b', session: ref('a'), docs: null }] };
    expect(reload(twice, ref('a'))).toBe('a*');
    expect(restore(undefined, [ref('a')])).toBeUndefined();
  });

  test('只剩放着文档的一半：文档页在不分屏时另有位置，不算盖着', () => {
    const page = cover(both, 'b', true);
    expect(reload(page, ref('b'))).toBe('b*');
    expect(activeHalf(restore(page, [ref('b')])!).docs).toBeNull();
  });
});
