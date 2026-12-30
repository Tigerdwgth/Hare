// 左右分屏的规则（src/split/halves.ts）：每个操作之后左边是谁、右边是谁、键盘在哪一半。
import { beforeEach, describe, expect, test } from 'vitest';
import {
  activate, activeHalf, beside, clampShare, close, cover, drop, foremost, LEFT, leave, MIN_SIDE_PX, open, openLater, rename, restore, RIGHT, split, swap, whole, withoutPages,
  type Halves,
} from '../src/split/halves';
import { loadHalves, saveHalves } from '../src/split/stored-halves';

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
  test('新建的会话过一会儿才来：放进当初那一半，键盘留在人正用着的这一半；那一半已经收起就放在当前这里', () => {
    const waiting = split(whole(ref('a')));
    expect(read(openLater(activate(waiting, 'a'), ref('n'), 'b'))).toBe('a*|n');
    expect(read(openLater(waiting, ref('n'), 'b'))).toBe('a|n*');
    expect(read(openLater(whole(ref('a')), ref('n'), 'b'))).toBe('n*');
  });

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

  test('换边时每一半还是它自己：焦点还在页面上原来那个终端里，按它认出来的那一半要对', () => {
    const idOf = (halves: Halves, sessionId: string) => halves.shown.find(half => half.session?.sessionId === sessionId)!.id;
    for (const next of [swap(both), drop(both, ref('b'), LEFT), drop(activate(both, 'a'), ref('b'), LEFT), drop(both, ref('a'), RIGHT)]) {
      expect([idOf(next, 'a'), idOf(next, 'b')]).toEqual([idOf(both, 'a'), idOf(both, 'b')]);
    }
  });

  test('拖到放着页面、盖着文档的那一半：那一页跟着换到对面', () => {
    expect(read(drop(cover(split(alone), 'b', true), ref('a'), RIGHT))).toBe('(_)|a*');
    expect(read(drop(cover(both, 'a', true), ref('b'), LEFT))).toBe('b*|(a)');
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

  test('当前那一半空着、放着文档时，分屏打开也不动当前这一半里的东西', () => {
    expect(read(beside(split(alone), ref('c')))).toBe('a|c*');
    expect(read(beside(cover(split(alone), 'b', true), ref('c')))).toBe('c*|(_)');
  });
});

describe('窗口窄到放不下两半', () => {
  const front = (halves: Halves) => read({ shown: [foremost(halves)], active: halves.active });

  test('画当前那一半：会话、盖着的文档、一页都一样', () => {
    expect(front(both)).toBe('b*');
    expect(front(cover(both, 'b', true))).toBe('(b)*');
    expect(front(cover(split(alone), 'b', true))).toBe('(_)*');
    expect(front(alone)).toBe('a*');
  });

  test('当前那一半还空着等人挑：画另一半；没有另一半就是空页', () => {
    expect(front(split(alone))).toBe('a');
    expect(front(cover(split(alone), 'a', true))).toBe('(a)');
    expect(front(whole(null))).toBe('_*');
  });
});

test('没有会话的一半里最后一页也关了：又空着等人挑；会话盖着的文档不归它管', () => {
  const page = cover(split(alone), 'b', true);
  expect(read(withoutPages(page))).toBe('a|_*');
  expect(read(open(withoutPages(page), ref('c')))).toBe('a|c*');
  expect(read(withoutPages(close(page, 'a')))).toBe('_*');
  for (const same of [both, cover(both, 'a', true), split(alone)]) expect(withoutPages(same)).toBe(same);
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
  // 另一半是个结束了的会话，正好叫这个新名字：只留活着的这一个
  expect(read(rename(both, 'workbox', 'a', 'b'))).toBe('b*');
  expect(activate(both, 'b')).toBe(both);
  expect(cover(both, 'b', null)).toBe(both);
});

test('分界：两边都留够最小宽度', () => {
  expect(clampShare(0.5, 1000)).toBe(0.5);
  expect(clampShare(0.1, 1000)).toBe(MIN_SIDE_PX / 1000);
  expect(clampShare(0.9, 1000)).toBe(1 - MIN_SIDE_PX / 1000);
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

  test('只剩一个盖着文档的会话：文档页在不分屏时另有位置，不算盖着；没有会话的一页还占满', () => {
    const covered = cover(both, 'b', true), page = cover(split(alone), 'b', true);
    expect(reload(covered, ref('b'))).toBe('b*');
    expect(activeHalf(restore(covered, [ref('b')])!).docs).toBeNull();
    expect(reload(page, ref('a'))).toBe('a|(_)*');
    expect(reload(page)).toBe('(_)*');
    expect(reload(close(page, 'a'))).toBe('(_)*');
  });

  describe('存在 sessionStorage', () => {
    beforeEach(() => sessionStorage.clear());
    const tabs = [ref('a'), ref('b'), ref('c')];

    test('两半、一页占满时整个摆法回来；没分屏时只记眼前的会话', () => {
      for (const [halves, back] of [[both, 'a|b*'], [cover(split(alone), 'b', true), 'a|(_)*'], [close(cover(split(alone), 'b', true), 'a'), '(_)*'], [alone, 'a*'], [whole(null), '_*']] as const) {
        saveHalves(halves);
        expect(read(loadHalves(tabs, false))).toBe(back);
      }
      expect(sessionStorage.getItem('splitHalves')).toBeNull();
    });

    test('地址里点名了会话：两半先回来，它再打开到其中一半；没分屏时只听地址的', () => {
      saveHalves(both);
      expect(read(loadHalves(tabs, true))).toBe('a|b*');
      saveHalves(alone);
      expect(read(loadHalves(tabs, true))).toBe('_*');
      saveHalves(close(cover(split(alone), 'b', true), 'a'));
      expect(read(loadHalves(tabs, true))).toBe('_*');
    });

    test('中间用过不会分屏的旧版页面，它换过会话：听眼前会话的，旧的两半不要', () => {
      saveHalves(both);
      const old = sessionStorage.getItem('splitHalves')!;
      saveHalves(whole(ref('c')));
      sessionStorage.setItem('splitHalves', old);
      expect(read(loadHalves(tabs, false))).toBe('c*');
    });
  });
});
