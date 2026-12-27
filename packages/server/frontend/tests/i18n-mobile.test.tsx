// 手机版（/m）的英文界面：会话列表与底部面板、键盘条、顶栏、任务看板入口、relay 回执里的错误条。
// 渲染真组件、派发真事件；MobileShell 那一段走 tests/support/dashboard-harness.js 的宿主替身（同 mobile-tasks.test.jsx）。
// 断言英文文案、复数与紧凑相对时间，以及「切换语言后同一棵树立即变成英文」。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import type { ComponentType } from 'react';
import { createListPlace } from '../src/mobile/list-place';
import MobileSessionListJs from '../src/mobile/MobileSessionList.jsx';
import MobileKeyBarJs from '../src/mobile/MobileKeyBar.jsx';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { sessionKey } from '../src/session-key.js';
import { chooseLocale } from '../src/i18n';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 这两个 .jsx 组件的 props 类型是 TS 从默认值 / JSDoc 推出来的（folders 默认 null 被推成只能是 null，
// 键盘条的 JSDoc 写在 props.xxx 上被推歪），照真实调用方的传法放宽成普通对象
type LooseProps = Record<string, unknown>;
const MobileSessionList = MobileSessionListJs as unknown as ComponentType<LooseProps>;
const MobileKeyBar = MobileKeyBarJs as unknown as ComponentType<LooseProps>;

const HAN = /[一-鿿]/;
const NOW = Date.now();

let host: HTMLDivElement;
let root: Root;
let restoreHost: () => void;

beforeEach(() => {
  chooseLocale('en');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
  chooseLocale('zh-CN');
});

const click = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
const button = (text: string) => must($$(host, 'button').find(b => b.textContent === text), `按钮「${text}」`);
const buttonStarting = (text: string) => must($$(host, 'button').find(b => (b.textContent || '').startsWith(text)), `以「${text}」开头的按钮`);

// ── 会话列表 ──

const MACHINES = [
  { machineId: 'workbox', defaultWorkDir: '/home/kai', sessionCount: 2 },
  { machineId: 'gpubox1', defaultWorkDir: '/home/bob', sessionCount: 1 },
];
const SESSIONS = [
  { machineId: 'workbox', sessionId: 'cc-alpha', cwd: '/home/kai/alpha', isRunning: true, mtime: new Date(NOW - 5 * 60_000).toISOString() },
  { machineId: 'workbox', sessionId: 'my-shell', cwd: '/home/kai/tmp', isRunning: false, mtime: new Date(NOW - 3 * 3_600_000).toISOString() },
];
const FOLDERS = [{ id: 'f-work', name: 'work', parentId: null }];
const FOLDER_SESSIONS = [
  { machineId: 'gpubox1', sessionId: 'train', cwd: '/home/bob/train', folderId: 'f-work', isRunning: false, mtime: new Date(NOW).toISOString() },
  { machineId: 'workbox', sessionId: 'eval', cwd: '/home/kai/eval', folderId: 'f-work', isRunning: false, mtime: new Date(NOW).toISOString() },
];

function renderList(overrides: Record<string, unknown> = {}) {
  const noop = () => {};
  const props = {
    machines: MACHINES,
    sessions: SESSIONS,
    openSessionKeys: new Set([sessionKey('workbox', 'my-shell')]),
    activeSessionKey: sessionKey('workbox', 'my-shell'),
    onOpen: noop, onCloseTab: noop, onStop: noop, onCreate: noop, onRenameSession: noop, onPinSession: noop,
    folders: FOLDERS, folderSessions: FOLDER_SESSIONS,
    onMoveSession: noop, onCreateFolder: noop, onRenameFolder: noop, onDeleteFolder: noop, onMoveFolder: noop,
    ...overrides,
  };
  act(() => { root.render(<ThemeContext.Provider value={DARK}><MobileSessionList place={createListPlace()} {...props} /></ThemeContext.Provider>); });
}

/** 会话行（带 borderLeft 的那层 div），按 cwd 找 */
const row = (cwd: string) => must($$(host, 'div').find(d => d.style.borderLeft && (d.textContent || '').includes(cwd)), `cwd 为 ${cwd} 的会话行`);

describe('会话列表（英文）', () => {
  test('列表头、分段标题、紧凑相对时间与空提示都是英文，整页没有汉字', () => {
    renderList();
    const text = host.textContent || '';
    expect(text).toContain('Sessions 4');
    expect($(host, 'button[aria-label="New folder"]').title).toBe('New folder');
    expect(text).toContain('New');
    expect(text).toContain('Unfiled');
    // 行尾的紧凑相对时间：5m / 3h，刚改过的是 now
    expect(row('/home/kai/alpha').textContent).toContain('5m');
    expect(row('/home/kai/tmp').textContent).toContain('3h');
    expect(row('/home/bob/train').textContent).toContain('now');
    expect($(row('/home/kai/tmp'), 'button[aria-label="Close tab"]').title).toBe('Close tab (process keeps running)');
    expect(text).not.toMatch(HAN);
  });

  test('会话 ⋯ 面板与新建会话面板', () => {
    renderList({ onViewDocs: () => {}, onViewMessages: () => {}, messageBadges: new Map([[sessionKey('workbox', 'cc-alpha'), { unread: 3 }]]) });
    click($(row('/home/kai/alpha'), 'button[aria-label="Session actions"]'));
    const sheet = host.textContent || '';
    for (const label of ['View messages', '3 unread', 'Pin', 'Stays on top on every dev machine', 'Rename', 'Move to folder…', 'Unfiled', 'Project docs', 'Stop session', 'Cancel']) {
      expect(sheet).toContain(label);
    }
    expect(sheet).not.toMatch(HAN);
    click(button('Cancel'));

    click(button('New'));
    expect(host.textContent).toContain('Launch command');
    expect(host.textContent).toContain('Working directory (absolute path on the dev machine)');
    expect(button('Launch here')).toBeTruthy();
    expect(button('Hide')).toBeTruthy();
    expect(host.textContent).not.toMatch(HAN);
  });

  test('文件夹 ⋯ 面板的会话数按英文单复数，新建文件夹面板', () => {
    renderList();
    click($(host, 'button[aria-label="Folder actions: work"]'));
    expect(host.textContent).toContain('2 sessions');
    expect(host.textContent).toContain('Delete folder');
    expect(host.textContent).toContain('Contents move up one level');
    click(button('Cancel'));

    renderList({ folderSessions: FOLDER_SESSIONS.slice(0, 1) });
    click($(host, 'button[aria-label="Folder actions: work"]'));
    expect(host.textContent).toContain('1 session');
    expect(host.textContent).not.toContain('1 sessions');
    click(button('Cancel'));

    click($(host, 'button[aria-label="New folder"]'));
    expect(host.textContent).toContain('New folder');
    expect(host.textContent).toContain('At the top level; sessions from any dev machine can go in');
    expect($(host, 'input[placeholder="Folder name"]')).toBeTruthy();
    expect(button('Create')).toBeTruthy();
    expect(host.textContent).not.toMatch(HAN);
  });

  test('管理员看全部会话：归属人分段的会话数与「(me)」', () => {
    renderList({
      selfUsername: 'alice', folders: null, folderSessions: [],
      sessions: [{ ...SESSIONS[0], owner: 'alice' }, { ...SESSIONS[1], owner: 'bob' }],
    });
    expect(host.textContent).toContain('alice (me)');
    expect(host.textContent).toContain('1 session');
    expect(host.textContent).not.toMatch(HAN);
  });
});

// ── 键盘条 ──

function renderKeyBar(directKeyboard = false) {
  const noop = () => {};
  act(() => {
    root.render(
      <MobileKeyBar
        onSendText={noop} onSendToProgram={noop} onInsertNewline={noop} onPickImage={noop}
        onCopyAll={noop} onCopyCommand={noop} onPaste={noop} onSlashCommand={noop} onScrollToBottom={noop}
        directKeyboard={directKeyboard} onToggleDirectKeyboard={noop}
      />
    );
  });
}

describe('键盘条', () => {
  test('先中文渲染，切到英文后同一棵树立即变英文；键名本身不翻译', () => {
    chooseLocale('zh-CN');
    renderKeyBar();
    expect(button('换行').title).toBe('在输入框里换行（不发送）');
    expect(button('复制命令')).toBeTruthy();

    act(() => chooseLocale('en'));
    expect(button('Newline').title).toBe('Insert a line break in the input box (does not send)');
    for (const label of ['Esc', '^C', 'Continue', 'Image', 'Copy', 'Copy cmd', 'Paste']) {
      expect(button(label)).toBeTruthy();
    }
    for (const name of ['Tab', 'Left arrow', 'Down arrow', 'Up arrow', 'Right arrow', 'Jump to the latest output', 'More']) expect($(host, `button[title="${name}"]`).getAttribute('aria-label')).toBe(name);
    expect(buttonStarting('Direct').title).toMatch(/^Using the input box/);
    expect(button('/clear').title).toBe('Interrupt, then send /clear');
    expect(host.textContent).not.toMatch(HAN);
  });
});

// ── 顶栏、任务看板入口、relay 回执的错误条（真 MobileShell + 宿主替身）──

const ws = () => must(FakeWebSocket.instances.at(-1), 'MobileShell 建的 WebSocket');
const emit = (msg: { type: string; [field: string]: unknown }) => act(async () => { ws().emit(msg); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(pred: () => unknown, what: string) {
  for (let i = 0; i < 100 && !pred(); i++) await act(async () => { await sleep(10); });
  if (!pred()) throw new Error(`等不到：${what}`);
}

function task(id: string, status: string) {
  return {
    id, owner: 'alice', title: `task ${id}`, body: '', status, priority: 'P2',
    createdBy: { user: 'alice' }, assignee: null, reviewer: 'none', requirements: {}, auto: false,
    dispatch: null, result: null, version: 1, createdAt: NOW - 3_600_000, updatedAt: NOW - 3_600_000,
    claimedAt: null, doneAt: null, statusSince: NOW - 3_600_000, lastEvent: null,
  };
}

async function bootShell() {
  await act(async () => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <MobileShell token="tok" onLogout={() => {}} onAuthFailed={async () => null} onTokenRenewed={() => {}} isDark onToggleTheme={() => {}} />
      </ThemeContext.Provider>
    );
  });
}

describe('MobileShell（英文）', () => {
  test('断线横幅、顶栏按钮、任务看板标题与任务数', async () => {
    await bootShell();
    expect(host.textContent).not.toContain('Connection lost, reconnecting…');
    FakeWebSocket.startConnecting = true;
    await act(async () => { ws().close(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 2100)); });
    expect(host.textContent).toContain('Connection lost, reconnecting…');
    await act(async () => { ws().open(); });
    await emit({ type: 'whoami', role: 'user', username: 'alice' });
    await emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/home/kai', capabilities: ['tasks/1'] }] });
    await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [] });
    await emit({ type: 'tasks', tasks: [task('T-1', 'todo'), task('T-2', 'todo')], workers: [] });

    expect(host.textContent).not.toContain('Connection lost');
    expect($(host, 'button[aria-label="Sessions"]')).toBeTruthy();
    expect($(host, 'button[aria-label="Settings"]')).toBeTruthy();
    expect($(host, 'button[aria-label="More"]')).toBeTruthy();
    expect(host.textContent).toContain('New starts the first one.');

    await act(async () => { $(host, 'button[aria-label="Board"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await waitFor(() => host.querySelector('[role="region"][aria-label="Task list"]'), '任务列表');
    expect(host.textContent).toContain('Task board');
    expect(host.textContent).toContain('2 tasks');
    expect(buttonStarting('New task')).toBeTruthy();
  });

  test('relay 回执里的错误：服务端原文照样显示，没给原文时用英文兜底', async () => {
    await bootShell();
    await act(async () => { ws().open(); });
    await emit({ type: 'whoami', role: 'user', username: 'alice' });
    await emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/home/kai' }] });

    await emit({ type: 'rename_error', machineId: 'workbox', sessionId: 'cc-alpha' });
    expect(host.textContent).toContain('Rename failed: unknown error');

    await emit({ type: 'folder_error', error: 'Folder not found' });
    expect(host.textContent).toContain('Folder action failed: Folder not found');

    await emit({ type: 'pty_error', action: 'pty_open', machineId: 'workbox', sessionId: 'cc-alpha' });
    expect(host.textContent).toContain('Terminal action failed: unknown error');
  });
});
