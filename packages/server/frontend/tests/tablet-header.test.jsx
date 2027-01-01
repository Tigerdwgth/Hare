// 平板上终端顶栏多出来的按钮（src/mobile/TabletHeader.tsx，docs/split-view.md）：这个会话的文档、它所在的项目、下一个等你的会话。
// 顶栏上放不放得下、按不按得中，在真浏览器里看：tests/split-view-tablet-*.test.mts、tests/crowded-layout-browser.test.mts。
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { togglePage, waitingElsewhere } from '../src/mobile/TabletHeader';
import { DRAWER } from '../src/mobile/tablet-halves';
import { whole } from '../src/split/halves';
import { back, button, emit, one, open, openList, openMenu, PHONE, pickOnPage, say, seen, setUp, settle, tap, tearDown, turn, until, UPRIGHT } from './support/tablet';

const ref = sessionId => ({ machineId: 'workbox', sessionId });
const docs = { ...ref('alpha'), cwd: '/work/alpha' };

describe('规则', () => {
  const session = (sessionId, statusPhase, statusAt, rest) => ({ ...ref(sessionId), statusPhase, statusAt, ...rest });
  const sessions = [
    session('asks', 'question', 5), session('wants', 'permission', 3), session('finished', 'done', 9, { completionUnread: true }),
    session('busy', 'working', 8), session('seen', 'done', 7), session('hidden', 'question', 6, { hideFromNeedsYou: true }), session('of-bob', 'question', 9, { owner: 'bob' }),
  ];
  const look = (from, ...shown) => { const { count, next } = waitingElsewhere(sessions, 'alice', ref(from), shown.map(name => name && ref(name))); return `${count} ${next?.sessionId}`; };

  test('等你的会话：顺序和列表里的「需要你」一样，屏幕上的不算；看着的那个还没处理完，下一个是排在它后面的，到底了从头来', () => {
    expect(look('busy', 'busy')).toBe('3 wants');
    expect(look('wants', 'wants')).toBe('2 asks');
    expect(look('asks', 'asks')).toBe('2 finished');
    expect(look('finished', 'finished')).toBe('2 wants');
    expect(look('asks', 'asks', 'finished')).toBe('1 wants');
    expect(look('busy', 'busy', null)).toBe('3 wants');
    expect(waitingElsewhere([sessions[0]], 'alice', ref('asks'), [ref('asks')])).toEqual({ count: 0, next: undefined });
  });

  test('「文档」：横着放在旁边，竖着盖住终端，列表让开；开着就关上，不管从哪一半点', () => {
    const drawer = { shown: [{ id: 'a', session: ref('alpha'), docs: DRAWER }], active: 'a' };
    const beside = togglePage(drawer, 'a', docs, true);
    expect(beside.shown.map(half => [half.session?.sessionId, half.docs && half.docs !== DRAWER])).toEqual([['alpha', null], [undefined, true]]);
    expect(togglePage(beside, 'a', docs, true).shown).toEqual([{ id: 'a', session: ref('alpha'), docs: null }]);
    const over = togglePage(drawer, 'a', docs, false);
    expect(over.shown).toEqual([{ id: 'a', session: ref('alpha'), docs }]);
    expect(togglePage(over, 'a', docs, false)).toEqual(whole(ref('alpha')));
  });
});

describe('「所在的项目」的规则', () => {
  const site = { folderId: 'site' }, covers = halves => halves.shown.map(half => half.docs === DRAWER ? '列表' : half.docs && 'folderId' in half.docs ? '项目页' : half.docs && '文档');

  test('和「文档」同一套；同一个项目的页从哪条顶栏点都是同一份。从列表打开的那一页，收起来是列表', () => {
    const beside = togglePage(whole(ref('alpha')), 'a', site, true);
    expect(covers(beside)).toEqual([null, '项目页']);
    expect(togglePage(beside, 'a', site, true)).toEqual(whole(ref('alpha')));
    expect(covers(togglePage(whole(ref('alpha')), 'a', site, false))).toEqual(['项目页']);
    const both = { shown: [{ id: 'a', session: ref('alpha'), docs: { ...site, list: true } }, { id: 'b', session: ref('beta'), docs: null }], active: 'b' };
    expect(covers(togglePage(both, 'b', site, true))).toEqual(['列表', null]);
    expect(covers(togglePage(both, 'b', docs, true))).toEqual(['项目页', '文档']);
  });
});

describe('在页面上', () => {
  beforeEach(setUp);
  afterEach(tearDown);
  const docsButton = side => until(() => button('文档', side), '「文档」');
  /** 点「文档」，等那一页的分块拉到 */
  const openDocs = async side => { await tap(await docsButton(side)); await until(() => one('[data-session-show]'), '文档页'); };
  const next = side => one('.tablet-header-waiting', side);

  test('点「文档」，它在终端右边打开；再点一次收起来。列表开着时让开', async () => {
    await open({ tabs: ['alpha'] });
    await openDocs();
    expect(seen()).toBe('alpha | 文档/*');
    expect((await docsButton('left')).getAttribute('aria-pressed')).toBe('true');
    await tap(await docsButton('left'));
    expect(seen()).toBe('alpha*');
    await openList();
    await openDocs();
    expect(seen()).toBe('alpha | 文档/*');
  });

  test('点项目名，项目页在终端右边打开，在上面点会话就在左边换；再点一次收起来。不在项目里的会话没有这个按钮', async () => {
    await open({ tabs: ['alpha'] });
    const project = () => until(() => button('项目 Site', 'left') ?? button('项目 Site'), '项目名');
    await tap(await project());
    await until(() => one('.project-page'), '项目页');
    expect(seen()).toBe('alpha | 项目页/*');
    expect((await project()).getAttribute('aria-pressed')).toBe('true');
    await pickOnPage('beta', 'right');
    expect(seen()).toBe('beta* | 项目页/');
    await tap(await project());
    expect(seen()).toBe('beta*');
    await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'beta', cwd: '/work/beta', folderId: null, owner: 'alice' }] });
    expect([button('项目 Site'), !!button('文档')]).toEqual([undefined, true]);
  });

  test('用量盖着终端时点「文档」：用量收起来', async () => {
    await open({ tabs: ['alpha'] });
    await openMenu();
    await tap(button('用量'));
    expect(one('.mobile-usage')).toBeTruthy();
    await openDocs();
    expect([one('.mobile-usage'), seen()]).toEqual([undefined, 'alpha | 文档/*']);
  });

  test('竖着时文档盖住终端；分着屏时只盖自己那一半', async () => {
    await open({ screen: UPRIGHT, tabs: ['alpha'] });
    await openDocs();
    expect(seen()).toBe('文档/alpha*');
    tearDown();
    setUp();
    await open({ halves: ['alpha', 'beta'] });
    await openDocs('right');
    expect(seen()).toBe('alpha | 文档/beta*');
  });

  test('别的会话在等你：说有几个，点一下在这一半里打开下一个；都在屏幕上了就没有这个按钮', async () => {
    await open({ halves: ['alpha', 'beta'] });
    await docsButton('left');
    expect(next()).toBeUndefined();
    await say({ gamma: 'question', beta: 'permission' });
    expect(next('right').getAttribute('aria-label')).toBe('1 个等你，去下一个');
    await tap(next('right'));
    await settle(10);
    expect(seen()).toBe('alpha | gamma*');
    expect(next('left').getAttribute('aria-label')).toBe('1 个等你，去下一个');
    await tap(next('left'));
    await settle(10);
    expect([seen(), next()]).toEqual(['beta* | gamma', undefined]);
  });

  test('等你的会话在另一半里被自己的文档盖着：看不见就算有一个，点一下它原地露出来', async () => {
    await open({ halves: ['alpha', 'beta'] });
    await tap(await docsButton('right'));
    await say({ beta: 'permission' });
    expect(next('left').getAttribute('aria-label')).toBe('1 个等你，去下一个');
    await tap(next('left'));
    await settle(10);
    expect([seen(), next()]).toEqual(['alpha | beta*', undefined]);
  });

  test('文档开在旁边，点回终端再转成竖着：文档看不见了，按钮不亮；点一下就看到它，返回是终端', async () => {
    await open({ tabs: ['alpha'] });
    await tap(await docsButton());
    await tap(one('.mobile-header strong', 'left'));
    await turn(UPRIGHT);
    expect([seen(), (await docsButton()).getAttribute('aria-pressed')]).toEqual(['alpha*', 'false']);
    await openDocs();
    expect(seen()).toBe('文档/*');
    await back();
    expect(seen()).toBe('alpha*');
  });

  test('没在平板上：顶栏还是原来那几个按钮；折叠屏竖着展开就有了', async () => {
    await open({ screen: PHONE, tabs: ['alpha'] });
    await say({ beta: 'question' });
    await settle(50);
    expect([button('文档'), next()]).toEqual([undefined, undefined]);
    await turn([749, 826, 749, 'portrait-primary']);
    expect([!!await docsButton(), !!next()]).toEqual([true, true]);
  });
});
