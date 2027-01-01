// 平板接着键盘（src/mobile/TabletKeys.tsx，docs/split-view.md）：换会话的键、Esc、打的字归谁。
// 真按键、焦点、开着对话框时的样子在真浏览器里看：tests/tablet-keyboard-browser.test.mts。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { LazyDialog } from '../src/LazyPanel.jsx';
import { lazyPanel } from '../src/lazy-chunk.js';
import { all, button, emit, finger, IPAD_11, IPAD_13, launched, one, open, openItem, openList, openMenu, openProject, PHONE, say, seen, setUp, settle, SIDEWAYS, stop, tap, tearDown, turn, type, until, UPRIGHT, ws } from './support/tablet';

/** 按一个键：keydown；没人拦下、按的是字，就进这时得到焦点的输入框（jsdom 不会自己放进去）；松开。held：还按着 */
async function press(key, { held, ...init } = {}) {
  const fire = type => {
    const e = new KeyboardEvent(type, { key, code: key.length > 1 ? key : `Key${key.toUpperCase()}`, bubbles: true, cancelable: true, ...init });
    document.activeElement.dispatchEvent(e);
    return e;
  };
  if (!document.activeElement.getClientRects().length) await leave();   // 没画出来的框，浏览器会把焦点从它那儿拿走，jsdom 不会
  await act(async () => {
    const field = fire('keydown').defaultPrevented || key.length > 1 || init.altKey ? null : document.activeElement;
    if (!field?.matches('input, textarea') || field.readOnly) return;
    const at = field.selectionStart, value = field.value.slice(0, at) + key + field.value.slice(field.selectionEnd);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value);
    field.setSelectionRange(at + 1, at + 1);
    field.dispatchEvent(new window.InputEvent('input', { bubbles: true, data: key, inputType: 'insertText' }));
  });
  if (!held) await act(async () => { fire('keyup'); });
  await settle(10);
}
const write = async text => { for (const key of text) await press(key); };
const leave = () => act(async () => { document.activeElement.blur(); });
const nextWaiting = init => press('∆', { code: 'KeyJ', altKey: true, ...init }), walk = (key, init) => press(key, { altKey: true, shiftKey: true, ...init });
const search = () => press('k', { ctrlKey: true });
/** 一个会话的终端输入框里有什么；发给了哪些程序什么 */
const box = side => one('[data-terminal-composer]', side), sent = () => ws().sent.filter(({ type }) => type === 'terminal_input').map(({ sessionId, data }) => `${sessionId} ${atob(data)}`);
/** 顶栏上的项目名：项目页开在会话旁边（竖着时盖着它） */
async function projectBeside(...todos) {
  await emit({ type: 'project_folders', folders: [{ id: 'site', name: 'Site', parentId: null, panel: { todos: todos.map((text, i) => ({ id: `${i}`, text, createdAt: i + 1, completedAt: null })), documents: [] } }] });
  await tap(one('.tablet-header-project'));
  await until(() => one('[data-project-page] .project-page'), '项目页');
}
const onPage = label => until(() => all('[data-project-page] button').find(el => (el.getAttribute('aria-label') ?? el.textContent).startsWith(label)), label);
/** 手指点了以后，光标还留在原来那个框里：挪一下光标，按底下那排键，滑一滑终端 */
const touchAndStay = async el => { const at = document.activeElement; await tap(el); expect(document.activeElement).toBe(at); await settle(120); };
/** 鼠标、触控板点一下。没人拦下按下去那一下，焦点就到点的东西上，点的不是按钮、输入框就谁都没有（jsdom 不会自己挪） */
const click = async el => {
  const at = { bubbles: true, cancelable: true, button: 0, clientX: 5, clientY: 5 };
  await act(async () => { el.dispatchEvent(new window.PointerEvent('pointerdown', { ...at, pointerType: 'mouse', isPrimary: true })); });
  await act(async () => {
    if (!el.dispatchEvent(new window.MouseEvent('mousedown', at))) return;
    const target = el.closest('button, input, textarea, select, a[href], [tabindex]');
    if (target) target.focus(); else document.activeElement.blur();
  });
  await act(async () => {
    el.dispatchEvent(new window.PointerEvent('pointerup', { ...at, pointerType: 'mouse', isPrimary: true }));
    el.dispatchEvent(new window.MouseEvent('mouseup', at));
    el.dispatchEvent(new window.MouseEvent('click', at));
  });
  await settle();
};
const screenOf = side => one('.mobile-terminal .xterm-screen', side);
const newSession = async () => { await tap(button('新建')); return until(() => one('.mobile-session-list form input:not([type=checkbox]):not([type=radio])'), '新建会话的表单'); };
/** 过了这么多毫秒 */
const later = ms => { const now = performance.now(); vi.spyOn(performance, 'now').mockImplementation(() => now + ms); };
/** 光标在哪个输入框里：哪一半的终端输入框，或者会话搜索 */
const caret = () => {
  const at = document.activeElement;
  return at.matches('[data-session-search]') ? `搜索「${at.value}」` : at.matches('[data-terminal-composer]') ? `${at.closest('[data-side]')?.dataset.side ?? ''}输入框「${at.value}」` : at === document.body ? null : at.tagName;
};

// jsdom 没有排版：没有 scrollIntoView，也说不出一个框画没画出来。停用的框它也给焦点，浏览器不给
const { getClientRects } = Element.prototype, { focus } = HTMLElement.prototype;
beforeEach(() => {
  setUp();
  Element.prototype.scrollIntoView = () => {};
  Element.prototype.getClientRects = function () { return this.isConnected && !this.closest('[style*="display: none"]') ? [{}] : []; };
  HTMLElement.prototype.focus = function (...options) { if (!this.disabled) focus.apply(this, options); };
});
afterEach(() => {
  tearDown();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete Element.prototype.scrollIntoView;
  Element.prototype.getClientRects = getClientRects;
  HTMLElement.prototype.focus = focus;
});

describe('换会话', () => {
  test('Alt+J 去下一个等你的会话，光标在它的输入框里；没有等你的就什么都不做', async () => {
    await open({ tabs: ['alpha'] });
    await nextWaiting();
    expect([seen(), caret()]).toEqual(['alpha*', null]);
    await say({ beta: 'question', gamma: 'permission' });
    await nextWaiting();
    expect([seen(), caret()]).toEqual(['gamma*', '输入框「」']);   // 等批准的排在提问的前面
    await nextWaiting();
    expect(seen()).toBe('beta*');
  });

  test('分着屏时换的是当前那一半，只换一个；已经在另一半里的，那一半变成当前的', async () => {
    await open({ sessions: ['alpha', 'beta', 'gamma', 'delta'], halves: ['alpha', 'beta'], active: 'b' });
    await walk('ArrowDown');
    expect([seen(), caret()]).toEqual(['alpha | gamma*', 'right输入框「」']);
    await walk('ArrowUp');
    await walk('ArrowUp');
    expect([seen(), caret()]).toEqual(['alpha* | beta', 'left输入框「」']);
  });

  test('左边站着会话列表：照列表里的顺序，没打开过的也算；「需要你」里的是重复的，不算', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await say({ beta: 'question' });
    const names = [...document.querySelectorAll('.mobile-column .mobile-session-row')].map(row => row.dataset.row);
    expect(names.filter(name => name.startsWith('! '))).toEqual(['! workbox::beta']);
    const order = names.filter(name => !name.startsWith('! ')).map(name => name.split('::')[1]), at = order.indexOf('alpha');
    await walk(order[at + 1] ? 'ArrowDown' : 'ArrowUp');
    expect([seen(), caret()]).toEqual([`${order[at + 1] ?? order[at - 1]}*`, '输入框「」']);
  });

  test('在列表里第一个会话上再往上：停在那儿，不跳到「需要你」里的', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await say({ beta: 'question' });
    const first = () => [...document.querySelectorAll('.mobile-column .mobile-session-row')].map(row => row.dataset.row).find(name => !name.startsWith('! ')).split('::')[1];
    for (let i = 0; i < 4; i++) await walk('ArrowUp');
    expect(seen()).toBe(`${first()}*`);
    await walk('ArrowUp');
    expect(seen()).toBe(`${first()}*`);
  });

  test('等你的就是眼前这个，只是被用量、会话列表盖着：Alt+J 让它露出来', async () => {
    const covers = { 用量: async () => { await openMenu(); await tap(button('用量')); await until(() => one('.mobile-usage'), '用量'); }, 会话列表: () => openList() };
    for (const [name, cover] of Object.entries(covers)) {
      await open({ tabs: ['alpha'] });
      await cover();
      await leave();
      await say({ alpha: 'permission' });
      await nextWaiting();
      expect([seen(), !!one('.mobile-usage'), caret()], name).toEqual(['alpha*', false, '输入框「」']);
      tearDown();
      setUp();
    }
    await open();   // afterEach 要收起一个
  });

  test('安卓把右边的 Alt 报成 AltGraph：也算 Alt', async () => {
    await open({ tabs: ['alpha', 'beta'] });
    await say({ gamma: 'permission' });
    const right = { altKey: false, modifierAltGraph: true };
    await press('j', right);
    expect([seen(), caret()]).toEqual(['gamma*', '输入框「」']);
    await walk('ArrowUp', right);
    expect([seen(), sent()]).toEqual(['beta*', []]);
  });
});

describe('会话列表', () => {
  test('抽屉开着时 Esc 收起它，光标进输入框。正填着新建会话的表单时先离开那一格，填的还在', async () => {
    await open({ tabs: ['alpha'] });
    await openList();
    await tap(button('新建'));
    const field = await until(() => one('.mobile-session-list input:not([data-session-search]):not([type=checkbox]):not([type=radio])'), '新建会话的表单');
    await type(field, '/work/new');
    await press('Escape');
    expect([seen(), caret(), field.isConnected && field.value]).toEqual(['抽屉/alpha*', null, '/work/new']);
    await act(async () => { one('.mobile-session-list form button').focus(); });   // 焦点在表单的按钮、下拉框上时也一样
    await press('Escape');
    expect([seen(), caret(), field.isConnected && field.value]).toEqual(['抽屉/alpha*', null, '/work/new']);
    await press('Escape');
    expect([seen(), caret()]).toEqual(['alpha*', '输入框「」']);
  });

  test('新建会话的表单写了一半：换会话的键不收起它；从表单去搜索，Esc 先只离开搜索框', async () => {
    await open({ tabs: ['alpha', 'beta'] });
    await openList();
    let field = await newSession();
    await walk('ArrowDown');   // 写着目录，可是没人动过它
    expect(seen()).toBe('beta*');
    await walk('ArrowUp');
    await leave();
    await openList();
    field = await newSession();
    await act(async () => { field.focus(); });
    await write('x');
    const path = field.value;
    await say({ gamma: 'permission' });
    await leave();
    for (const key of [nextWaiting, () => walk('ArrowDown')]) {
      await key();
      expect([seen(), field.isConnected && field.value]).toEqual(['抽屉/alpha*', path]);
    }
    await act(async () => { field.focus(); });
    await search();
    expect(caret()).toBe('搜索「」');
    await press('Escape');
    expect([seen(), caret(), field.isConnected && field.value]).toEqual(['抽屉/alpha*', null, path]);
    await press('Escape');
    expect([seen(), caret()]).toEqual(['alpha*', '输入框「」']);
  });

  test('在结果里往下走再回车：打开的是走到的那个', async () => {
    await open({ screen: IPAD_11, sessions: ['alpha', 'lsp-one', 'lsp-two'], tabs: ['alpha'] });
    await search();
    await write('lsp');
    const names = all('.mobile-column .mobile-session-row').map(row => row.dataset.row.split('::')[1]);
    expect(names.toSorted()).toEqual(['lsp-one', 'lsp-two']);
    await press('ArrowDown');
    await press('ArrowDown');
    await press('Enter');
    expect([seen(), caret(), sent()]).toEqual([`${names[1]}*`, '输入框「」', []]);
  });

  test('回车打开会话之后还按着，或者连按了两下：不发给程序，隔一会儿再按才是给它的', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await say({ beta: 'permission' });
    await search();
    await write('bet');
    for (let i = 0; i < 3; i++) await press('Enter', { held: true });
    expect([seen(), caret(), sent()]).toEqual(['beta*', '输入框「」', []]);
    await press('Enter');   // 松开了
    await press('Enter');   // 又按一下：还没来得及看见打开的是谁
    expect(sent()).toEqual([]);
    later(600);
    await press('Enter');
    expect(sent()).toEqual(['beta \r']);
  });

  test('连按两下 Esc：第一下收起了抽屉，第二下不停下 agent', async () => {
    await open({ tabs: ['alpha'] });
    await openList();
    await press('Escape');
    await press('Escape');
    expect([seen(), caret(), sent()]).toEqual(['alpha*', '输入框「」', []]);
    later(600);
    await press('Escape');
    expect(sent()).toEqual(['alpha \x1b']);
  });

  test('抽屉里按住 Esc：收起它就停，agent 照常跑', async () => {
    await open({ tabs: ['alpha'] });
    await openList();
    for (let i = 0; i < 3; i++) await press('Escape', { held: true });
    expect([seen(), caret(), sent()]).toEqual(['alpha*', '输入框「」', []]);
    // 「松开」没告诉这里：隔了一秒再按的是新的一下；写着是重复的，隔多久都不是
    const now = performance.now();
    vi.spyOn(performance, 'now').mockReturnValue(now + 1500);
    await press('Escape', { held: true, repeat: true });
    expect(sent()).toEqual([]);
    vi.spyOn(performance, 'now').mockReturnValue(now + 3000);
    await press('Escape');
    vi.restoreAllMocks();
    expect(sent()).toEqual(['alpha \x1b']);
  });

  test('搜索键：列表被一页盖着就让那一页收起来，光标在看得见的搜索框里', async () => {
    await open({ tabs: [] });
    await openProject();
    expect(seen()).toBe('项目页/*');
    await search();
    expect([seen(), caret()]).toEqual(['列表*', '搜索「」']);
  });

  test('搜索键：竖过来只看得见文档自己占的那一半时，列表盖在旁边那个会话上，文档留着', async () => {
    await open({ tabs: ['alpha'] });
    await tap(button('文档'));
    await until(() => one('[data-session-show]'), '文档页');
    expect(seen()).toBe('alpha | 文档/*');
    await turn(UPRIGHT);
    expect(seen()).toBe('文档/*');
    await search();
    expect([seen(), caret()]).toEqual(['抽屉/alpha*', '搜索「」']);
    await press('Escape');
    expect([seen(), caret()]).toEqual(['alpha*', '输入框「」']);
    await turn(SIDEWAYS);
    expect(seen()).toBe('alpha* | 文档/');
  });

  test('搜索键：盖着终端的那一页里有写了一半的字，就不收起它', async () => {
    await open({ screen: UPRIGHT, tabs: ['alpha'] });
    await projectBeside('买牛奶');
    await tap(await onPage('待办'));
    const todo = one('textarea.project-todo-edit');
    await act(async () => { todo.focus(); todo.setSelectionRange(3, 3); });
    await write('两盒');
    await search();
    expect([seen(), document.activeElement === todo, todo.value]).toEqual(['项目页/alpha*', true, '买牛奶两盒']);
    await act(async () => { one('[data-project-page] input[type=checkbox]').focus(); });   // 离开那一格就存好了。勾选框不是写字的地方
    await search();
    expect([seen(), caret()]).toEqual(['抽屉/alpha*', '搜索「」']);
  });

  test('要收起的那一页里有写了一半的字：光标不在里面也不收起它，用哪个键都一样', async () => {
    const keys = { 搜索: search, 下一个等你的: nextWaiting, 换会话: () => walk('ArrowDown') };
    for (const [name, key] of Object.entries(keys)) {
      await open({ screen: UPRIGHT, tabs: ['alpha', 'beta'] });
      await say({ gamma: 'permission' });
      await projectBeside('买牛奶');
      await tap(await onPage('添加'));
      await write('买面包和');
      await leave();
      await key();
      expect([seen(), one('.pp-add textarea')?.value], name).toEqual(['项目页/alpha*', '买面包和']);
      tearDown();
      setUp();
    }
    // 右边盖着 beta 的那一页里写了一半：从左边换到 beta，不收起它；换到别的会话不碍它
    await open({ sessions: ['alpha', 'beta', 'gamma'], halves: ['alpha', 'beta'], active: 'b' });
    await tap(button('项目', 'right'));
    await until(() => one('[data-project-page] .project-page'), '项目页');
    await tap(await onPage('添加'));
    await write('买面包和');
    await tap(one('.mobile-terminal', 'left'));
    await settle(120);
    await walk('ArrowDown');
    expect([seen(), one('.pp-add textarea')?.value]).toEqual(['alpha* | 项目页/beta', '买面包和']);
    await say({ gamma: 'permission' });
    await nextWaiting();
    expect([seen(), one('.pp-add textarea')?.value]).toEqual(['gamma* | 项目页/beta', '买面包和']);
  });

  test('另一半空着：打开的会话放进那里，当前这一半盖着的那页里写了一半也不碍它；那边的表单写了一半就碍', async () => {
    await open({ tabs: ['alpha'] });
    await tap(button('分屏'));
    await say({ gamma: 'permission' });
    await tap(one('.tablet-header-project', 'left'));
    await until(() => one('[data-project-page] .project-page'), '项目页');
    await tap(await onPage('添加'));
    await write('买面包和');
    await leave();
    await nextWaiting();
    expect([seen(), one('.pp-add textarea')?.value]).toEqual(['项目页/alpha | gamma*', '买面包和']);
    tearDown();
    setUp();
    await open({ tabs: ['alpha'] });
    await tap(button('分屏'));
    await say({ gamma: 'permission' });
    await tap(button('新建', 'right'));
    const field = await until(() => one('.mobile-session-list form input:not([type=checkbox]):not([type=radio])', 'right'), '新建会话的表单');
    await act(async () => { field.focus(); });
    await write('x');
    await tap(one('.mobile-terminal', 'left'));
    await settle(120);
    await nextWaiting();
    expect([seen(), field.isConnected && field.value.at(-1)]).toEqual(['alpha* | 列表', 'x']);
  });

  test('输入框里有光标时拉出抽屉：键盘不留在它下面，Esc 收起的是抽屉，不发给程序', async () => {
    await open({ tabs: ['alpha'] });
    await press('h');
    expect(caret()).toBe('输入框「h」');
    await openList();
    expect([seen(), caret()]).toEqual(['抽屉/alpha*', null]);
  });
});

describe('打的字', () => {
  test('眼前没有终端时不进任何会话：开着抽屉、用量', async () => {
    await open({ tabs: ['alpha'] });
    await openList();
    await press('h');
    await press('Escape');
    await openMenu();
    await tap(button('用量'));
    await until(() => one('.mobile-usage'), '用量');
    document.activeElement.blur();
    await press('h');
    expect(caret()).toBe(null);
    expect(document.querySelector('[data-terminal-composer]').value).toBe('');
  });

  test('问着要不要停掉一个会话时：打的字、换会话的键都不动它后面的', async () => {
    await open({ screen: IPAD_11, tabs: ['alpha'] });
    await say({ gamma: 'permission' });
    await openItem('停止会话', 'beta');
    await until(() => one('[role=alertdialog]'), '确认框');
    await write('y');
    await nextWaiting();
    await walk('ArrowDown');
    await search();
    expect([seen(), one('[role=alertdialog]') !== undefined, caret(), box().value]).toEqual(['alpha*', true, 'BUTTON', '']);
  });

  test('弹窗的内容还没拉到，它已经盖在上面：打的字、换会话的键不动它后面的', async () => {
    await open({ screen: IPAD_11, sessions: ['alpha', 'beta'], tabs: ['alpha'] });
    const Never = lazyPanel(() => new Promise(() => {})), root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => { root.render(<LazyDialog dialog={Never} onClose={() => {}} />); });
    await write('y');
    await walk('ArrowDown');
    expect([seen(), caret(), box().value]).toEqual(['alpha*', 'BUTTON', '']);
    await act(async () => { root.unmount(); });
    await write('y');
    expect(caret()).toBe('输入框「y」');
  });

  test('一半里开着菜单时不进任何会话；竖过来、那一半没画出来，就照常', async () => {
    await open({ halves: ['alpha', 'beta'], active: 'b' });
    await openMenu('right');
    document.activeElement.blur();
    await press('h');
    expect(caret()).toBe(null);
    const alpha = one('.mobile-terminal', 'left');
    await finger(alpha, 'pointerdown');
    await finger(alpha, 'pointerup');
    await turn(UPRIGHT);
    expect(seen()).toBe('alpha*');
    await press('h');
    expect(caret()).toBe('输入框「h」');
  });

  test('会话搜索里还有光标就去点终端：接着打的字进它，回车不打开搜到的', async () => {
    await open({ screen: IPAD_11, sessions: ['alpha', 'beta', 'my-lsp'], tabs: ['alpha'] });
    await search();
    await act(async () => { screenOf().dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 2 })); });
    expect(caret()).toBe('搜索「」');   // 右键是开菜单的
    await click(screenOf());   // 触控板
    expect(caret()).toBe('输入框「」');
    await write('ls');
    await press('Enter');
    expect([seen(), caret(), sent()]).toEqual(['alpha*', '输入框「」', ['alpha ls', 'alpha \r']]);
    await leave();
    await search();
    await tap(screenOf());   // 手指：这一下不能把软键盘带出来，字还是进它
    expect(caret()).toBe(null);
    await write('ls');
    expect([seen(), caret()]).toEqual(['alpha*', '输入框「ls」']);
    // 手指滑的、软键盘正开着的：光标留在搜索里
    await leave();
    await search();
    await finger(screenOf(), 'pointerdown');
    await act(async () => { screenOf().dispatchEvent(new window.PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', clientX: 5, clientY: 90 })); });
    expect(caret()).toBe('搜索「」');
    document.documentElement.toggleAttribute('data-keyboard', true);
    await tap(screenOf());
    expect(caret()).toBe('搜索「」');
    document.documentElement.toggleAttribute('data-keyboard', false);
  });

  test('左右两半，会话搜索里有光标：点哪一半的终端，接着打的字就进哪一半', async () => {
    await open({ screen: IPAD_13, sessions: ['alpha', 'beta', 'my-lsp'], halves: ['alpha', 'beta'], active: 'b' });
    await search();
    await click(screenOf('left'));
    expect([seen(), caret()]).toEqual(['alpha* | beta', 'left输入框「」']);
    await leave();
    await search();
    expect(caret()).toBe('搜索「」');
    await tap(screenOf('right'));
    await write('l');
    expect([seen(), caret()]).toEqual(['alpha | beta*', 'right输入框「l」']);
  });

  test('点过的按钮还占着焦点（安卓）：点一下终端就放开，回车不再按它。光标在输入框里的留在原处', async () => {
    await open({ tabs: ['alpha', 'beta'] });
    await act(async () => { button('文档').focus(); });
    await click(screenOf());
    expect(document.activeElement).toBe(document.body);
    await write('h');
    for (const press of [click, tap]) {
      await press(screenOf());
      expect(caret()).toBe('输入框「h」');
    }
  });

  test('输入框里还选着字、光标已经不在里面：接在后面，选着的字还在', async () => {
    await open({ tabs: ['alpha'] });
    await write('留着这一句');
    box().setSelectionRange(0, 5);
    await leave();
    await press('x');
    expect(caret()).toBe('输入框「留着这一句x」');
  });

  test('在项目页上接连写两条待办：第二条不进旁边的会话，正在存、存好收起来了都一样；点一下终端才进', async () => {
    const asked = [];
    const answer = () => act(async () => { asked.at(-1)({ ok: true, status: 200, json: async () => ({}) }); });
    await open({ tabs: ['alpha'] });
    await projectBeside();
    vi.stubGlobal('fetch', () => new Promise(resolve => { asked.push(resolve); }));
    await tap(await onPage('添加'));
    await write('牛奶');
    await press('Enter');
    await write('面');
    await answer();
    await until(() => !one('.pp-add textarea'), '添加的那一行收起来');
    await write('包');
    await press('Enter');
    expect([box().value, sent(), asked.length]).toEqual(['', [], 1]);
    await finger(one('.mobile-terminal'), 'pointerdown');
    await finger(one('.mobile-terminal'), 'pointerup');
    await write('好');
    expect(caret()).toBe('left输入框「好」');
  });

  test('正往里打字的会话在别处停掉了：剩下的字和回车不进另一个会话，中间点过那个框、滑过终端也一样', async () => {
    for (const where of [{ tabs: ['alpha', 'beta'] }, { halves: ['beta', 'alpha'], active: 'b' }]) for (const touched of [null, '[data-terminal-composer]', '.mobile-terminal-screen']) {
      await open(where);
      await say({ beta: 'permission' });
      await write('继');
      expect(caret()).toMatch(/输入框「继」$/);
      if (touched) await touchAndStay(one(touched, where.halves && 'right'));
      await stop('alpha');
      await write('续');
      await press('Enter');
      expect([seen(), box().value, sent()]).toEqual(['beta*', '', []]);
      tearDown();
      setUp();
    }
    await open();
  });

  test('新建的会话起来了，人这时正给别的会话打字：剩下的字和回车不进新的；没在打字就照常进它', async () => {
    for (const typing of [true, false]) {
      await open({ screen: IPAD_11, tabs: ['alpha'] });
      await tap(button('新建'));
      await until(() => one('input[name=cwd]'), '新建会话的表单');
      await tap(button('在这里启动'));
      if (typing) {
        await tap(one('.mobile-terminal'));
        await write('先别删');
      }
      const name = await launched();
      expect(seen()).toBe(`${name}*`);
      await write('x');
      await press('Enter');
      expect([box().value, sent()]).toEqual(['', typing ? [] : [`${name} x`, `${name} \r`]]);
      tearDown();
      setUp();
    }
    await open();
  });

  test('分着屏，写到一半用 Tab 走到了另一半的按钮上：接着打的字不进那边的会话', async () => {
    await open({ halves: ['alpha', 'beta'] });
    await write('h');
    await act(async () => { button('更多', 'right').focus(); });
    expect(seen()).toBe('alpha | beta*');
    await write('i');
    expect([box('left').value, box('right').value, sent()]).toEqual(['h', '', []]);
  });

  test('分着屏，文档盖在自己的会话上面：打的字不进旁边那个会话', async () => {
    await open({ halves: ['alpha', 'beta'] });
    await write('请修');
    await tap(button('文档', 'left'));
    await until(() => one('[data-session-show]', 'left'), '文档页');
    await leave();
    await write('第二处');
    await press('Enter');
    expect([seen(), caret(), box('right').value, sent()]).toEqual(['文档/alpha* | beta', null, '', []]);
  });

  test('项目页上开着一层时，打的字不进旁边的会话，换会话的键也不动它', async () => {
    await open({ tabs: ['alpha'] });
    await say({ beta: 'question' });
    await projectBeside('买牛奶');
    await tap(await onPage('待办'));
    await tap(await onPage('交给'));
    const layer = await until(() => one('.pp-layer'), '交给会话');
    for (const where of ['那一层里', '哪儿都不在']) {
      await write('x');
      await nextWaiting();
      expect([seen(), layer.isConnected, box().value], where).toEqual(['alpha | 项目页/*', true, '']);
      await leave();
    }
    await finger(one('.mobile-terminal'), 'pointerdown');   // 去用左边了
    await finger(one('.mobile-terminal'), 'pointerup');
    await write('x');
    expect(caret()).toBe('left输入框「x」');
  });

  test('从项目页的「全部文档」那一层里打开了一篇：那一层还在被盖住的项目页里开着，不碍打的字和换会话的键', async () => {
    vi.stubGlobal('fetch', async url => ({ ok: true, status: 200, json: async () => url.endsWith('/page') ? { roots: [{ id: 'r', machineId: 'workbox', path: '/work/site' }], docs: [], hidden: [] } : {} }));
    await open({ tabs: ['alpha', 'beta'] });
    await emit({ type: 'whoami', role: 'user', username: 'alice', features: ['show/1', 'project-page/1', 'project-docs/1'] });
    await projectBeside();
    const list = async () => {
      const { requestId } = await until(() => ws().sent.findLast(({ type }) => type === 'list_project_docs'), '要文档清单');
      await emit({ type: 'project_docs', requestId, root: '/work/site', git: false, hash: 'h', capsHit: [], limits: {}, docs: Array.from({ length: 8 }, (_, i) => ({ path: `doc${i}.md`, kind: 'md', group: 'docs', mtime: 1000 + i, title: `Doc ${i}` })) });
    };
    await list();
    await tap(await onPage('全部'));
    await until(() => one('.pp-layer'), '那一层');
    await list();
    await tap(await until(() => all('.pp-layer button').find(el => el.textContent.includes('Doc 3')), '那一层里的文档'));
    await until(() => one('.folder-doc-viewer'), '文档');
    await leave();
    await write('x');
    expect(caret()).toBe('left输入框「x」');
    await walk('ArrowDown');
    expect(seen()).toBe('beta* | 项目页/');
  });

  test('勾过待办再去点终端：软键盘不自己弹出来', async () => {
    await open({ tabs: ['alpha'] });
    await projectBeside('买牛奶');
    await tap(await onPage('待办'));
    await act(async () => { one('[data-project-page] input[type=checkbox]').focus(); });   // Android 上点过的勾选框留着焦点
    await finger(one('.mobile-terminal'), 'pointerdown');
    await finger(one('.mobile-terminal'), 'pointerup');
    await settle(10);
    expect([seen(), caret()]).toEqual(['alpha* | 项目页/', null]);
    await write('x');
    expect(caret()).toBe('left输入框「x」');
  });

  test('另一半里开着菜单，不碍这一半', async () => {
    await open({ halves: ['alpha', 'beta'], active: 'b' });
    await openMenu('left');
    await finger(one('.mobile-terminal', 'right'), 'pointerdown');
    await finger(one('.mobile-terminal', 'right'), 'pointerup');
    await leave();
    await write('好');
    expect(caret()).toBe('right输入框「好」');
  });

  test('正挑着会话时不进旁边那一半的会话', async () => {
    await open({ halves: ['alpha', 'beta'], active: 'b' });
    await openList('right');
    await press('h');
    expect([caret(), box('left').value]).toEqual([null, '']);
  });

  test('手机上没有这些', async () => {
    await open({ screen: PHONE, tabs: ['alpha'] });
    await press('h');
    await nextWaiting();
    expect(caret()).toBe(null);
  });
});
