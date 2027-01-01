// 平板的左右两半（src/mobile/tablet-halves.ts）：文档页、项目页放在哪、关掉之后剩什么、什么时候放得下两半、刷新后记得什么。
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { bringBehind, docsIn, DRAWER, leaveTerminal, openProject, projectFromColumn, projectIn, renameDocs, roomForColumn, roomForHalves, shutDrawers, uncover, useRoomForHalves, useTabletHalves, viewPage, windowWidth, type Cover, type DocsPage } from '../src/mobile/tablet-halves';
import { saveDocument, savedDocument } from '../src/feishu';
import { activate, activeHalf, beside, close, cover, drop, open, RIGHT, split, swap, whole, type Halves } from '../src/split/halves';
import { resetScreen, setScreen, zoomTo } from './support/device-screen';

const ref = (sessionId: string) => ({ machineId: 'workbox', sessionId });
const docs = (sessionId: string): DocsPage => ({ ...ref(sessionId), cwd: '/srv' });
/** 「左|右」：键盘所在的加星号；盖着的写成 (会话)文档的会话，抽屉是 (会话)≡，项目页是 (会话)#项目，下面还有列表的是 (会话)≡#项目 */
const read = (halves: Halves<Cover>) => halves.shown.map(half => {
  const project = projectIn(half), cover = half.docs === DRAWER ? '≡' : project ? `${project.list ? '≡' : ''}#${project.folderId}` : docsIn(half)?.sessionId;
  return (cover ? `(${half.session?.sessionId ?? '_'})${cover}` : half.session?.sessionId ?? '_') + (half.id === halves.active ? '*' : '');
}).join('|');
const alone = whole<Cover>(ref('a')), both = beside(alone, ref('b'));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
/** 把钩子挂在一个真的组件里 */
function renderHook<T>(hook: () => T) {
  const root = createRoot(document.createElement('div')), result = {} as { current: T };
  function Host() { result.current = hook(); return null; }
  act(() => root.render(createElement(Host)));
  return { result, unmount: () => act(() => root.unmount()) };
}

beforeEach(() => localStorage.clear());

describe('文档页', () => {
  test('横着、没分屏：放在会话右边；关掉就占满', () => {
    const page = viewPage(alone, 'a', docs('a'), true);
    expect(read(page)).toBe('a|(_)a*');
    expect(read(uncover(page, 'b'))).toBe('a*');
  });

  test('分着屏：盖住自己那一半；关掉露出终端', () => {
    const covered = viewPage(both, 'a', docs('a'), true);
    expect(read(covered)).toBe('(a)a*|b');
    expect(read(uncover(covered, 'a'))).toBe('a*|b');
  });

  test('从空着的那一半的列表里打开：关掉回到列表，那一半不收起', () => {
    const page = viewPage(split(alone), 'b', docs('c'), true);
    expect(read(page)).toBe('a|(_)c*');
    expect(read(uncover(page, 'b'))).toBe('a|_*');
  });

  test('竖着、手机上：盖住终端；没有会话时也是盖住', () => {
    expect(read(viewPage(alone, 'a', docs('a'), false))).toBe('(a)a*');
    expect(read(uncover(viewPage(alone, 'a', docs('a'), false), 'a'))).toBe('a*');
    const home = viewPage(whole<Cover>(null), 'a', docs('c'), true);
    expect(read(home)).toBe('(_)c*');
    expect(read(uncover(home, 'a'))).toBe('_*');
  });

  test('一个会话的文档只有一份：已经开着就换到那一半，从哪儿打开的都一样', () => {
    const page = viewPage(alone, 'a', docs('a'), true), again = viewPage(activate(page, 'a'), 'a', { ...docs('a'), recent: true }, true);
    expect(read(again)).toBe('a|(_)a*');
    expect(again.shown[1].docs).toMatchObject({ recent: true, own: true });
    expect(read(viewPage(page, 'a', docs('c'), true))).toBe('(a)c*|(_)a');
  });

  test('拖到对面：文档页跟着换边', () => {
    expect(read(drop(viewPage(alone, 'a', docs('a'), true), ref('a'), RIGHT))).toBe('(_)a|a*');
  });

  test('往会话里敲了路径：它的终端在屏幕上，文档页留着', () => {
    expect(read(bringBehind(viewPage(alone, 'a', docs('a'), true), 'b', ref('a'), true))).toBe('a|(_)a*');
    expect(read(bringBehind(viewPage(alone, 'a', docs('c'), true), 'b', ref('c'), true))).toBe('c|(_)c*');
    expect(read(bringBehind(viewPage(split(alone), 'b', docs('c'), true), 'b', ref('c'), true))).toBe('a|(c)c*');
    expect(read(bringBehind(viewPage(alone, 'a', docs('c'), false), 'a', ref('c'), false))).toBe('(c)c*');
  });

  test('竖着时往没画出来的那一半的会话里敲路径：它换到文档页下面来，终端才会打开', () => {
    const covered = viewPage(activate(both, 'a'), 'a', docs('b'), false);
    expect(read(covered)).toBe('(a)b*|b');
    expect(read(bringBehind(covered, 'a', ref('b'), true))).toBe('(a)b*|b');
    expect(read(bringBehind(covered, 'a', ref('b'), false))).toBe('(b)b*|a');
    const own = viewPage(alone, 'a', docs('a'), true);
    expect(read(bringBehind(own, 'b', ref('a'), false))).toBe('(a)a*');
    expect(read(bringBehind(own, 'b', ref('c'), false))).toBe('a|(c)a*');
  });

  test('会话改名，它的文档页跟着换', () => {
    const page = viewPage(alone, 'a', docs('a'), true);
    expect(read(renameDocs(page, 'workbox', 'a', 'n'))).toBe('a|(_)n*');
    expect(renameDocs(page, 'laptop-a', 'a', 'n')).toBe(page);
  });
});

describe('会话列表的抽屉', () => {
  const drawer = (halves: Halves<Cover>, id: 'a' | 'b') => cover<Cover>(halves, id, DRAWER);

  test('打开会话时它让开，另一半的不动；对调时跟着走，那一半收起就没了', () => {
    const two = drawer(drawer(both, 'a'), 'b');
    expect(read(open(two, ref('c'), 'b'))).toBe('(a)≡|c*');
    expect(read(open(two, ref('a'), 'a'))).toBe('a*|(b)≡');
    expect(read(swap(two))).toBe('(b)≡*|(a)≡');
    expect(read(split(close(two, 'b')))).toBe('a|_*');
  });

  test('从它里面打开文档：文档页在它的位置上；文档已经开在另一半就换过去，抽屉收起', () => {
    expect(read(viewPage(drawer(both, 'a'), 'a', docs('a'), true))).toBe('(a)a*|b');
    expect(read(viewPage(drawer(viewPage(both, 'b', docs('c'), true), 'a'), 'a', docs('c'), true))).toBe('a|(b)c*');
    expect(read(uncover(drawer(both, 'a'), 'a'))).toBe('a|b*');
  });
});

describe('会话的标签关了', () => {
  test('什么都没盖着：那一半收起，没分屏时换成下一个', () => {
    expect(read(leaveTerminal(both, ref('b'), ref('c'), true))).toBe('a*');
    expect(read(leaveTerminal(alone, ref('a'), ref('c'), true))).toBe('c*');
    expect(leaveTerminal(both, ref('x'), ref('c'), true)).toBe(both);
  });

  test('没分屏时盖着的列表、文档页留着，只换下面的会话', () => {
    expect(read(leaveTerminal(viewPage(alone, 'a', docs('d'), false), ref('a'), ref('c'), false))).toBe('(c)d*');
    expect(read(leaveTerminal(cover<Cover>(alone, 'a', DRAWER), ref('a'), ref('c'), false))).toBe('(c)≡*');
    expect(read(leaveTerminal(viewPage(alone, 'a', docs('a'), false), ref('a'), null, false))).toBe('(_)a*');
  });

  test('分着屏时正看着的列表、文档页也留着；关掉文档页，空出来的那一半才收起', () => {
    expect(read(leaveTerminal(cover<Cover>(both, 'b', DRAWER), ref('b'), ref('c'), true))).toBe('a|_*');
    const page = leaveTerminal(viewPage(both, 'b', docs('d'), true), ref('b'), ref('c'), true);
    expect(read(page)).toBe('a|(_)d*');
    expect(read(uncover(page, 'b'))).toBe('a*');
  });

  test('竖着时只画着当前这一半：盖着它的留着，另一半的会话换到下面来；没画出来的那一半不影响眼前', () => {
    const drawer = cover<Cover>(activate(both, 'a'), 'a', DRAWER);
    expect(read(leaveTerminal(drawer, ref('a'), ref('c'), false))).toBe('(b)≡*');
    expect(read(leaveTerminal(viewPage(activate(both, 'a'), 'a', docs('d'), false), ref('a'), ref('c'), false))).toBe('(b)d*');
    expect(read(leaveTerminal(drawer, ref('b'), ref('c'), false))).toBe('(a)≡*');
    expect(read(leaveTerminal(activate(cover<Cover>(both, 'b', DRAWER), 'a'), ref('b'), ref('c'), false))).toBe('a*|_');
  });
});

describe('放得下两半吗', () => {
  afterEach(resetScreen);
  const room = () => renderHook(() => useRoomForHalves()).result.current;

  test('平板横着可以，竖着不行；手机横着也不行', () => {
    setScreen(1280, 800, 1280, 'landscape-primary');
    expect(room()).toBe(true);
    setScreen(800, 1280, 800, 'portrait-primary');
    expect(room()).toBe(false);
    setScreen(915, 412, 915, 'landscape-primary');
    expect(room()).toBe(false);
  });

  test('iPad 的 screen.width 横竖都是短边；系统分屏后窗口窄了就不行', () => {
    setScreen(820, 1180, 1180, 'landscape-primary');
    expect(room()).toBe(true);
    setScreen(820, 1180, 590, 'landscape-primary');
    expect(room()).toBe(false);
  });

  test('安卓 app 第一次排版之前 innerWidth 是 980，手机不会因此分成两半；不知道横竖就当不行', () => {
    setScreen(412, 915, 980, 'portrait-primary');
    expect(room()).toBe(false);
    setScreen(1280, 800, 1280);
    expect(room()).toBe(false);
  });

  test('转过来就跟着变', () => {
    setScreen(800, 1280, 800, 'portrait-primary');
    const { result } = renderHook(() => useRoomForHalves());
    act(() => {
      setScreen(1280, 800, 1280, 'landscape-primary');
      window.dispatchEvent(new Event('resize'));
    });
    expect(result.current).toBe(true);
  });
});

describe('左边放得下一列会话列表吗', () => {
  afterEach(resetScreen);
  const room = (width: number, height: number, inner: number, halves = false) => { setScreen(width, height, inner); return roomForColumn(windowWidth(), halves); };

  test('窗口 1000 起；右边放着两半时，每一半的按键条要还排得下 /clear 和 /compact', () => {
    expect([room(834, 1210, 1210), room(834, 1210, 1210, true), room(834, 1210, 834)]).toEqual([true, false, false]);   // 11 英寸 iPad：横着、横着分屏、竖着
    expect([room(1032, 1376, 1376), room(1032, 1376, 1376, true), room(1032, 1376, 1032)]).toEqual([true, true, true]);   // 13 英寸
    expect([room(960, 640, 960), room(1280, 800, 1280), room(1280, 800, 1280, true)]).toEqual([false, true, true]);
  });

  test('安卓 app 第一次排版之前 innerWidth 是 980，不会误认；手机不管窗口报多宽都没有', () => {
    expect([room(800, 1280, 980), room(412, 915, 1100)]).toEqual([false, false]);
  });

  test('两指放大看细节时排版不变：列表、左右两半都还在', () => {
    setScreen(1032, 1376, 1376, 'landscape-primary');
    zoomTo(2);
    expect(window.innerWidth).toBe(688);
    expect([roomForColumn(windowWidth(), true), roomForHalves()]).toEqual([true, true]);
  });
});

describe('项目页', () => {
  const site = { folderId: 'site' };

  test('从列表里打开：盖住这一半，没分屏也不分；关掉回到列表，再关才是终端', () => {
    const page = openProject(cover(alone, 'a', DRAWER), 'a', 'site');
    expect(read(page)).toBe('(a)≡#site*');
    expect(read(uncover(page, 'a'))).toBe('(a)≡*');
    expect(read(uncover(uncover(page, 'a'), 'a'))).toBe('a*');
    expect(read(openProject(both, 'a', 'site'))).toBe('(a)≡#site|b*');
  });

  test('列表自己铺满时也一样；关掉以后那一半还是空着，下一个会话放进去', () => {
    const page = openProject(split(alone), 'b', 'site');
    expect(read(page)).toBe('a|(_)≡#site*');
    expect(read(uncover(page, 'b'))).toBe('a|_*');
    expect(read(open(uncover(page, 'b'), ref('c')))).toBe('a|c*');
    expect(read(uncover(openProject(whole<Cover>(null), 'a', 'site'), 'a'))).toBe('_*');
  });

  test('页上点了另一个项目：换成那一个，关掉时去的地方不变', () => {
    expect(read(openProject(openProject(alone, 'a', 'site'), 'a', 'shop'))).toBe('(a)≡#shop*');
    const beside = openProject(viewPage(alone, 'a', site, true), 'b', 'shop');
    expect(read(beside)).toBe('a|(_)#shop*');
    expect(read(uncover(beside, 'b'))).toBe('a*');
  });

  test('从终端打开：横着放在会话右边，关掉就占满；竖着、分着屏盖住终端，关掉是终端。已经开着就换到那一半', () => {
    const page = viewPage(alone, 'a', site, true);
    expect(read(page)).toBe('a|(_)#site*');
    expect(read(uncover(page, 'b'))).toBe('a*');
    expect(read(uncover(viewPage(alone, 'a', site, false), 'a'))).toBe('a*');
    expect(read(viewPage(both, 'a', site, true))).toBe('(a)#site*|b');
    expect(read(viewPage(activate(page, 'a'), 'a', site, true))).toBe('a|(_)#site*');
  });

  test('竖着时再打开一次：它自己占着没画出来的那一半，就换过去，关掉还是原来的会话；它在那边盖着别的会话，就盖住这一半', () => {
    const beside = viewPage(activate(viewPage(alone, 'a', site, true), 'a'), 'a', site, false);
    expect(read(beside)).toBe('a|(_)#site*');
    expect(read(uncover(beside, 'b'))).toBe('a*');
    const over = viewPage(activate(openProject(both, 'b', 'site'), 'a'), 'a', site, false);
    expect(read(over)).toBe('(a)#site*|(b)≡#site');
    expect(read(uncover(over, 'a'))).toBe('a*|(b)≡#site');
  });

  test('从左边那一列里打开：盖住当前这一半，不分屏，关掉是终端；已经开着就换到那一半；盖着的是另一个项目就换掉它，关掉时去的地方不变', () => {
    expect(read(projectFromColumn(alone, 'site', true))).toBe('(a)#site*');
    expect(read(uncover(projectFromColumn(alone, 'site', true), 'a'))).toBe('a*');
    const beside = viewPage(alone, 'a', site, true);
    expect(read(projectFromColumn(activate(beside, 'a'), 'site', true))).toBe('a|(_)#site*');
    expect(read(uncover(projectFromColumn(beside, 'shop', true), 'b'))).toBe('a*');
    expect(read(projectFromColumn(activate(beside, 'a'), 'shop', true))).toBe('(a)#shop*|(_)#site');
  });

  test('竖着时从那一列里打开：它在没画出来的那一半里盖着别的会话，就盖住眼前这一半；它自己占着那一半，就换过去', () => {
    const over = projectFromColumn(activate(openProject(both, 'b', 'site'), 'a'), 'site', false);
    expect(read(over)).toBe('(a)#site*|(b)≡#site');
    expect(read(uncover(over, 'a'))).toBe('a*|(b)≡#site');
    expect(read(projectFromColumn(activate(viewPage(alone, 'a', site, true), 'a'), 'site', false))).toBe('a|(_)#site*');
  });

  test('列表站到左边去了：抽屉都收起，从抽屉里打开的项目页留着，关掉它是终端', () => {
    const shut = shutDrawers(openProject(cover(both, 'a', DRAWER), 'b', 'site'));
    expect(read(shut)).toBe('a|(b)#site*');
    expect(read(uncover(shut, 'b'))).toBe('a|b*');
    expect(shutDrawers(shut)).toBe(shut);
  });

  test('对调时跟着走；在那一半打开会话，它就让开', () => {
    const page = openProject(both, 'a', 'site');
    expect(read(swap(page))).toBe('b*|(a)≡#site');
    expect(read(open(page, ref('c'), 'a'))).toBe('c*|b');
  });

  test('下面的会话停了，页留着：关掉它，从列表打开的还是列表，自己占一半的收起', () => {
    const fromList = leaveTerminal(openProject(both, 'a', 'site'), ref('a'), ref('b'), true);
    expect(read(fromList)).toBe('(_)≡#site|b*');
    expect(read(uncover(fromList, 'a'))).toBe('_|b*');
    const fromTerminal = leaveTerminal(viewPage(both, 'a', site, true), ref('a'), ref('b'), true);
    expect(read(fromTerminal)).toBe('(_)#site*|b');
    expect(read(uncover(fromTerminal, 'a'))).toBe('b*');
    expect(read(leaveTerminal(openProject(alone, 'a', 'site'), ref('a'), ref('b'), true))).toBe('(b)≡#site*');
  });

  test('会话的文档和项目页互不相认', () => {
    const page = openProject(both, 'a', 'site');
    expect(renameDocs(page, 'workbox', 'site', 'other')).toBe(page);
    expect(read(viewPage(page, 'b', docs('b'), true))).toBe('(a)≡#site|(b)b*');
  });
});

describe('记住', () => {
  const tabs = [ref('a'), ref('b')];

  test('刷新后两半都在，文档页不回来；为文档页开的那一半收起', () => {
    const first = renderHook(() => useTabletHalves(tabs));
    act(() => first.result.current[1](viewPage(activate(both, 'a'), 'b', docs('b'), true)));
    first.unmount();
    expect(read(renderHook(() => useTabletHalves(tabs)).result.current[0])).toBe('a|b*');
    const page = renderHook(() => useTabletHalves(tabs));
    act(() => page.result.current[1](viewPage(alone, 'a', docs('a'), true)));
    page.unmount();
    expect(read(renderHook(() => useTabletHalves(tabs)).result.current[0])).toBe('a*');
  });

  test('刷新前开着的项目文档：那一页在它原来那一半里，关掉是列表；那一半没能留下来，就换到当前这一半。那一页让开了就忘掉', () => {
    const opened = (half: string) => {
      saveDocument({ folderId: 'site', visit: { documentId: 'plan' }, half });
      const halves = renderHook(() => useTabletHalves(tabs)).result.current[0];
      return [read(halves), projectIn(activeHalf(halves))?.visit?.documentId];
    };
    localStorage.setItem('mobileActiveSession', 'a');
    expect(opened('a')).toEqual(['(a)≡#site*', 'plan']);
    expect(opened('b')).toEqual(['(a)≡#site*', 'plan']);
    const back = renderHook(() => useTabletHalves(tabs));
    expect(savedDocument()).not.toBeNull();
    act(() => back.result.current[1](halves => uncover(halves, 'a')));
    expect([read(back.result.current[0]), savedDocument()]).toEqual(['(a)≡*', null]);
    back.unmount();
    const first = renderHook(() => useTabletHalves(tabs));
    act(() => first.result.current[1](both));
    first.unmount();
    expect(opened('b')).toEqual(['a|(b)≡#site*', 'plan']);
    saveDocument(null);
    expect(read(renderHook(() => useTabletHalves(tabs)).result.current[0])).toBe('a|b*');
  });

  test('中间用过不会分屏的旧版页面，它换过会话：听当前会话的，旧的两半不要', () => {
    const first = renderHook(() => useTabletHalves([...tabs, ref('c')]));
    act(() => first.result.current[1](both));
    first.unmount();
    localStorage.setItem('mobileActiveSession', 'c');
    expect(read(renderHook(() => useTabletHalves([...tabs, ref('c')])).result.current[0])).toBe('c*');
  });

  test('旧版只记了当前会话：接着看它；它的标签没了就看第一个', () => {
    localStorage.setItem('mobileActiveSession', 'b');
    expect(read(renderHook(() => useTabletHalves(tabs)).result.current[0])).toBe('b*');
    localStorage.setItem('mobileActiveSession', 'x');
    expect(read(renderHook(() => useTabletHalves(tabs)).result.current[0])).toBe('a*');
    expect(read(renderHook(() => useTabletHalves([])).result.current[0])).toBe('_*');
  });
});
