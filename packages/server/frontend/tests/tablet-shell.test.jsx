// 平板左右分屏时，外壳里各样东西各归各的一半（docs/split-view.md 第 7 节）：抽屉、项目页、文档页、菜单、返回键，转屏和刷新之后还在哪儿。
// 规则本身在 tablet-halves.test.ts，真浏览器里的手势和排版在 tests/split-view-tablet-*.test.mts。
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { depth } from '../src/back-stack';
import { returnKey } from '../src/feishu';
import {
  all, back, button, emit, finger, IPAD_13, launched, one, open, openDocs, openFromOutside, openList, openMenu,
  openPlan, openProject, openReadme, PHONE, pick, pickOnPage, reload, rename, reportFolders, seen, setUp, SIDEWAYS, stop, tap, tearDown, turn, type, until, UPRIGHT, ws,
} from './support/tablet';

beforeEach(setUp);
afterEach(tearDown);
const both = () => open({ halves: ['alpha', 'beta'] });
/** 顶栏上的按钮，它那一块拉到了才有 */
const inHeader = (label, side) => until(() => button(label, side), label);

describe('各开各的', () => {
  test('一半里的抽屉、项目页开着，在另一半里换会话、开列表，它都不动', async () => {
    await both();
    await openList('left');
    await openProject('left');
    await openList('right');
    expect(seen()).toBe('项目页/alpha | 抽屉/beta*');
    await pick('gamma', 'right');
    expect(seen()).toBe('项目页/alpha | gamma*');
    await tap(button('会话列表', 'right'));
    expect(await back()).toBe(true);
    expect(seen()).toBe('项目页/alpha | gamma*');
  });

  test('项目页上点会话：在另一半打开，盖着那边的让开；点的就是它自己盖着的那个，它让开，按返回再回来', async () => {
    await both();
    await openList('right');
    await openList('left');
    await openProject('left');
    await pickOnPage('gamma', 'left');
    expect(seen()).toBe('项目页/alpha | gamma*');
    await tap(one('.mobile-header strong', 'left'));
    await pickOnPage('alpha', 'left');
    expect(seen()).toBe('alpha* | gamma');
    expect(await back()).toBe(true);
    expect(seen()).toBe('项目页/alpha* | gamma');
  });

  test('菜单跟着它那一半：在左边点开右边的会话，两边对调，菜单不跟过来盖住它；那一半没了，以后再分屏它也不会自己弹出来', async () => {
    await both();
    await openMenu('right');
    await openList('left');
    await pick('beta', 'left');
    expect([seen(), all('[role="dialog"]').length]).toEqual(['beta* | alpha', 0]);
    await openMenu('right');
    await stop('alpha');
    expect(seen()).toBe('beta*');
    await tap(button('分屏'));
    expect([seen(), all('[role="dialog"]').length]).toEqual(['beta | 列表*', 0]);
  });

  test('手指还按在右半上，那边的会话在别处停了：松手时页面还在', async () => {
    await both();
    const right = one('.mobile-terminal', 'right');
    await finger(right, 'pointerdown');
    await stop('beta');
    await finger(document.body, 'pointerup');
    expect(seen()).toBe('alpha*');
  });

  test('会话在别处停了：正盖着它看的列表、文档页留着；什么都没盖着的那一半收起', async () => {
    await both();
    await openList('right');
    await stop('beta');
    expect(seen()).toBe('alpha | 列表*');
    await pick('gamma', 'right');
    await openList('left');
    await openDocs('gamma', 'left');
    await stop('alpha');
    expect(seen()).toBe('文档/* | gamma');
    await back();
    expect(seen()).toBe('gamma*');
  });

  test('从项目页来到的会话，它那一半收起以后，那一页就忘掉：旁边点开的是文档，再分屏是列表', async () => {
    await both();
    await openList('right');
    await openProject('right');
    await pickOnPage('beta', 'right');
    await tap(button('收起这一半', 'right'));
    await tap(await inHeader('文档'));
    await until(() => one('[data-session-show]'), '文档页');
    expect(seen()).toBe('alpha | 文档/*');
    await back();
    await back();
    expect(seen()).toBe('alpha*');
    await tap(button('分屏'));
    expect(seen()).toBe('alpha | 列表*');
  });

  test('从项目页来到的会话在别处停了：正看着它的文档就留着，不换成那个项目页', async () => {
    await both();
    await openList('left');
    await openProject('left');
    await pickOnPage('alpha', 'left');
    await tap(await inHeader('文档', 'left'));
    await until(() => one('[data-session-show]'), '文档页');
    await stop('alpha');
    expect(seen()).toBe('文档/* | beta');
  });

  test('开着的项目在别处删掉了：从列表打开的那一页回到列表，再返回一次就是终端；从顶栏打开的露出终端，它又算在看着', async () => {
    const remove = () => emit({ type: 'project_folders', folders: [] });
    await open({ tabs: ['alpha'] });
    await openList();
    await openProject();
    await remove();
    expect(seen()).toBe('抽屉/alpha*');
    await back();
    expect(seen()).toBe('alpha*');
    tearDown();
    setUp();
    await both();
    await tap(await inHeader('项目 Site', 'left'));
    expect(seen()).toBe('项目页/alpha* | beta');
    await remove();
    expect(seen()).toBe('alpha* | beta');
    ws().sent.length = 0;
    await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'alpha', cwd: '/work/alpha', owner: 'alice', statusPhase: 'done', completionUnread: true, completionId: 'c1' }, { sessionId: 'beta', cwd: '/work/beta', owner: 'alice' }] });
    expect(ws().sent).toContainEqual({ type: 'read_session_completion', machineId: 'workbox', sessionId: 'alpha', completionId: 'c1' });
  });

  test('左边正填着新建会话，右边打开了别的会话：填的还在；打开在左边就收起', async () => {
    await both();
    await openList('left');
    await tap(button('在这里新建会话', 'left'));
    const dialog = () => one('[role="dialog"]');
    await until(dialog, '新建会话的对话框');
    await openFromOutside('beta');
    expect([!!dialog(), seen()]).toEqual([true, '抽屉/alpha | beta*']);
    await openFromOutside('alpha');
    expect([!!dialog(), seen()]).toEqual([false, 'alpha* | beta']);
  });

  test('在设置里打着字，当前那一半的会话在别处改名：焦点不动', async () => {
    await both();
    await openMenu('left');
    await tap(button('设置', 'left'));
    const nickname = await until(() => document.getElementById('profile-nickname'), '昵称');
    await type(nickname, 'Al');
    await rename('alpha', 'alpha-2');
    expect(seen()).toBe('alpha-2* | beta');
    expect(document.activeElement).toBe(nickname);
  });

  test('关掉配成一对的会话的标签，这一对就拆开：再打开另一个，不会又变成两个', async () => {
    await both();
    await until(() => one('.tablet-divider'), '分隔条');
    await tap(one('.tablet-divider'));
    expect(localStorage.getItem('splitPairs')).not.toBeNull();
    await openList('left');
    const close = all('.mobile-session-row', 'left').find(el => el.dataset.row.endsWith('::beta')).querySelector('[aria-label="关闭标签"]');
    await tap(close);
    expect(localStorage.getItem('splitPairs')).toBeNull();
    await pick('alpha');
    expect(seen()).toBe('alpha*');
  });
});

describe('转屏和刷新', () => {
  test('转成竖着再转回来：没画出来的那一半还是原来那一页，返回键不碰它', async () => {
    await open({ halves: ['alpha', 'beta'] });
    await openList('right');
    await openProject('right');
    const page = one('[data-project-page]', 'right');
    await tap(one('.mobile-header strong', 'left'));
    await turn(UPRIGHT);
    expect(seen()).toBe('alpha*');
    expect(await back()).toBe(false);
    await turn(SIDEWAYS);
    expect(seen()).toBe('alpha* | 项目页/beta');
    expect(one('[data-project-page]', 'right')).toBe(page);
  });

  test('竖着时从项目页打开另一半的会话：返回先回到那一页；原来那一半的抽屉收起了', async () => {
    await open({ screen: UPRIGHT, halves: ['alpha', 'beta'] });
    await openList();
    await openProject();
    await pickOnPage('beta');
    expect(seen()).toBe('beta*');
    expect(await back()).toBe(true);
    expect(seen()).toBe('项目页/beta*');
    await back();
    await back();
    await turn(SIDEWAYS);
    expect(seen()).toBe('alpha | beta*');
  });

  test('竖着时从项目页打开会话，没画出来的那一半里也盖着同一个项目：返回是刚才那一页，不换到那边去；那一页又打开了，☰ 就是列表', async () => {
    await both();
    await openList('right');
    await openProject('right');
    await tap(one('.mobile-header strong', 'left'));
    await turn(UPRIGHT);
    await openList();
    await openProject();
    await pickOnPage('gamma');
    expect(seen()).toBe('gamma*');
    await back();
    expect(seen()).toBe('项目页/gamma*');
    await pickOnPage('gamma');
    await tap(await inHeader('项目 Site'));
    expect(seen()).toBe('项目页/gamma*');
    await openList();
    expect(seen()).toBe('抽屉/gamma*');
    await turn(SIDEWAYS);
    expect(seen()).toBe('抽屉/gamma* | 项目页/beta');
  });

  test('竖着时从顶栏打开项目：没画出来的那一半里开着同一页也不换过去，返回还是原来的会话，那一页也还在', async () => {
    await both();
    await tap(await inHeader('项目 Site', 'right'));
    await until(() => one('.project-page', 'right'), '项目页');
    await tap(one('.mobile-header strong', 'left'));
    await turn(UPRIGHT);
    await tap(await inHeader('项目 Site'));
    expect(seen()).toBe('项目页/alpha*');
    await back();
    expect(seen()).toBe('alpha*');
    await turn(SIDEWAYS);
    expect(seen()).toBe('alpha* | 项目页/beta');
  });

  test('项目页开在终端旁边，转成竖着，从它上面点那个终端：返回换回那一页，不另开一份；横回来两边都在，☰ 打开的是列表', async () => {
    await open({ tabs: ['alpha'] });
    await tap(await inHeader('项目 Site'));
    const page = await until(() => one('[data-project-page]'), '项目页');
    await turn(UPRIGHT);
    await pickOnPage('alpha');
    expect(seen()).toBe('alpha*');
    await back();
    expect(seen()).toBe('项目页/*');
    expect(one('[data-project-page]')).toBe(page);
    await pickOnPage('alpha');
    await turn(SIDEWAYS);
    expect(seen()).toBe('alpha* | 项目页/');
    await openList('left');
    expect(seen()).toBe('抽屉/alpha* | 项目页/');
  });

  test('竖着时在抽屉里点另一半的会话：换到它，转回来左右没有对调', async () => {
    await open({ screen: UPRIGHT, halves: ['alpha', 'beta'] });
    await openList();
    await pick('beta');
    await turn(SIDEWAYS);
    expect(seen()).toBe('alpha | beta*');
  });

  test('竖着时停掉当前会话：抽屉还开着，下面换成另一半的会话', async () => {
    await open({ screen: UPRIGHT, halves: ['alpha', 'beta'] });
    await openList();
    await stop('alpha');
    expect(seen()).toBe('抽屉/beta*');
  });

  test('刷新：开着的项目文档还在。它那一半没能留下来就在剩下的这一半里，之后新分出来的一半是列表', async () => {
    await open({ tabs: ['alpha'] });
    await tap(button('分屏'));
    await openProject('right');
    await openPlan('right');
    await reload();
    await until(() => one('.folder-document-header'), '刷新前的文档');
    expect(seen()).toBe('项目页/alpha*');
    await back();
    await back();
    await back();
    await tap(button('分屏'));
    expect(seen()).toBe('alpha | 列表*');
    expect(one('.folder-document-header')).toBeUndefined();
  });

  test('折叠屏合着打开、竖着展开：开着的那一页不重来，写了一半的待办还在', async () => {
    await open({ screen: [384, 872, 384, 'portrait-primary'] });
    await openList();
    await openProject();
    const page = one('[data-project-page]');
    await turn([749, 826, 749, 'portrait-primary']);
    expect(one('[data-project-page]')).toBe(page);
    await back();
    await back();
    expect([seen(), !!await inHeader('文档')]).toEqual(['alpha*', true]);
  });

  test('折叠屏合着打开、展开后再分屏：文档页在自己那一半里', async () => {
    await open({ screen: [384, 872, 384, 'portrait-primary'] });
    await turn([826, 749, 826, 'landscape-primary']);
    await tap(button('分屏'));
    await pick('beta', 'right');
    await openList('right');
    await openDocs('beta', 'right');
    expect(seen()).toBe('alpha | 文档/beta*');
  });
});

describe('竖着时往会话里给路径', () => {
  test('会话在没画出来的那一半里：它的终端打开，在文档页下面', async () => {
    await open({ screen: UPRIGHT, halves: ['alpha', 'beta'] });
    await openList();
    await openReadme('beta', '# Site');
    const before = ws().sent.length;
    await tap(await until(() => button('把路径给'), '「把路径给 agent」'));
    await until(() => ws().sent.slice(before).some(message => message.type === 'open_terminal' && message.sessionId === 'beta'), 'beta 的终端打开');
    expect(seen()).toBe('文档/beta*');
    await back();
    await back();
    expect(seen()).toBe('beta*');
  });
});

describe('文档里的图放大了，盖着整个屏幕', () => {
  const shown = () => document.querySelector('.enlarged');
  /** alpha 的终端在左，它的文档在右，里面的图放大着 */
  async function enlarge(options) {
    await open({ tabs: ['alpha'], ...options });
    if (!one('.mobile-column')) await openList();
    await openReadme('alpha', '# Site\n\n![地图](https://example.com/map.png)');
    expect(seen()).toBe('alpha | 文档/*');
    one('[data-doc-scroll]').focus();   // 手指点在文档上，浏览器就把焦点给它
    await tap(one('.md-body img'));
    expect(shown()).not.toBeNull();
  }
  beforeEach(() => {
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(640);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(400);
    // jsdom 没有这两样
    Element.prototype.animate = () => ({ cancel() {} });
    vi.stubGlobal('visualViewport', Object.defineProperties(new EventTarget(), { scale: { value: 1 }, width: { get: () => innerWidth }, height: { get: () => innerHeight } }));
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); delete Element.prototype.animate; });

  test('从通知点进旁边那个会话：图让开，当前的是它，不是文档', async () => {
    await enlarge();
    await openFromOutside('alpha');
    expect([shown(), seen()]).toEqual([null, 'alpha* | 文档/']);
  });
  test('竖着，只画着文档：从通知点进会话，图也让开，返回键归下面的', async () => {
    await enlarge();
    await turn(UPRIGHT);
    expect(seen()).toBe('文档/*');
    await openFromOutside('alpha');
    expect([shown(), seen(), depth()]).toEqual([null, 'alpha*', 0]);
  });
  test('盖着的时候，旁边做完的那一轮不算看过；关掉图才算', async () => {
    const done = () => emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'alpha', cwd: '/work/alpha', owner: 'alice', statusPhase: 'done', completionUnread: true, completionId: 'c1' }] });
    const receipts = () => ws().sent.filter(message => message.type === 'read_session_completion');
    await enlarge();
    await done();
    expect(receipts()).toEqual([]);
    await back();
    expect([shown(), receipts().length]).toEqual([null, 1]);
  });
  test('Esc 只关图：旁边开着的目录、下面的文档都还在', async () => {
    await open({ tabs: ['alpha'] });
    await openList();
    await openReadme('alpha', '# Site\n\n## 地图\n\n![地图](https://example.com/map.png)');
    await tap(await until(() => button('目录'), '目录'));
    await tap(one('.md-body img'));
    const esc = () => act(async () => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await esc();
    expect([shown(), !!one('.doc-toc')]).toEqual([null, true]);
    one('.doc-toc button').focus();
    await esc();
    expect([!!one('.doc-toc'), seen()]).toEqual([false, 'alpha | 文档/*']);
  });
  test('左边站着会话列表：这时来的提示画在图的上面', async () => {
    await enlarge({ screen: IPAD_13 });
    await openFromOutside('ghost');
    await until(() => document.querySelector('.mobile-notices').textContent.includes('ghost'), '「正在等 ghost」');
    expect(shown()).not.toBeNull();   // 它还没来，哪儿也没去
  });
  test('等了几秒才起来的新会话不打断正看着的图', async () => {
    await open({ screen: IPAD_13, halves: ['alpha', 'beta'] });
    await tap(button('新建'));
    await tap(await until(() => button('在这里启动'), '在这里启动'));
    await tap(one('.mobile-header strong', 'right'));
    await openReadme('beta', '![地图](https://example.com/map.png)');
    await tap(one('.md-body img'));
    const name = await launched();
    expect(seen()).toBe(`${name} | 文档/beta*`);
    expect(shown()).not.toBeNull();
  });
});

describe('手机上和原来一样', () => {
  test('刷新前看着项目里的文档。项目还没报来时看见的是抽屉：点旁边、按返回、按「会话列表」，一下就收起，那一页也不再冒出来', async () => {
    for (const shut of [() => tap(one('.mobile-scrim')), back, openList]) {
      await open({ screen: PHONE, tabs: ['alpha'] });
      await openList();
      await openProject();
      await openPlan();
      await reload({ foldersLate: true });
      expect(seen()).toBe('抽屉/alpha*');
      await shut();
      expect(seen()).toBe('alpha*');
      await reportFolders();
      expect(seen()).toBe('alpha*');
      tearDown();
      setUp();
    }
    await open({ screen: PHONE });
  });

  test('在项目的文档里连接了飞书，回来还在那份文档上，关掉是项目页、列表；地址和标签页里的记号用过就没了', async () => {
    sessionStorage.setItem(returnKey, JSON.stringify({ folderId: 'site', documentId: 'plan', url: 'https://example.com/plan' }));
    history.replaceState(null, '', '/m?feishu=connected');
    await open({ screen: PHONE, tabs: ['alpha'] });
    await until(() => one('.folder-document-header'), '连接飞书之前看着的文档');
    expect([seen(), location.search, sessionStorage.getItem(returnKey)]).toEqual(['项目页/alpha*', '', null]);
    await back();
    expect([seen(), one('.folder-document-header')]).toEqual(['项目页/alpha*', undefined]);
    await back();
    expect(seen()).toBe('抽屉/alpha*');
  });

  test('看着文档页，下面的会话在别处停了：文档页不关，只换下面的会话', async () => {
    await open({ screen: PHONE });
    await openList();
    await openDocs('alpha');
    await stop('alpha');
    expect(seen()).toBe('文档/beta*');
    await back();
    expect(seen()).toBe('beta*');
  });

  test('首页上「新建」填了一半，去看一个会话的文档再回来：填的还在', async () => {
    await open({ screen: PHONE, tabs: [] });
    await tap(button('新建'));
    const field = await until(() => all('.mobile-session-list input').find(el => el.placeholder.startsWith('/')), '工作目录');
    await type(field, '/work/new');
    await openDocs('beta');
    await back();
    expect(seen()).toBe('列表*');
    expect(field.isConnected && field.value).toBe('/work/new');
  });

  test('昵称没保存、上面开着改密码，从通知打开会话：对话框关掉，设置和写了的昵称留着', async () => {
    await open({ screen: PHONE });
    await openMenu();
    await tap(button('设置'));
    await type(await until(() => document.getElementById('profile-nickname'), '昵称'), 'Al');
    await tap(await until(() => button('修改密码'), '改密码'));
    await until(() => all('[role="dialog"]').length > 1, '改密码的对话框');
    await openFromOutside('gamma');
    expect(all('[role="dialog"]')).toHaveLength(1);
    expect(document.getElementById('profile-nickname').value).toBe('Al');
    await back();
  });
});
