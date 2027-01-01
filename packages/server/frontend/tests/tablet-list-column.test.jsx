// 大平板上会话列表站在左边一列（src/mobile/list-column.ts，docs/split-view.md）：什么时候有、☰ 管什么、点了放在哪、什么时候让开。
// 它旁边那一块里的排版在真浏览器里看：tests/tablet-list-column-browser.test.mts。
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  all, back, button, IPAD_11, IPAD_11_UPRIGHT, IPAD_13, launched, one, open, openDocs, openFromOutside, openItem, openMenu, openPlan, PHONE, pickOnPage, reload, row, say, seen, setUp, settle, stop, tap, tearDown, turn, type, until,
} from './support/tablet';

beforeEach(setUp);
afterEach(tearDown);
const column = () => one('.mobile-column .mobile-session-list');
const inColumn = selector => all(`.mobile-column ${selector}`);
const pick = async name => { await tap(inColumn('.mobile-session-row').find(row => row.dataset.row.endsWith(`::${name}`)).querySelector('.sess-name')); await settle(10); };
const openProject = async () => { await tap(inColumn('[data-folder-id="site"] button')[1]); await until(() => one('.project-page'), '项目页'); };
const menu = side => tap(button('会话列表', side));
const IPAD_13_UPRIGHT = [1032, 1376, 1032, 'portrait-primary'];
const form = () => one('input[name=cwd]');

test('打开就有；右边先说一句，点一个会话，终端在右边，列表还在', async () => {
  await open({ screen: IPAD_11, tabs: [] });
  expect(column()).toBeTruthy();
  expect(one('.mobile-empty').textContent).toBe('点一个会话或项目，就放在这里');
  await pick('alpha');
  await until(() => one('.mobile-terminal .xterm'), '终端');
  expect([seen(), !!column(), one('.mobile-empty')]).toEqual(['alpha*', true, undefined]);
  expect(await back()).toBe(false);   // 它不是盖上来的一层，返回键不管它
});

test('☰ 收起它、放回它；收起来的样子刷新后还记得', async () => {
  await open({ screen: IPAD_11, tabs: ['alpha'] });
  await menu();
  expect([column(), seen()]).toEqual([undefined, 'alpha*']);
  await reload();
  expect(column()).toBeUndefined();
  await menu();
  expect([!!column(), seen()]).toEqual([true, 'alpha*']);
});

test('两半都放得下时它还在：点的会话放进当前那一半；已经在另一半里的，换到那一半，不对调', async () => {
  await open({ screen: IPAD_13, halves: ['alpha', 'beta'] });
  expect([!!column(), seen()]).toEqual([true, 'alpha* | beta']);
  await pick('beta');
  expect(seen()).toBe('alpha | beta*');
  await pick('gamma');
  expect(seen()).toBe('alpha | gamma*');
});

test('放不下时分屏它让开，每一半用自己的抽屉；收起分屏它就回来，搜着的字还在', async () => {
  await open({ screen: IPAD_11, tabs: ['alpha'] });
  await type(inColumn('input[type=search]')[0], 'gam');
  await tap(button('分屏'));
  expect([column(), seen()]).toEqual([undefined, 'alpha | 列表*']);
  await menu('left');
  expect(seen()).toBe('抽屉/alpha* | 列表');
  await menu('left');
  await tap(button('收起这一半', 'right'));
  expect([inColumn('input[type=search]')[0].value, seen()]).toEqual(['gam', 'alpha*']);
});

describe('项目', () => {
  test('点项目名：项目页盖住终端，不分屏，列表还在；关掉是终端。在列表里点会话，它也让开', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await openProject();
    expect([seen(), !!column()]).toEqual(['项目页/alpha*', true]);
    expect(await back()).toBe(true);
    expect([seen(), await back()]).toEqual(['alpha*', false]);
    await openProject();
    await pick('beta');
    expect(seen()).toBe('beta*');
  });

  test('在项目页上点会话，返回先回到那一页，再返回是终端', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await openProject();
    await pickOnPage('beta');
    expect(seen()).toBe('beta*');
    await back();
    expect(seen()).toBe('项目页/beta*');
    await back();
    expect([seen(), await back()]).toEqual(['beta*', false]);
  });

  test('看着一份文档时关掉项目页，再从列表里点它：还是那份文档', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await openProject();
    await openPlan();
    await tap(button('关闭项目面板'));
    expect(seen()).toBe('alpha*');
    await openProject();
    expect(one('.folder-document-header')).toBeTruthy();
  });

  test('从项目页来到的会话在别处停了：回到那一页，关掉它，右边空着', async () => {
    await open({ screen: IPAD_11, sessions: ['alpha'] });
    await openProject();
    await pickOnPage('alpha');
    await stop('alpha');
    await until(() => one('.project-page'), '项目页');
    expect(one('.mobile-empty')).toBeTruthy();   // 在它下面
    await back();
    expect([one('.project-page'), !!one('.mobile-empty'), !!column()]).toEqual([undefined, true, true]);
  });

  test('刷新：看着的项目文档还在右边，关掉它是终端', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await openProject();
    await openPlan();
    await reload();
    await until(() => one('.folder-document-header'), '刷新前的文档');
    expect([seen(), !!column()]).toEqual(['项目页/alpha*', true]);
    await back();
    await back();
    expect([seen(), await back()]).toEqual(['alpha*', false]);
  });
});

describe('会话的文档', () => {
  test('顶栏的「文档」开在终端旁边，再从列表里换一个会话的：关掉它，整个屏幕还给终端', async () => {
    await open({ screen: IPAD_13, tabs: ['alpha'] });
    await tap(await until(() => button('文档'), '「文档」'));
    await until(() => one('[data-session-show]'), '文档页');
    expect(seen()).toBe('alpha | 文档/*');
    await openDocs('beta');
    expect(seen()).toBe('alpha | 文档/*');
    await back();
    expect(seen()).toBe('alpha*');
  });

  test('在列表里点的文档已经开在另一半里：换到那一半，当前这一半盖着的还在', async () => {
    await open({ screen: IPAD_13, halves: ['alpha', 'beta'] });
    await openDocs('alpha');
    await tap(one('.mobile-header strong', 'right'));
    await openDocs('beta');
    expect(seen()).toBe('文档/alpha | 文档/beta*');
    await openDocs('alpha');
    expect(seen()).toBe('文档/alpha* | 文档/beta');
  });
});

test('用量盖着终端时，在列表里点项目、会话、会话的文档，用量都让开', async () => {
  await open({ screen: IPAD_11, tabs: ['alpha'] });
  const usage = async () => { await tap(button('更多')); await tap(button('用量')); expect(one('.mobile-usage')).toBeTruthy(); };
  await usage();
  await openProject();
  expect(one('.mobile-usage')).toBeUndefined();
  await usage();
  await pick('alpha');
  expect([one('.mobile-usage'), seen()]).toEqual([undefined, 'alpha*']);
  await usage();
  await openDocs('beta');
  expect([one('.mobile-usage'), seen()]).toEqual([undefined, 'alpha | 文档/*']);
  await back();
  expect(seen()).toBe('alpha*');
});

test('顶栏的 ⋯ 开着，在列表里点项目：菜单收起，关掉项目页它也不再露出来', async () => {
  await open({ screen: IPAD_11, tabs: ['alpha'] });
  await openMenu();
  await openProject();
  await back();
  expect([seen(), one('[role="dialog"]')]).toEqual(['alpha*', undefined]);
});

test('提示排在额度条、断线说明的下面；设置盖满整个窗口时在设置的上面：在右边那一块外面', async () => {
  await open({ screen: IPAD_11, tabs: [] });
  await openFromOutside('nobody');   // 正在找它
  const notice = () => until(() => all('[role=status]').find(el => el.textContent.includes('nobody')), '提示');
  expect((await notice()).parentElement.nextElementSibling.matches('.mobile-stage > .mobile-content')).toBe(true);
  await openMenu();
  await tap(button('设置'));
  await until(() => one('[role=dialog][aria-label=设置]'), '设置');
  expect((await notice()).closest('.mobile-stage')).toBeNull();
});

test('列表里开着共享、转让的对话框时，从通知打开一个会话：对话框收起；一对一起打开、列表让开时也是', async () => {
  const dialog = () => one('[role="dialog"]');
  for (const label of ['共享会话', '转交给']) {
    await open({ screen: IPAD_11, tabs: ['alpha'], admin: true });
    await openItem(label, 'beta');
    expect((await until(dialog, label)).closest('.mobile-column')).toBeNull();
    await openFromOutside('gamma');
    expect([seen(), dialog(), !!column()]).toEqual(['gamma*', undefined, true]);
    await openItem('重命名', 'beta');   // 只盖着列表的不收
    await openFromOutside('alpha');
    expect([seen(), !!dialog()]).toEqual(['alpha*', true]);
    tearDown();
    setUp();
  }
  await open({ screen: PHONE });
});

describe('正填着东西时转屏', () => {
  /** 新建会话的表单，写了一半的目录 */
  const fill = async () => { await tap(button('新建')); await type(await until(form, '新建会话的表单'), '/work/half'); return form(); };

  test('竖着在列表里、在抽屉里填了一半，转成横着：还是那个表单，焦点也还在；填完了列表才站到左边去', async () => {
    for (const tabs of [[], ['alpha']]) {
      await open({ screen: IPAD_11_UPRIGHT, tabs });
      if (tabs.length) await menu();
      const field = await fill();
      await turn(IPAD_11);
      expect([form() === field, field.value, document.activeElement === field, column()]).toEqual([true, '/work/half', true, undefined]);
      await tap(button('取消'));
      expect([!!column(), form(), seen()]).toEqual([true, undefined, tabs.length ? 'alpha*' : '列表*']);
      tearDown();
      setUp();
    }
    await open({ screen: PHONE });
  });

  test('分着屏，在一半自己的列表里填了一半：转成竖着、另一半收起了都还是那个表单；填完了列表才站到左边去', async () => {
    for (const change of [() => turn(IPAD_11_UPRIGHT), () => stop('alpha'), () => tap(button('收起这一半', 'left'))]) {
      await open({ screen: IPAD_11, tabs: ['alpha'] });
      await tap(button('分屏'));
      expect([seen(), column()]).toEqual(['alpha | 列表*', undefined]);
      const field = await fill();
      await change();
      expect([form() === field, field.value, column()]).toEqual([true, '/work/half', undefined]);
      await turn(IPAD_11);
      expect([form() === field, field.value]).toEqual([true, '/work/half']);
      await tap(button('取消'));
      if (seen().includes('|')) await tap(button('收起这一半', 'left'));
      expect([!!column(), form()]).toEqual([true, undefined]);
      tearDown();
      setUp();
    }
    await open({ screen: PHONE });
  });

  test('打开以后转过一次屏，再在那一列里新建：表单好好地打开，转成竖着也还在', async () => {
    await open({ screen: IPAD_11_UPRIGHT, tabs: ['alpha'] });
    await turn(IPAD_11);
    const field = await fill();
    await turn(IPAD_11_UPRIGHT);
    expect([form() === field, field.value, !!column()]).toEqual([true, '/work/half', true]);
  });

  test('在左边那一列里填了一半，转成竖着：那一列先留着；会话起来了它就收起，新会话在眼前', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    const field = await fill();
    await turn(IPAD_11_UPRIGHT);
    expect([form() === field, field.value, !!column()]).toEqual([true, '/work/half', true]);
    await tap(button('在这里启动'));
    const name = await launched();
    expect([column(), seen()]).toEqual([undefined, `${name}*`]);
  });

  test('正改着名字也一样；窗口拖得只剩手机那么窄，就不等了', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await tap(row('beta').querySelector('[aria-label="会话操作"]'));
    await tap(await until(() => button('重命名'), '会话的 ⋯'));
    const field = await until(() => one('[role=dialog] input'), '改名的框');
    await type(field, 'half a name');
    await turn(IPAD_11_UPRIGHT);
    expect([one('[role=dialog] input') === field, field.value, !!column()]).toEqual([true, 'half a name', true]);
    await turn([834, 1210, 400, 'portrait-primary']);
    expect([column(), one('[role=dialog]'), seen()]).toEqual([undefined, undefined, 'alpha*']);
  });

  test('抽屉里正搜着：转过来还是那些结果，打开一个会话，列表才站到左边去，不带着搜的字', async () => {
    await open({ screen: IPAD_11_UPRIGHT, tabs: ['alpha'] });
    await menu();
    await type(one('input[type=search]'), 'gam');
    await turn(IPAD_11);
    expect([column(), all('.mobile-session-row').length]).toEqual([undefined, 1]);
    await tap(row('gamma').querySelector('.sess-name'));
    await settle(10);
    expect([!!column(), one('input[type=search]').value, seen()]).toEqual([true, '', 'gamma*']);
  });

  test('在那一列里搜着的字不拦着：转成竖着照样收起，转回来字还在', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await type(one('input[type=search]'), 'gam');
    await turn(IPAD_11_UPRIGHT);
    expect(column()).toBeUndefined();
    await turn(IPAD_11);
    expect(one('input[type=search]').value).toBe('gam');
  });
});

describe('收起来的那一列', () => {
  test('竖着拉开的抽屉，转成横着点 ☰ 是收起它，不是把那一列放出来', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await menu();
    await turn(IPAD_11_UPRIGHT);
    await menu();
    await turn(IPAD_11);
    expect(seen()).toBe('抽屉/alpha*');
    await menu();
    expect([seen(), column()]).toEqual(['alpha*', undefined]);
  });

  test('另一半的列表里正填着东西：点这一半的 ☰ 打开它自己的抽屉，那边填的还在', async () => {
    await open({ screen: IPAD_13, tabs: ['alpha'] });
    await menu();
    await tap(button('分屏'));
    await tap(button('新建', 'right'));
    const field = await until(form, '新建会话的表单');
    await type(field, '/work/half');
    await menu('left');
    expect([seen(), form() === field, field.value, column()]).toEqual(['抽屉/alpha* | 列表', true, '/work/half', undefined]);
  });
});

test('在列表里打着字时收起一半：接着打的字还在原处，不进剩下的那个会话', async () => {
  await open({ screen: IPAD_13, halves: ['alpha', 'beta'] });
  const field = inColumn('input[type=search]')[0];
  await type(field, 'ga');
  await tap(button('收起这一半', 'right'));
  await settle(30);
  expect([seen(), document.activeElement === field]).toEqual(['alpha*', true]);
});

describe('从那一列里新建会话', () => {
  const start = async () => { await tap(button('新建')); await until(() => one('input[name=cwd]'), '新建会话的表单'); await tap(button('在这里启动')); };

  test('它起来之前分了屏，列表让开了：再回来时表单已经收起，不会又启动一个', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await start();
    await tap(button('分屏'));
    const name = await launched();
    expect(seen()).toContain(name);
    await tap(button('收起这一半', 'right'));
    expect([!!column(), form()]).toEqual([true, undefined]);
  });

  test('它起来之前去用另一半了：放进开始时的那一半，不顶掉正在用的', async () => {
    await open({ screen: IPAD_13, halves: ['alpha', 'beta'] });
    await start();
    await tap(one('.mobile-header strong', 'right'));
    const name = await launched();
    expect(seen()).toBe(`${name} | beta*`);
  });

  test('有一半空着就放进去；那一半没画出来（竖着），就放在眼前这一半', async () => {
    await open({ screen: IPAD_13, tabs: ['alpha'] });
    await tap(button('分屏'));
    await tap(one('.mobile-header strong', 'left'));
    await start();
    const first = await launched();
    expect(seen()).toBe(`alpha* | ${first}`);
    await tap(button('收起这一半', 'right'));
    await tap(button('分屏'));
    await tap(one('.mobile-header strong', 'left'));
    await turn(IPAD_13_UPRIGHT);
    await start();
    const second = await launched();
    expect(seen()).toBe(`${second}*`);
  });

  test('文件夹上的 + 开的对话框归当前那一半：那一半在外面打开了会话，它就收起', async () => {
    await open({ screen: IPAD_13, halves: ['alpha', 'beta'] });
    await tap(inColumn('[aria-label="在这里新建会话"]')[0]);
    const dialog = () => one('[role="dialog"]');
    await until(dialog, '新建会话的对话框');
    await openFromOutside('beta');
    expect([!!dialog(), seen()]).toEqual([true, 'alpha | beta*']);
    await openFromOutside('alpha');
    expect([dialog(), seen()]).toEqual([undefined, 'alpha* | beta']);
  });
});

test('让开的时候，在别的列表里收起了一个文件夹：回来时它也是收起的，再收起别的不会把它打开', async () => {
  await open({ screen: IPAD_11, tabs: ['alpha'] });
  const expanded = () => one('[data-folder-id="site"] button').getAttribute('aria-expanded');
  expect(expanded()).toBe('true');
  await tap(button('分屏'));
  await tap(all('[data-folder-id="site"] button', 'right')[0]);
  await tap(button('收起这一半', 'right'));
  expect([!!column(), expanded()]).toEqual([true, 'false']);
});

test('竖着从抽屉打开的项目文档，转成横着再转回来：返回先关掉文档，再关掉项目页，露出终端', async () => {
  await open({ screen: IPAD_11_UPRIGHT, tabs: ['alpha'] });
  await menu();
  await tap(all('[data-folder-id="site"] button')[1]);
  await openPlan();
  await turn(IPAD_11);
  await turn(IPAD_11_UPRIGHT);
  await back();
  expect([one('.folder-document-header'), seen()]).toEqual([undefined, '项目页/alpha*']);
  await back();
  expect([seen(), await back()]).toEqual(['alpha*', false]);
});

test('13 寸竖着，另一半里盖着同一个项目：在列表里点它，盖住眼前这一半，关掉还是眼前的会话', async () => {
  await open({ screen: IPAD_13, halves: ['alpha', 'beta'], active: 'b' });
  await openProject();
  await tap(one('.mobile-header strong', 'left'));
  await turn(IPAD_13_UPRIGHT);
  await openProject();
  expect(seen()).toBe('项目页/alpha*');
  await back();
  expect(seen()).toBe('alpha*');
});

test('竖着是抽屉，转成横着站出来，再转回去抽屉是关着的', async () => {
  await open({ screen: IPAD_11_UPRIGHT, tabs: ['alpha'] });
  await menu();
  expect([column(), seen()]).toEqual([undefined, '抽屉/alpha*']);
  await turn(IPAD_11);
  expect([!!column(), seen()]).toEqual([true, 'alpha*']);
  expect(await back()).toBe(false);
  await turn(IPAD_11_UPRIGHT);
  expect([column(), seen()]).toEqual([undefined, 'alpha*']);
});

test('谁在等，顶栏照样说：列表里正搜着别的、往下滚了，「需要你」就看不见', async () => {
  await open({ screen: IPAD_11, tabs: ['alpha'] });
  await until(() => button('文档'), '「文档」');
  await type(one('input[type=search]'), 'gam');
  await say({ beta: 'question' });
  await tap(one('.tablet-header-waiting'));
  await settle(10);
  expect(seen()).toBe('beta*');
});

test('开着的会话在别处停了，右边又说那一句；手机上没有这一列', async () => {
  await open({ screen: IPAD_11, tabs: ['alpha'] });
  await stop('alpha');
  expect([!!column(), !!one('.mobile-empty')]).toEqual([true, true]);
  tearDown();
  setUp();
  await open({ screen: PHONE, tabs: ['alpha'] });
  expect([column(), one('.mobile-column')]).toEqual([undefined, undefined]);
});
