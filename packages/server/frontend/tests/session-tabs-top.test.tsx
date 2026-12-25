// 「会话标签位置」：App → Dashboard → 侧栏 / 设置 / 终端上方的标签条，全是真组件，替身只有宿主 API。
// 拖动、滚动、焦点进终端这些要真布局的，在 tests/session-tabs-browser.test.mts 里用真 Chrome 测。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/App.jsx';
import { loadTabsPosition } from '../src/machine-prefs.js';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { openSettings, settingOption } from './support/settings';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let restoreHost: () => void;
const origWidth = window.innerWidth;

const S = (sessionId: string, extra: object = {}) => ({ sessionId, cwd: `/work/${sessionId}`, tool: 'claude', agent: 'claude', owner: 'alice', ...extra });
const saved = (...tabs: [string, string][]) => localStorage.setItem('openTerminals',
  JSON.stringify(tabs.map(([machineId, sessionId]) => ({ machineId, sessionId, cwd: `/work/${sessionId}`, command: ['claude'] }))));

beforeEach(() => {
  window.innerWidth = 1280;
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('token', 'ticket');
  localStorage.setItem('sidebar-collapsed', 'false');
  saved(['workbox', 'one'], ['workbox', 'two'], ['workbox', 'three']);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  restoreHost = installDashboardHost();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
  window.innerWidth = origWidth;
});

const ws = () => must(FakeWebSocket.instances.at(-1), 'WebSocket');
const settled = () => act(() => vi.dynamicImportSettled());
const emit = (...messages: object[]) => act(async () => { for (const message of messages) ws().emit(message); });
async function boot(sessions = [S('one'), S('two'), S('three')], role = 'user') {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await emit({ type: 'whoami', role, username: 'alice' }, { type: 'machine_list', machines: [{ machineId: 'workbox' }] },
    { type: 'active_sessions', machineId: 'workbox', sessions });
  await settled();
}
const fire = async (el: Element, event: Event) => { await act(async () => { el.dispatchEvent(event); }); await settled(); };
const click = (el: Element) => fire(el, new MouseEvent('click', { bubbles: true, cancelable: true }));
const key = (el: Element, name: string) => fire(el, new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
const strip = () => host.querySelector('[data-session-tabs]');
const tabs = () => $$(host, '[data-session-tabs] [role=tab]');
const names = () => tabs().map(tab => $(tab, '.session-tab-name').textContent);
const tab = (name: string) => must(tabs().find(el => $(el, '.session-tab-name').textContent === name), `标签 ${name}`);
const selected = () => $$(host, '[data-session-tabs] [aria-selected=true] .session-tab-name').map(el => el.textContent);
const heading = () => host.querySelector('[data-terminal-heading] strong')?.textContent;
const rows = () => $$(host, '.sess-item').length;
const menuLabels = () => $$(document, '[role=menu] [role^=menuitem]').map(el => el.textContent);
const pick = (label: string) => click(must($$(document, '[role=menu] [role^=menuitem]').find(el => el.textContent === label), `菜单项 ${label}`));
const rightClick = (el: Element) => fire(el, new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
const openIds = () => JSON.parse(localStorage.getItem('openTerminals')!).map((t: { sessionId: string }) => t.sessionId);
async function toTop() {
  const settings = await openSettings(host, '外观');
  await click(settingOption(settings, 'session-tabs', 'top'));
  await click(must($$(settings, 'button').find(b => b.textContent === '关闭'), '关闭'));
}

describe('选在哪里', () => {
  test('默认左侧，没有标签条；存了认不出的值也按左侧', async () => {
    expect(loadTabsPosition()).toBe('left');
    localStorage.setItem('sessionTabsPosition', 'bottom');
    expect(loadTabsPosition()).toBe('left');
    await boot();
    expect(strip()).toBeNull();
    expect(rows()).toBe(3);
  });

  test('放到顶部就收起侧栏；之后自己展开的留着，刷新也不收；标签条的菜单放回左侧', async () => {
    await boot();
    await toTop();
    expect(localStorage.getItem('sessionTabsPosition')).toBe('top');
    expect(names()).toEqual(['one', 'two', 'three']);
    expect(rows()).toBe(0);
    await click($(host, 'button[title="展开侧边栏"]'));
    expect(rows()).toBe(3);

    act(() => root.unmount());
    root = createRoot(host);
    await boot();
    expect(names()).toEqual(['one', 'two', 'three']);
    expect(rows()).toBe(3);

    await click($(host, 'button[title="折叠侧边栏"]'));
    await rightClick($(host, '[data-session-tabs]'));
    await pick('把标签放回左侧');
    expect(strip()).toBeNull();
    expect(rows()).toBe(3);
  });

  test('设置「外观」里的分段控件，当场生效', async () => {
    await boot();
    const settings = await openSettings(host, '外观');
    const option = (position: string) => settingOption(settings, 'session-tabs', position);
    expect(option('left').getAttribute('aria-checked')).toBe('true');
    await click(option('top'));
    expect(option('top').getAttribute('aria-checked')).toBe('true');
    expect(names()).toHaveLength(3);
    await click(option('left'));
    expect(strip()).toBeNull();
  });

  test('别的浏览器标签页里改了，这里跟着变', async () => {
    await boot();
    localStorage.setItem('sessionTabsPosition', 'top');
    await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key: 'sessionTabsPosition' })); });
    await settled();
    expect(names()).toHaveLength(3);
    expect(rows()).toBe(0);
  });

  test('窄窗口照旧；一个会话都没开时没有空的标签条', async () => {
    localStorage.setItem('sessionTabsPosition', 'top');
    window.innerWidth = 600;
    await boot();
    expect(strip()).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    window.innerWidth = 1280;
    localStorage.setItem('openTerminals', '[]');
    await boot();
    expect(strip()).toBeNull();
    await vi.waitFor(() => expect(host.textContent).toContain('选择或新建会话'), { timeout: 3000 });
  });
});

describe('标签条', () => {
  beforeEach(() => { localStorage.setItem('sessionTabsPosition', 'top'); });

  test('点标签切过去；在别的视图里没有选中的标签，点了回到终端', async () => {
    await boot();
    expect(selected()).toEqual([]);
    await click(tab('two'));
    expect(selected()).toEqual(['two']);
    expect(heading()).toBe('two');
    await click($(host, 'button[aria-label="用量"]'));
    expect(selected()).toEqual([]);
    expect(tabs()).toHaveLength(3);
    await click(tab('two'));
    expect(selected()).toEqual(['two']);
  });

  test('方向键只挪焦点，回车才切；Delete 关掉，焦点留在标签上', async () => {
    await boot();
    await click(tab('one'));
    act(() => tab('one').focus());
    await key(tab('one'), 'ArrowRight');
    expect(document.activeElement).toBe(tab('two'));
    expect(selected()).toEqual(['one']);
    expect(tabs().map(el => el.tabIndex)).toEqual([-1, 0, -1]);
    await key(tab('two'), 'Delete');
    expect(names()).toEqual(['one', 'three']);
    expect(document.activeElement).toBe(tab('three'));
    await key(tab('three'), 'Enter');
    expect(selected()).toEqual(['three']);
    expect(document.activeElement).not.toBe(tab('three'));
  });

  test('键盘打开的菜单里关标签：和 Delete 一样，焦点留在标签上；用鼠标关别的标签不动焦点', async () => {
    await boot();
    await click(tab('three'));
    act(() => tab('one').focus());
    await fire(tab('one'), new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
    await pick('关闭标签');
    expect(names()).toEqual(['two', 'three']);
    expect(document.activeElement).toBe(tab('two'));
    expect(selected()).toEqual(['three']);

    act(() => tab('two').blur());
    await rightClick(tab('two'));
    await pick('关闭标签');
    expect(names()).toEqual(['three']);
    expect(document.activeElement).not.toBe(tab('three'));
  });

  test('Alt+Shift+↓ 按标签的顺序走，不展开侧栏；到头就停', async () => {
    saved(['workbox', 'three'], ['workbox', 'one'], ['workbox', 'two']);
    localStorage.setItem('sidebar-collapsed', 'true');
    await boot();
    const step = (name: string) => fire(document.body, new KeyboardEvent('keydown', { key: name, altKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    const seen: (string | null)[] = [];
    for (const name of ['ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowUp']) { await step(name); seen.push(selected()[0]); }
    expect(seen).toEqual(['three', 'one', 'two', 'two', 'one']);
    expect(rows()).toBe(0);
  });

  test('右键：和侧栏会话行同一份菜单，后面接着关闭、关闭其他、关闭右侧', async () => {
    localStorage.setItem('sidebar-collapsed', 'false');
    await boot();
    await rightClick($(host, '.sess-item'));
    const row = menuLabels();
    act(() => { window.dispatchEvent(new MouseEvent('mousedown')); });
    await rightClick(tab('one'));
    expect(row).toContain('重命名');
    expect(menuLabels()).toEqual([...row, '关闭标签', '关闭其他标签', '关闭右侧标签', '把标签放回左侧']);
    act(() => { window.dispatchEvent(new MouseEvent('mousedown')); });
    await rightClick(tab('three'));
    expect(menuLabels()).not.toContain('关闭右侧标签');
  });

  test('从标签打开的菜单和对话框里点右键，不弹标签条的菜单', async () => {
    await boot([S('one', { canShare: true }), S('two'), S('three')]);
    await rightClick(tab('one'));
    await pick('共享会话…');
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    await fire($(document, '[role=dialog]'), event);
    expect(event.defaultPrevented).toBe(false);
    expect(menuLabels()).toEqual([]);
  });

  test('关闭其他 / 关闭右侧：当前标签也被关掉时切到右键点的那个；不停会话', async () => {
    await boot();
    await click(tab('three'));
    await rightClick(tab('two'));
    await pick('关闭右侧标签');
    expect(names()).toEqual(['one', 'two']);
    expect(selected()).toEqual(['two']);
    await rightClick(tab('one'));
    await pick('关闭其他标签');
    expect(openIds()).toEqual(['one']);
    expect(selected()).toEqual(['one']);
    expect(ws().sent.filter((m: { type: string }) => m.type === 'stop_terminal')).toEqual([]);
    await click($(host, '.session-tab-close'));
    expect(strip()).toBeNull();
  });

  test('在标签上改名：回话之前先显示新名，改好后还在原来的位置', async () => {
    await boot();
    await rightClick(tab('two'));
    await pick('重命名');
    const input = $(host, '[data-session-tabs] input', HTMLInputElement);
    expect(input.value).toBe('two');
    input.value = 'second try';
    await key(input, 'Enter');
    expect(ws().sent.filter((m: { type: string }) => m.type === 'rename_session')).toEqual([{ type: 'rename_session', machineId: 'workbox', sessionId: 'two', newName: 'second try' }]);
    expect(names()).toEqual(['one', 'second-try', 'three']);
    await emit({ type: 'session_renamed', machineId: 'workbox', oldSessionId: 'two', newSessionId: 'second-try' },
      { type: 'active_sessions', machineId: 'workbox', sessions: [S('one'), S('second-try'), S('three')] });
    expect(names()).toEqual(['one', 'second-try', 'three']);
    expect(openIds()).toEqual(['one', 'second-try', 'three']);
  });

  test('键盘改名：焦点在标签上，开发机回话换了会话名也还在；等回话时切走过窗口也一样', async () => {
    const renamed = (from: string, to: string, ids: string[]) => emit(
      { type: 'session_renamed', machineId: 'workbox', oldSessionId: from, newSessionId: to },
      { type: 'active_sessions', machineId: 'workbox', sessions: ids.map(id => S(id)) });
    const rename = async (from: string, to: string) => {
      act(() => tab(from).focus());
      await fire(tab(from), new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true }));
      await pick('重命名');
      const input = $(host, '[data-session-tabs] input', HTMLInputElement);
      input.value = to;
      await key(input, 'Enter');
      expect(document.activeElement).toBe(tab(to));
    };
    await boot();
    await click(tab('one'));
    await rename('two', 'second');
    await renamed('two', 'second', ['one', 'second', 'three']);
    expect(document.activeElement).toBe(tab('second'));
    expect(selected()).toEqual(['one']);

    await rename('three', 'third');
    // 窗口失去焦点：浏览器发 blur，document.activeElement 不变
    await fire(tab('third'), new FocusEvent('focusout', { bubbles: true }));
    await renamed('three', 'third', ['one', 'second', 'third']);
    expect(document.activeElement).toBe(tab('third'));

    // 焦点不在标签上时，别处改了名不抢焦点
    act(() => tab('third').blur());
    await renamed('second', 'two', ['one', 'two', 'third']);
    expect(names()).toEqual(['one', 'two', 'third']);
    expect(document.activeElement!.closest('[data-session-tabs]')).toBeNull();
  });

  test('状态写在标签上：等人处理的标出来，结束的、离线的留着', async () => {
    saved(['workbox', 'one'], ['workbox', 'two'], ['workbox', 'gone'], ['laptop-a', 'far']);
    await boot([S('one', { statusPhase: 'permission' }), S('two', { statusPhase: 'working' })]);
    const label = (name: string) => tab(name).getAttribute('aria-label');
    expect(label('one')).toBe('one, 等你确认');
    expect(label('two')).toBe('two, 工作中');
    expect(label('gone')).toBe('gone, 已结束');
    expect(label('far')).toBe('far, 离线');
    expect($$(host, '[data-waiting]').map(el => $(el, '.session-tab-name').textContent)).toEqual(['one']);
    expect($(host, '.session-tabs-all').getAttribute('aria-label')).toBe('全部标签（4） · 需要你（1）');
    // 列不出来的会话没有会话菜单，只能关标签
    await rightClick(tab('far'));
    expect(menuLabels()).toEqual(['关闭标签', '关闭其他标签', '把标签放回左侧']);
  });

  test('提示里总有开发机和目录；两台机器上重名时标签上也写出来', async () => {
    saved(['workbox', 'main'], ['laptop-a', 'main'], ['workbox', 'one']);
    await boot([S('main'), S('one')]);
    expect(tabs().map(el => el.querySelector('.session-tab-hint')?.textContent)).toEqual(['workbox', 'laptop-a', undefined]);
    expect(tabs()[2].title).toBe('one\nworkbox/one\n/work/one\n空闲');
  });

  test('末尾：「+」开新建对话框，列表按钮列出全部标签、挑一个切过去', async () => {
    await boot();
    await click($(host, '.session-tabs-all'));
    expect(menuLabels()).toEqual(['one', 'two', 'three']);
    await pick('three');
    expect(selected()).toEqual(['three']);
    await click($(host, '[data-session-tabs] button[aria-label="新建"]'));
    expect(document.querySelector('[role=dialog]')).not.toBeNull();
  });
});

describe('文档面板铺满整宽时切标签', () => {
  const PANEL = 'hare-docs-panel';
  const shell = () => host.querySelector('[data-docs-shell]')?.getAttribute('data-docs-shell');
  const expandedSaved = () => JSON.parse(localStorage.getItem(PANEL)!).expanded;
  /** open：没单独开关过的会话开不开；sessions：单独开关过的 */
  async function start(open: boolean, sessions: Record<string, boolean> = {}) {
    localStorage.setItem('sessionTabsPosition', 'top');
    localStorage.setItem(PANEL, JSON.stringify({ open, expanded: true, width: 520 }));
    sessionStorage.setItem('hare-show-panels', JSON.stringify(Object.fromEntries(
      Object.entries(sessions).map(([id, shown]) => [JSON.stringify(['alice', 'workbox', id]), shown]))));
    await boot();
    await emit({ type: 'whoami', role: 'user', username: 'alice', features: ['show/1'] });
    // 从侧栏打开的不改铺满：先摆成「正看着 one」
    await click($(host, 'button[title="展开侧边栏"]'));
    await click(must($$(host, '.sess-name').find(el => el.textContent === 'one'), 'one'));
  }
  beforeEach(() => { localStorage.setItem('sidebar-collapsed', 'true'); });
  afterEach(() => sessionStorage.clear());

  test('要去的会话开着文档、会盖住终端：回到并排', async () => {
    await start(true);
    expect(shell()).toBe('expanded');
    await click(tab('two'));
    expect(shell()).toBe('side');
    expect(expandedSaved()).toBe(false);
  });

  test('文档在要去的会话里收着、盖不住终端：记住的「铺满」不动', async () => {
    await start(false);
    expect(shell()).toBeUndefined();
    await click(tab('two'));
    await click(tab('one'));
    expect(shell()).toBeUndefined();
    expect(expandedSaved()).toBe(true);
  });

  test('每个会话各记开没开：看的是要去的那个，不是正看着的', async () => {
    await start(false, { one: true });
    expect(shell()).toBe('expanded');
    await click(tab('two'));
    expect(shell()).toBeUndefined();
    expect(expandedSaved()).toBe(true);
    await click(tab('one'));
    expect(shell()).toBe('side');
  });

  test('正看着用量，点标签回到终端：文档也不盖住它', async () => {
    await start(true);
    await click($(host, 'button[aria-label="用量"]'));
    expect(shell()).toBeUndefined();
    await click(tab('one'));
    expect(shell()).toBe('side');
  });
});
