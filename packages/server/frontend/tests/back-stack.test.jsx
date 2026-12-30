// 返回键关掉最上面的一层（src/back-stack.ts）。挂真 MobileShell，用界面上的按钮打开每一层，
// 再按原生壳的调法 closeTop()。替身只有宿主 API（tests/support/dashboard-harness.js）。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { closeTop, depth, subscribe } from '../src/back-stack';
import { ThemeContext, DARK } from '../src/theme.js';
import { MOBILE_OPEN_KEY } from '../src/machine-prefs.js';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { resetScreen, setScreen } from './support/device-screen';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let restoreHost;
let profileSaves;

beforeEach(() => {
  profileSaves = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  restoreHost = installDashboardHost({
    fetchImpl: async (url, init) => {
      if (init?.method === 'PATCH') return new Promise(resolve => profileSaves.push(resolve));
      return { ok: false, status: 404, json: async () => ({}) };
    },
  });
});

afterEach(() => {
  act(() => root.unmount());
  expect(depth()).toBe(0);
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const now = Date.now();
const settle = () => act(() => new Promise(resolve => setTimeout(resolve, 20)));
const q = (selector) => document.querySelector(selector);
const button = (text, scope = document) => [...scope.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent).startsWith(text));
async function press(el) {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); });
}
async function until(find) {
  for (let i = 0; i < 100 && !find(); i++) await settle();
  expect(find()).toBeTruthy();
  return find();
}
async function back() {
  let handled;
  await act(async () => { handled = closeTop(); });
  return handled;
}

const session = (sessionId, cwd, folderId) => ({ sessionId, cwd, folderId, tool: 'claude', agent: 'claude', mtime: new Date(now).toISOString() });
const folder = { id: 'f1', name: 'Alpha', parentId: null, panel: { todos: [], documents: [
  { id: 'd1', kind: 'web', url: 'https://example.com/a', name: 'Page A' },
] } };

/** tabs：上次开着的终端。有终端时会话列表在抽屉里，没有时它就是首页 */
async function boot({ tabs = [{ machineId: 'workbox', sessionId: 'cc-one' }], strict = false } = {}) {
  localStorage.setItem(MOBILE_OPEN_KEY, JSON.stringify(tabs));
  const shell = <ThemeContext.Provider value={DARK}>
    <MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} />
  </ThemeContext.Provider>;
  await act(async () => { root.render(strict ? <StrictMode>{shell}</StrictMode> : shell); });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'whoami', role: 'user', username: 'alice', features: ['show/1'] });
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }] });
    ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [session('cc-one', '/work/one'), session('cc-two', '/work/two')] });
    ws().emit({ type: 'project_folders', folders: [folder] });
    ws().emit({ type: 'account_quota', accounts: [{ provider: 'claude', accountKey: 'alice', accountLabel: 'alice', machines: ['workbox'], fetchedAt: now,
      windows: [{ id: 'five_hour', label: '', minutes: 300, remainingPercent: 40, resetsAt: now + 60_000 }], errors: [] }] });
  });
  await settle();
}

const drawer = () => q('.mobile-session-list');
const openDrawer = () => press(button('会话列表'));
const openMenu = async (label) => { await press(button('更多')); await press(button(label, q('[role="dialog"]'))); };
const openSessionAction = async (label) => {
  await openDrawer();
  await press(q('button[aria-label="会话操作"]'));
  await press(button(label, q('[role="dialog"]')));
};

describe('按返回关掉最上面的一层', () => {
  // 每一项：怎么从界面上打开它、它露面的标志
  const layers = {
    抽屉: [openDrawer, drawer],
    '顶栏的 ⋯': [() => press(button('更多')), () => q('[role="dialog"][aria-label="更多"]')],
    用量: [() => openMenu('用量'), () => q('.usage-panel')],
    设置: [() => openMenu('设置'), () => q('[role="dialog"][aria-label="设置"]')],
    额度: [async () => press(await until(() => q('.quota-strip'))), () => q('.quota-panel')],
    项目文档: [() => openSessionAction('项目文档'), () => q('[data-session-show]')],
  };
  test.each(Object.entries(layers))('%s', async (_, [open, shown]) => {
    await boot();
    const terminal = await until(() => q('.xterm'));
    const before = [history.length, history.state];
    expect(depth()).toBe(0);
    await open();
    await until(shown);
    expect(depth()).toBeGreaterThan(0);
    expect(await back()).toBe(true);
    expect(shown()).toBeNull();
    expect(depth()).toBe(0);
    expect([history.length, history.state]).toEqual(before);
    expect(q('.xterm')).toBe(terminal);
    expect(await back()).toBe(false);
  });

  test('整页的代码还在下载时也能退掉', async () => {
    await boot();
    await openMenu('用量');   // 不等懒加载
    expect(depth()).toBe(1);
    await back();
    expect(depth()).toBe(0);
  });
});

describe('一层里面还有一层', () => {
  test('抽屉 → 会话 ⋯ → 重命名：一次退一层', async () => {
    await boot();
    await openSessionAction('重命名');
    expect(q('input[placeholder="会话名"]') ?? q('[role="dialog"] input')).toBeTruthy();
    await back();
    expect(q('[role="dialog"]')).toBeNull();
    expect(drawer()).not.toBeNull();
    await back();
    expect(drawer()).toBeNull();
  });

  const page = { target: 'https://example.com/outline', title: '改版大纲', kind: 'web', at: now, pinned: false };
  const emit = message => act(async () => { ws().emit(message); });
  const docTab = () => q('[role="tab"][aria-selected="true"]')?.textContent;

  test('会话文档：从清单点开的先退回清单，再关整页；页面上的「返回」一样', async () => {
    await boot();
    await openSessionAction('项目文档');
    await until(() => q('.show-open'));
    await emit({ type: 'show_state', machineId: 'workbox', sessionId: 'cc-one', entries: [page], presentationId: null });
    await press(button('最近展示', q('.show-open')));
    const open = async () => {
      await press(q('.show-history-title'));
      await emit({ type: 'show_result', requestId: ws().sent.findLast(m => m.type === 'show_open').requestId, presentationId: null, item: page });
      expect(docTab()).toBe('改版大纲');
    };
    await open();
    await back();
    expect(docTab()).toBe('清单');
    await open();
    await press(q('.doc-tabs-back'));
    expect(docTab()).toBe('清单');
    await back();
    expect(q('[data-session-show]')).toBeNull();
    expect(depth()).toBe(0);
  });

  test('会话展示时从提示条打开的文档，一次退回终端', async () => {
    await boot();
    await until(() => q('.xterm'));
    await emit({ type: 'show_state', machineId: 'workbox', sessionId: 'cc-one', entries: [page], presentationId: 'p1', presentationTarget: page.target });
    await press(button('打开', await until(() => q('[data-show-banner]'))));
    await until(() => docTab() === '改版大纲');
    await back();
    expect(q('[data-session-show]')).toBeNull();
    expect(depth()).toBe(0);
  });

  test('文件夹的项目页：文档 → 清单 → 会话列表；列表是首页时不算一层', async () => {
    await boot({ tabs: [] });
    expect(depth()).toBe(0);
    await press(button('文件夹操作', q('[data-folder-id="f1"]')));
    await press(button('项目面板'));
    await press(await until(() => q('[data-project-page] a[href="https://example.com/a"]')));
    expect(q('[data-project-page] a[title="Page A"]')).toBeNull();
    await back();
    expect(q('[data-project-page] a[href="https://example.com/a"]')).not.toBeNull();
    await back();
    expect(q('[data-project-page]')).toBeNull();
    expect(depth()).toBe(0);
  });
});

describe('平板横着、左右分屏', () => {
  beforeEach(() => {
    setScreen(1280, 800, 1280, 'landscape-primary');
    const half = (id, sessionId) => ({ id, session: { machineId: 'workbox', sessionId }, docs: null });
    localStorage.setItem('splitHalves', JSON.stringify({ shown: [half('a', 'cc-one'), half('b', 'cc-two')], active: 'a' }));
    localStorage.setItem('mobileActiveSession', 'cc-one');
    localStorage.setItem('mobileActiveMachine', 'workbox');
  });
  afterEach(resetScreen);
  const on = side => `[data-side="${side}"]`;
  const both = () => boot({ tabs: ['cc-one', 'cc-two'].map(sessionId => ({ machineId: 'workbox', sessionId })) });
  const press2 = (side, label) => press(button(label, q(`.mobile-header${on(side)}`)));

  test('两半各开着一层：先退当前这一半里的，不管哪个后打开', async () => {
    await both();
    expect(q('.mobile-header[data-side="right"]')).not.toBeNull();
    await press2('left', '会话列表');
    await press2('right', '更多');
    const list = () => q(`.mobile-side${on('left')} .mobile-session-list`), menu = () => q(`.mobile-half${on('right')} [role="dialog"]`);
    expect([!!list(), !!menu(), depth()]).toEqual([true, true, 2]);
    await back();
    expect([!!list(), !!menu()]).toEqual([false, true]);
    await back();
    expect([!!menu(), depth()]).toEqual([false, 0]);
  });

  test('盖住两半的整页最先退', async () => {
    await both();
    await press2('left', '会话列表');
    await press2('right', '更多');
    await press(button('设置', q('[role="dialog"]')));
    await until(() => q('[role="dialog"][aria-label="设置"]'));
    await back();
    expect(q('[role="dialog"][aria-label="设置"]')).toBeNull();
    expect(q('.mobile-session-list')).not.toBeNull();
    await back();
    expect(q('.mobile-session-list')).toBeNull();
  });
});

test('正在保存昵称的设置页自己决定不关：返回算处理过，页面留着', async () => {
  await boot();
  await openMenu('设置');
  const nickname = await until(() => q('#profile-nickname'));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(nickname, 'Al');
    nickname.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => { nickname.closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  expect(profileSaves).toHaveLength(1);
  expect(await back()).toBe(true);
  expect(q('[role="dialog"][aria-label="设置"]')).not.toBeNull();
  await act(async () => { profileSaves[0]({ ok: true, status: 200, json: async () => ({ username: 'alice', nickname: 'Al' }) }); });
  await back();
  expect(q('[role="dialog"][aria-label="设置"]')).toBeNull();
});

test('层数变化通知订阅者，退订之后不再通知', async () => {
  await boot();
  const seen = [];
  const stop = subscribe(() => seen.push(depth()));
  await openDrawer();
  await back();
  expect(seen).toEqual([1, 0]);
  stop();
  await openDrawer();
  expect(seen).toEqual([1, 0]);
});
