// 主框架（侧栏会话列表、顶栏、窄条、行内提示、懒加载面板、共享窗口）在英文界面下的真实渲染。
// 组件全是真的，事件真派发；替身只有宿主 API（WebSocket / fetch / confirm，见 support/dashboard-harness.js）。
// 测试数据全用英文 / 拼音，渲染结果里出现的任何汉字都是漏搬的界面文字。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, type ComponentProps, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { chooseLocale } from '../src/i18n';
import App from '../src/App.jsx';
import SessionTabs from '../src/SessionTabs.jsx';
import SessionSharing from '../src/SessionSharing.jsx';
import SessionMessageBadge from '../src/SessionMessageBadge.jsx';
import NoticeStack from '../src/NoticeStack.jsx';
import { LazyPanel } from '../src/LazyPanel.jsx';
import { lazyPanel } from '../src/lazy-chunk.js';
import { SESSION_WORKING_LABEL, sessionLightTitle } from '../src/session-light.js';
import { stopSessionPrompt, stopErrorText, getSessionGitLabel } from '../src/session-list-utils.js';
import { deepLinkFailureMessage } from '../src/deep-link.js';
import { ThemeContext, DARK } from '../src/theme.js';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HAN = /[一-鿿]/;
// 这几个组件还是 JS：TS 从解构参数推断 props 时，没写默认值的每一个都算必填
const Tabs = SessionTabs as ComponentType<Partial<ComponentProps<typeof SessionTabs>>>;
const Sharing = SessionSharing as ComponentType<Partial<ComponentProps<typeof SessionSharing>>>;
const Badge = SessionMessageBadge as ComponentType<Partial<ComponentProps<typeof SessionMessageBadge>>>;
const Notices = NoticeStack as ComponentType<Partial<ComponentProps<typeof NoticeStack>>>;
const Lazy = LazyPanel as ComponentType<Partial<ComponentProps<typeof LazyPanel>>>;
const MINUTE = 60_000;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  localStorage.clear();
  chooseLocale('en');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  chooseLocale('zh-CN');
  vi.unstubAllGlobals();
});

const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error('nothing to click');
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
const buttonWithText = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent?.trim().startsWith(text));

// ── 侧栏会话列表 ─────────────────────────────────────────────

const now = Date.now();
const SESSIONS = [
  { machineId: 'workbox', sessionId: 'api', cwd: '/srv/api', tool: 'claude', isRunning: true, mtime: new Date(now - 5 * MINUTE).toISOString() },
  { machineId: 'workbox', sessionId: 'web', cwd: '/srv/web', tool: 'codex', isRunning: false, askOpen: true, mtime: new Date(now - 3 * 60 * MINUTE).toISOString() },
  { machineId: 'gpubox1', sessionId: 'train', cwd: '/data/train', tool: 'bash', isRunning: false, mtime: new Date(now).toISOString(), pinnedAt: now },
  { machineId: 'gpubox1', sessionId: 'eval', cwd: '/data/eval', tool: 'bash', isRunning: false, folderId: 'fa', sharedBy: 'bob' },
];
const FOLDERS = [{ id: 'fa', name: 'research', parentId: null }];
const HISTORY = [{ machineId: 'workbox', sessionId: '6413b165-0000-4000-8000-000000000000', cwd: '/srv/old', timestamp: '2026-11-01T10:00:00Z', summary: '' }];

function renderTabs(extra: Record<string, unknown> = {}) {
  act(() => root.render(
    <ThemeContext.Provider value={DARK}>
      <Tabs
        selfUsername="alice" activeSessions={SESSIONS} historySessions={HISTORY} openTerminals={[]}
        active={{ machineId: 'workbox', sessionId: 'api' }} projectFolders={FOLDERS}
        onPinSession={() => {}} onCreateFolder={() => {}} onStop={() => {}}
        {...extra}
      />
    </ThemeContext.Provider>,
  ));
}
const row = (cwd: string) => {
  const el = [...host.querySelectorAll('.sess-item')].find(d => d.textContent?.includes(cwd));
  if (!el) throw new Error(`no session row for ${cwd}`);
  return el as HTMLElement;
};

describe('sidebar session list in English', () => {
  test('tabs, groups, counts, short times, status lights and badges are English', () => {
    renderTabs();
    const tabs = [...host.querySelectorAll('.tab-btn')].map(b => b.textContent);
    expect(tabs).toEqual(['Sessions4', 'History1', 'Files']);

    expect(host.querySelector('.pinned-toggle')?.textContent).toContain('Pinned');
    expect(host.querySelector('.pinned-toggle')?.textContent).toContain('1 session');
    expect(host.querySelector('.project-toggle')?.textContent).toContain('Project folders');
    const workbox = [...host.querySelectorAll('button.machine-toggle')].find(b => b.getAttribute('title') === 'workbox')!;
    expect(workbox.textContent).toContain('2 sessions');
    expect(workbox.textContent).toContain('1 working');
    expect(workbox.textContent).toContain('Current');
    expect(workbox.getAttribute('aria-label')).toBe('Collapse dev machine workbox');

    // 右侧时间列：英文短形式；状态灯三态与 README 一致
    expect(row('/srv/api').textContent).toContain('5m');
    expect(row('/srv/web').textContent).toContain('3h');
    expect(row('/data/train').textContent).toContain('now');
    const light = (cwd: string) => row(cwd).querySelector('span[title]')?.getAttribute('title');
    expect(light('/srv/api')).toBe('working');
    expect(light('/data/train')).toBe('done · waiting for you');
    expect(light('/srv/web')).toBe('needs your confirmation');
    expect(SESSION_WORKING_LABEL).toBe('working');

    expect(row('/data/eval').textContent).toContain('Shared');
    expect(row('/data/eval').querySelector('[title="Shared by bob"]')).not.toBeNull();
    expect(row('/srv/api').querySelector('.sess-stop')?.getAttribute('title')).toBe('Stop this session');
    expect(row('/data/train').querySelector('button[aria-label="Unpin train"]')).not.toBeNull();

    expect(host.textContent).not.toMatch(HAN);
  });

  test('context menus and the history tab are English', async () => {
    renderTabs({ onViewMessages: () => {} });
    await act(async () => {
      row('/srv/api').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
    });
    const menuText = document.body.textContent || '';
    expect(menuText).toContain('Pin');
    expect(menuText).toContain('View messages');
    expect(menuText).toContain('Rename');
    expect(menuText).toContain('research');
    expect(document.querySelector('[role="menuitem"] [data-icon="folder"]')).toBeTruthy();
    expect(menuText).not.toMatch(HAN);

    await click(host.querySelector('.folder-row'));
    expect(host.querySelector('.folder-row')?.getAttribute('aria-label')).toBe('Folder research');

    await click([...host.querySelectorAll('.tab-btn')].find(b => b.textContent?.startsWith('History')));
    expect(host.textContent).toContain('Empty session');
    expect(buttonWithText('New')).toBeTruthy();
    expect(buttonWithText('Resume')).toBeTruthy();
    expect(host.textContent).not.toMatch(HAN);
  });

  test('a tree rendered in Chinese switches to English in place', () => {
    chooseLocale('zh-CN');
    renderTabs();
    expect(host.querySelector('.tab-btn')?.textContent).toBe('会话4');
    expect(row('/srv/api').querySelector('span[title]')?.getAttribute('title')).toBe('工作中');
    expect(host.querySelector('.project-toggle')?.textContent).toContain('项目文件夹');

    act(() => chooseLocale('en'));
    expect(host.querySelector('.tab-btn')?.textContent).toBe('Sessions4');
    expect(row('/srv/api').querySelector('span[title]')?.getAttribute('title')).toBe('working');
    expect(row('/data/train').textContent).toContain('now');
    expect(SESSION_WORKING_LABEL).toBe('working');
    expect(host.textContent).not.toMatch(HAN);
  });
});

// ── 工具函数（桌面与手机共用） ────────────────────────────────

describe('shared session helpers in English', () => {
  test('stop prompt, stop error, git tooltip and deep link failures', () => {
    const session = { machineId: 'workbox', sessionId: 'api', cwd: '/srv/api', tool: 'claude' };
    expect(stopSessionPrompt('workbox', session, 'api')).toBe('Stop "workbox:api"? The claude process running in it will be terminated.');
    expect(stopErrorText('Machine unavailable')).toBe('Could not stop the session: the dev machine is offline');
    expect(stopErrorText(undefined)).toBe('Could not stop the session: unknown error');
    const git = getSessionGitLabel({ git: { repoName: 'hare', repoRoot: '/srv/hare', branch: null, head: 'abc1234', linked: true, worktree: 'wt-a', root: '/srv/wt-a' } });
    expect(git?.title).toBe('Repository: hare (/srv/hare)\nDetached HEAD: abc1234\nWorktree: wt-a (/srv/wt-a)');
    expect(sessionLightTitle(false)).toBe('done · waiting for you');
    expect(deepLinkFailureMessage({ machineId: 'laptop-a', sessionId: 'api' }, [])).toBe('Dev machine "laptop-a" is offline, so session "api" cannot be opened');
  });

  test('message badge titles count in English', () => {
    act(() => root.render(
      <ThemeContext.Provider value={DARK}>
        <Badge badge={{ unread: 1, awaiting: true, queued: 2, queuedReasons: ['busy', 'typing'] }} />
      </ThemeContext.Provider>,
    ));
    const titles = [...host.querySelectorAll('[title]')].map(e => e.getAttribute('title'));
    expect(titles).toEqual([
      '1 unread message between sessions',
      'A delivered message is waiting for a reply',
      '2 messages queued: busy; typing',
    ]);
    expect(host.querySelector('[aria-label="1 unread message"]')).not.toBeNull();
  });
});

// ── 共享窗口、提示、懒加载面板 ────────────────────────────────

describe('dialogs and notices in English', () => {
  test('session sharing dialog', async () => {
    const state = { machineId: 'workbox', sessionId: 'api', owner: 'alice', users: [], availableUsers: ['alice', 'bob'] };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => state })));
    await act(async () => root.render(<Sharing token="tok" session={{ machineId: 'workbox', sessionId: 'api', cwd: '/srv/api' }} onClose={() => {}} />));
    expect(host.querySelector('h2')?.textContent).toBe('Share session');
    expect(host.textContent).toContain('Not shared with anyone yet');
    expect(host.querySelector('label')?.textContent).toBe('Share with');
    expect(host.querySelector('option')?.textContent).toBe('Choose a user');
    expect(host.textContent).not.toMatch(HAN);
  });

  test('notice stack defaults and the reload prompt of a missing chunk', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const missingUrl = './__deleted-by-deploy-i18n.js';
    const Missing = lazyPanel(() => import(/* @vite-ignore */ missingUrl));
    await act(async () => root.render(
      <ThemeContext.Provider value={DARK}>
        <Notices notices={[{ id: 1, text: 'deployed', kind: 'info', sticky: true, onAction: () => {} }]} onDismiss={() => {}} />
        <Lazy onReload={() => {}}><Missing /></Lazy>
      </ThemeContext.Provider>,
    ));
    for (let i = 0; i < 20 && !host.querySelector('[role="alert"]'); i += 1) {
      await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    }
    expect(buttonWithText('OK')).toBeTruthy();
    expect(host.querySelector('button[aria-label="Dismiss notice"]')).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Page updated, click to reload');
    expect(host.textContent).not.toMatch(HAN);
  });
});

// ── 整个桌面版 Dashboard ──────────────────────────────────────

describe('desktop Dashboard frame in English', () => {
  let restoreHost: () => void;
  beforeEach(() => {
    localStorage.setItem('token', 'tok');
    restoreHost = installDashboardHost();
  });
  afterEach(() => restoreHost());

  const ws = () => FakeWebSocket.instances.at(-1)!;

  test('sidebar, top bar, empty state, machine picker and server error notices', async () => {
    await act(async () => { root.render(<App />); });
    await act(async () => { ws().open(); });
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/w' }, { machineId: 'gpubox1', defaultWorkDir: '/w' }] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'api', cwd: '/srv/api', tool: 'claude' }] });
      ws().emit({ type: 'active_sessions', machineId: 'gpubox1', sessions: [{ sessionId: 'train', cwd: '/data/train', tool: 'bash' }, { sessionId: 'eval', cwd: '/data/eval', tool: 'bash' }] });
    });

    expect(host.textContent).toContain('Pick a session or start a new terminal');
    expect(host.querySelector('button[aria-label="Change password"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Sign out"]')).not.toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Views"]')?.textContent).toBe('DocsTerminalPixelUsage');
    expect(buttonWithText('Docs')?.getAttribute('title')).toBe('Open a session first');
    const options = [...host.querySelectorAll('select option')].map(o => o.textContent);
    // 机器下拉的会话数来自 sessions 消息（这里没推），两台都是 0
    expect(options).toEqual(['All dev machines', 'gpubox1 (0 sessions)', 'workbox (0 sessions)']);

    await act(async () => { ws().emit({ type: 'rename_error', error: 'name taken' }); });
    expect(host.textContent).toContain('Rename failed: name taken');
    expect(host.textContent).not.toMatch(HAN);

    // 折叠成窄条：英文短名，完整名字在 title / aria-label
    await click(host.querySelector('button[title="Collapse sidebar"]'));
    const rail = [...host.querySelectorAll('button.sidebar-btn')].map(b => [b.getAttribute('aria-label'), b.textContent]);
    expect(rail).toEqual(expect.arrayContaining([['Terminal', 'Term'], ['Sessions', 'Sessions'], ['Docs', 'Docs']]));
    expect(host.textContent).not.toMatch(HAN);
  });
});
