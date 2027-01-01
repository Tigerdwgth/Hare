// 手机版「项目文档」的入口接线：会话 ⋯ 里有这一项 → MobileShell 打开全屏文档页 → 按那个会话的项目去要清单
// → 「把路径给 agent」发给那个会话。与 mobile-shell.test.jsx 同一做法：组件全是真的、事件真派发，
// 只有宿主的 WebSocket 构造器是替身。文档页本身对着真 relay + 真 daemon 的用例在 docs-panel.test.jsx。
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createListPlace } from '../src/mobile/list-place';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { closeTop } from '../src/back-stack';
import MobileSessionList from '../src/mobile/MobileSessionList.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { MOBILE_OPEN_KEY } from '../src/machine-prefs.js';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const decode = (data) => new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let host;
let root;
let restoreHost;

beforeEach(() => {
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
});

const ws = () => FakeWebSocket.instances.at(-1);
const sent = (type) => ws().sent.filter(m => m.type === type);
const buttons = () => Array.from(host.querySelectorAll('button'));
const click = (el) => act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
const rowByCwd = (cwd) => {
  const el = Array.from(host.querySelectorAll('div')).find(d => d.style.borderLeft && d.querySelector('.sess-name').parentElement.title.endsWith(`\n${cwd}`));
  if (!el) throw new Error(`找不到 cwd 为「${cwd}」的会话行`);
  return el;
};
const sheetItem = (text) => buttons().find(b => b.textContent.includes(text));
const docsSheet = () => host.querySelector('[data-mobile-docs]');

async function waitFor(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const hit = fn();
    if (hit) return hit;
    if (Date.now() > end) throw new Error(`超时：${what}`);
    await act(async () => { await sleep(20); });
  }
}

const GIT_A = { root: '/work/alpha', repoRoot: '/work/alpha', repoName: 'alpha', branch: 'main', head: 'abc1234', linked: false, worktree: null };
const SESSIONS = [
  { sessionId: 'cc-one', cwd: '/work/alpha/pkg/web', git: GIT_A, isRunning: true, mtime: new Date().toISOString() },
  { sessionId: 'cc-two', cwd: '/work/beta', isRunning: false, mtime: new Date().toISOString() },
];

describe('会话 ⋯ 里的「项目文档」', () => {
  const baseProps = {
    machines: [{ machineId: 'workbox', defaultWorkDir: '/work', sessionCount: 2 }],
    sessions: SESSIONS.map(s => ({ ...s, machineId: 'workbox' })),
    openSessionKeys: new Set(),
    activeSessionKey: null,
    onOpen: () => {}, onCloseTab: () => {}, onStop: () => {}, onCreate: () => {}, onRenameSession: () => {}, onPinSession: () => {},
  };

  test('给了 onViewDocs 才有这一项；点了把整个会话交出去，面板收起', async () => {
    const viewed = [];
    await act(async () => { root.render(<ThemeContext.Provider value={DARK}><MobileSessionList place={createListPlace()} onBusy={() => {}} {...baseProps} onViewDocs={(s) => viewed.push(s)} /></ThemeContext.Provider>); });
    await click(rowByCwd('/work/alpha/pkg/web').querySelector('button[aria-label="会话操作"]'));
    const entry = sheetItem('项目文档');
    expect(entry.textContent).toContain('README、CLAUDE.md、docs/');
    await click(entry);
    expect(viewed).toHaveLength(1);
    expect([viewed[0].machineId, viewed[0].sessionId, viewed[0].git.root]).toEqual(['workbox', 'cc-one', '/work/alpha']);
    expect(sheetItem('项目文档')).toBeUndefined();          // 底部面板已收起

    await act(async () => { root.render(<ThemeContext.Provider value={DARK}><MobileSessionList place={createListPlace()} onBusy={() => {}} {...baseProps} /></ThemeContext.Provider>); });
    await click(rowByCwd('/work/alpha/pkg/web').querySelector('button[aria-label="会话操作"]'));
    expect(sheetItem('重命名')).toBeTruthy();
    expect(sheetItem('项目文档')).toBeUndefined();
  });
});

describe('MobileShell 里打开文档页', () => {
  async function boot() {
    await act(async () => {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} />
        </ThemeContext.Provider>,
      );
    });
    await act(async () => { ws().onopen?.(); });
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: SESSIONS });
    });
  }

  async function openDocs(cwd) {
    await click(rowByCwd(cwd).querySelector('button[aria-label="会话操作"]'));
    await click(sheetItem('项目文档'));
    return waitFor(() => sent('list_project_docs').at(-1), '文档页去要清单');
  }

  test('全屏打开，按会话所在 git 工作区的顶层去要清单；不在仓库里的按会话目录', async () => {
    await boot();
    const req = await openDocs('/work/alpha/pkg/web');
    expect(req).toEqual({ type: 'list_project_docs', machineId: 'workbox', cwd: '/work/alpha', requestId: req.requestId });
    const shellEl = docsSheet().closest('[data-session-show]').parentElement;
    expect(shellEl.style.position).toBe('fixed');
    expect(shellEl.style.height).toBe('var(--app-height)');
    expect(docsSheet().textContent).toContain('加载中…');

    await click(buttons().find(b => b.textContent === '返回'));
    expect(docsSheet()).toBeNull();

    const second = await openDocs('/work/beta');
    expect(second.cwd).toBe('/work/beta');
    expect(second.requestId).not.toBe(req.requestId);
  });

  test('清单 → 文档 → 把路径给 agent：路径发给点开文档页的那个会话（不回车）', async () => {
    await boot();
    const req = await openDocs('/work/alpha/pkg/web');
    await act(async () => {
      ws().emit({
        type: 'project_docs', machineId: 'workbox', requestId: req.requestId, cwd: '/work/alpha', root: '/work/alpha', git: true, capsHit: [], limits: {},
        docs: [{ path: 'CLAUDE.md', kind: 'md', group: 'core', pinned: true, size: 10, mtime: 1_700_000_000_000, git: 'modified' }],
      });
    });
    const docRow = await waitFor(() => host.querySelector('[data-doc-path="CLAUDE.md"]'), '清单出来');
    expect(docRow.querySelector('[data-doc-git]').textContent).toBe('改过未提交');
    await click(docRow);
    const read = await waitFor(() => sent('read_file').find(m => m.path === '/work/alpha/CLAUDE.md'), '去读正文');
    await act(async () => { ws().emit({ ...read, type: 'file_content', content: '# 规矩\n', mtime: 1, size: 9 }); });
    await waitFor(() => host.querySelector('.md-body h1')?.textContent === '规矩', '正文渲染出来');

    await click(buttons().find(b => b.textContent.trim() === '把路径给 agent'));
    const input = sent('terminal_input').at(-1);
    expect([input.machineId, input.sessionId, decode(input.data)]).toEqual(['workbox', 'cc-one', '/work/alpha/CLAUDE.md ']);

    // 返回键：文档 → 清单 → 关掉整页
    await act(async () => { closeTop(); });
    expect(host.querySelector('[data-doc-path="CLAUDE.md"]')).not.toBeNull();
    await act(async () => { closeTop(); });
    expect(docsSheet()).toBeNull();
  });

  // 藏了一分钟的标签和从没露过面的一样，开发机那边没有 PTY：发过去的字只留几秒
  test.each([['有标签', ['cc-two', 'cc-one']], ['没标签', ['cc-two']]])('把路径给没在看的会话（%s）：它的终端跟着打开，文档页留着', async (_, tabs) => {
    localStorage.setItem(MOBILE_OPEN_KEY, JSON.stringify(tabs.map(sessionId => ({ machineId: 'workbox', sessionId, cwd: '/work', command: ['claude'] }))));
    await boot();
    await waitFor(() => sent('open_terminal').length === 1, '当前会话的终端打开');
    await click(host.querySelector('button[aria-label="会话列表"]'));
    const req = await openDocs('/work/alpha/pkg/web');
    await act(async () => {
      ws().emit({
        type: 'project_docs', machineId: 'workbox', requestId: req.requestId, cwd: '/work/alpha', root: '/work/alpha', git: true, capsHit: [], limits: {},
        docs: [{ path: 'CLAUDE.md', kind: 'md', group: 'core', pinned: true, size: 10, mtime: 1_700_000_000_000, git: null }],
      });
    });
    await click(await waitFor(() => host.querySelector('[data-doc-path="CLAUDE.md"]'), '清单出来'));
    const read = await waitFor(() => sent('read_file').find(m => m.path === '/work/alpha/CLAUDE.md'), '去读正文');
    await act(async () => { ws().emit({ ...read, type: 'file_content', content: '# 规矩', mtime: 1, size: 9 }); });
    await click(await waitFor(() => buttons().find(b => b.textContent.trim() === '把路径给 agent'), '正文渲染出来'));
    await waitFor(() => sent('open_terminal').some(m => m.sessionId === 'cc-one'), '收到路径的会话打开终端');
    expect(sent('terminal_input').at(-1).sessionId).toBe('cc-one');
    expect(docsSheet()).not.toBeNull();
  });
});
