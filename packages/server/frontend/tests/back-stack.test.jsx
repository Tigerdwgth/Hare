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
const task = {
  id: 'T-1', owner: 'alice', title: '修登录页', body: '', status: 'todo', priority: 'P2', createdBy: { user: 'alice' }, assignee: null,
  reviewer: 'human', requirements: {}, auto: false, dispatch: null, result: null, version: 1, createdAt: now, updatedAt: now,
  claimedAt: null, doneAt: null, statusSince: now, lastEvent: null,
};
const message = {
  id: 'm1', threadId: 't1', from: { machineId: 'workbox', sessionId: 'cc-one' }, to: { machineId: 'workbox', sessionId: 'cc-two' },
  principal: 'alice', text: 'hello', replyTo: null, hop: 0, createdAt: now, status: 'delivered', statusAt: now, via: 'zmx', reason: null,
  auto: false, expectReply: true, replyId: null, seen: false,
};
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
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work', capabilities: ['tasks/1'] }] });
    ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [session('cc-one', '/work/one'), session('cc-two', '/work/two')] });
    ws().emit({ type: 'project_folders', folders: [folder] });
    ws().emit({ type: 'tasks', tasks: [task], workers: [] });
    ws().emit({ type: 'account_quota', accounts: [{ provider: 'claude', accountKey: 'alice', accountLabel: 'alice', machines: ['workbox'], fetchedAt: now,
      windows: [{ id: 'five_hour', label: '', minutes: 300, remainingPercent: 40, resetsAt: now + 60_000 }], errors: [] }] });
    ws().emit({ type: 'session_messages', machineId: null, sessionId: null, messages: [message], hasMore: false, unread: [] });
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
    个人信息: [() => openMenu('个人信息'), () => q('[role="dialog"][aria-label="个人信息"]')],
    消息整页: [async () => { await openDrawer(); await press(button('消息')); }, () => q('[role="dialog"][aria-label="会话间消息"]')],
    会话消息: [() => openSessionAction('查看消息'), () => q('[data-thread-id="t1"]')],
    任务: [() => openMenu('任务看板'), () => q('[data-task-id="T-1"]')],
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
    await openDrawer();
    await press(button('消息'));   // 不等懒加载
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

  test('消息线程页退回列表，再退才关整页', async () => {
    await boot();
    await openDrawer();
    await press(button('消息'));
    await press(await until(() => q('[role="dialog"][aria-label="会话间消息"] [data-thread-id]')));
    expect(q('[role="dialog"][aria-label="消息线程"]')).not.toBeNull();
    await back();
    expect(q('[role="dialog"][aria-label="会话间消息"]')).not.toBeNull();
    await back();
    expect(q('[role="dialog"]')).toBeNull();
  });

  test('任务：编辑 → 详情 → 列表 → 关掉看板', async () => {
    await boot();
    await openMenu('任务看板');
    await press(await until(() => q('[data-task-id="T-1"]')));
    await press(button('编辑'));
    expect(q('[role="dialog"][aria-label="编辑任务 T-1"]')).not.toBeNull();
    await back();
    expect(q('[role="dialog"][aria-label="任务 T-1"]')).not.toBeNull();
    await back();
    expect(q('[role="region"][aria-label="任务列表"]')).not.toBeNull();
    await back();
    expect(q('[role="dialog"]')).toBeNull();
  });

  // 看板的代码已经下载过时，外壳与「派给它」这一页在同一次提交里挂载：外壳必须登记在下面。
  // StrictMode 会把所有效应清理再重跑一遍，次序不能因此变了
  test.each([false, true])('直接打开在二级页上（派任务给会话）：先退到列表（StrictMode %s）', async (strict) => {
    await boot({ strict });
    await openMenu('任务看板');
    await until(() => q('[data-task-id="T-1"]'));
    await back();
    await openSessionAction('派任务给它');
    expect(q('[role="dialog"][aria-label="派任务给会话"]') ?? button('新建任务并派给它')).toBeTruthy();
    await back();
    expect(q('[role="region"][aria-label="任务列表"]')).not.toBeNull();
    await back();
    expect(q('[data-task-id="T-1"]')).toBeNull();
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

test('正在保存的个人信息页自己决定不关：返回算处理过，页面留着', async () => {
  await boot();
  await openMenu('个人信息');
  const nickname = await until(() => q('#profile-nickname'));
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(nickname, 'Al');
    nickname.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => { nickname.closest('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
  expect(profileSaves).toHaveLength(1);
  expect(await back()).toBe(true);
  expect(q('[role="dialog"][aria-label="个人信息"]')).not.toBeNull();
  await act(async () => { profileSaves[0]({ ok: true, status: 200, json: async () => ({ username: 'alice', nickname: 'Al' }) }); });
  await back();
  expect(q('[role="dialog"][aria-label="个人信息"]')).toBeNull();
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
