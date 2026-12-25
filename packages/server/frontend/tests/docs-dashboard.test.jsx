// 桌面版 Dashboard 里的「文档」入口：按钮在哪、面板怎么和终端并排、状态怎么记、路径怎么交给 agent。
// 与其它 Dashboard 用例同一做法（support/dashboard-harness.js）：App / Dashboard / 面板全是真组件、事件真派发，
// 只有宿主的 WebSocket 构造器是替身，用来看 Dashboard 发了什么、并替 relay 回话。
// 面板本身对着真 relay + 真 daemon + 真文件的端到端在 docs-panel.test.jsx。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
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
  localStorage.setItem('token', 'tok');
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const sent = (type) => ws().sent.filter(m => m.type === type);
const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
const item = (cwd) => {
  // 有仓库的行上不写目录，悬停提示的最后一行总是它
  const el = Array.from(host.querySelectorAll('.sess-item')).find(d => d.querySelector('.sess-name').title.split('\n').at(-1) === cwd);
  if (!el) throw new Error(`找不到 cwd 为「${cwd}」的会话行`);
  return el;
};
const docsButton = () => Array.from(host.querySelectorAll('button.view-pill')).find(b => b.textContent.includes('文档'));
const viewPill = (text) => Array.from(host.querySelectorAll('button.view-pill')).find(b => b.textContent.includes(text));
const shell = () => host.querySelector('[data-docs-shell]');
const button = (text) => Array.from(host.querySelectorAll('button')).find(b => b.textContent.trim() === text);
const stored = () => JSON.parse(localStorage.getItem('hare-docs-panel'));
/** 并排时面板的宽度（px）。样式是 min(<宽度>px, 100% - 320px)：窗口窄的时候由后一项兜住，给终端留够 320 */
function sideWidth() {
  const m = /^min\((\d+)px, (?:calc\()?100% - 320px\)?\)$/.exec(shell().style.width);
  if (!m) throw new Error(`面板宽度的写法变了：${shell().style.width}`);
  return Number(m[1]);
}
function visibleComposer() {
  return Array.from(host.querySelectorAll('textarea[aria-label="终端输入框"]')).find((ta) => {
    for (let el = ta; el; el = el.parentElement) if (el.style?.display === 'none') return false;
    return true;
  });
}

async function waitFor(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const hit = fn();
    if (hit) return hit;
    if (Date.now() > end) throw new Error(`超时：${what}`);
    await act(async () => { await sleep(20); });
  }
}

/** 登录、连上、两台机器各一个会话：mA 的在 git 工作区的子目录里，mB 的不在仓库里。 */
async function boot() {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }] });
    ws().emit({
      type: 'active_sessions', machineId: 'mA',
      sessions: [{ sessionId: 'alpha', cwd: '/proj/a/src', tool: 'claude', git: { root: '/proj/a', repoRoot: '/proj/a', repoName: 'a', branch: 'main', head: 'abc1234', linked: false, worktree: null } }],
    });
    ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'beta', cwd: '/plain/b', tool: 'bash' }] });
  });
}

const DOCS_A = {
  type: 'project_docs', machineId: 'mA', cwd: '/proj/a', root: '/proj/a', git: true, capsHit: [], limits: {},
  docs: [
    { path: 'README.md', kind: 'md', group: 'core', pinned: true, size: 20, mtime: 1_700_000_000_000, git: 'clean' },
    { path: 'docs/my plan.md', kind: 'md', group: 'docs', pinned: false, size: 30, mtime: 1_700_000_000_000, git: 'untracked' },
  ],
};

/** 打开 mA 的会话并点开文档面板，替 relay 回清单和第一篇的正文。 */
async function openDocsForA() {
  await click(item('/proj/a/src'));
  await click(docsButton());
  const req = await waitFor(() => sent('list_project_docs')[0], '面板去要文档清单');
  await act(async () => { ws().emit({ ...DOCS_A, requestId: req.requestId }); });
  const read = await waitFor(() => sent('read_file').find(m => m.path === '/proj/a/README.md'), '面板去读第一篇');
  await act(async () => { ws().emit({ ...read, type: 'file_content', content: '# A 项目\n', mtime: 1, size: 9 }); });
  await waitFor(() => host.querySelector('.md-body h1'), '第一篇渲染出来');
  return req;
}

describe('「文档」按钮', () => {
  test('和「终端 / 像素 / 用量」那一排在一起；没有打开的会话时不可用', async () => {
    await boot();
    const btn = docsButton();
    // 图标是 SVG（src/icons），不是表情字符：按钮里的文字只剩名字
    expect(btn.textContent.trim()).toBe('文档');
    expect(btn.querySelector('svg[data-icon="book"]')).toBeTruthy();
    expect(btn.parentElement).toBe(viewPill('终端').parentElement);
    // 这一排在左侧栏里（和「折叠侧边栏」按钮同一个容器），不在顶栏
    const group = btn.parentElement;
    expect(group.getAttribute('aria-label')).toBe('视图切换');
    const collapse = host.querySelector('button[title="折叠侧边栏"]');
    expect(collapse.parentElement.contains(group)).toBe(true);
    expect(host.querySelectorAll('[aria-label="视图切换"]').length).toBe(1);
    // 侧栏折叠成窄条：按钮还在，图标下面带名字
    await click(collapse);
    const rail = Array.from(host.querySelectorAll('[aria-label="视图切换"] button'))
      .map(b => [b.textContent.trim(), b.getAttribute('aria-label'), b.querySelector('svg')?.getAttribute('data-icon')]);
    expect(rail).toEqual([['文档', '文档', 'book'], ['终端', '终端', 'terminal'], ['像素', '像素', 'gamepad'], ['用量', '用量', 'chart']]);
    // 窄条下半截：点「目录」展开侧栏并进入目录页签
    const railBtn = (name) => Array.from(host.querySelectorAll('button.sidebar-btn')).find(b => b.getAttribute('aria-label') === name);
    expect(['会话', '目录'].map(n => [railBtn(n).textContent, railBtn(n).querySelector('svg')?.getAttribute('data-icon')]))
      .toEqual([['会话', 'sessions'], ['目录', 'folder']]);
    expect(railBtn('历史')).toBeUndefined();
    await click(railBtn('目录'));
    expect(host.querySelector('button[title="折叠侧边栏"]')).toBeTruthy();
    expect(host.querySelector('button.tab-btn[aria-pressed="true"]').textContent).toBe('目录');
    await click(Array.from(host.querySelectorAll('button.tab-btn')).find(b => b.textContent.startsWith('会话')));
    expect(docsButton().textContent.trim()).toBe('文档');
    expect(btn.disabled).toBe(true);
    expect(btn.title).toBe('先打开一个会话');
    await click(btn);
    expect(shell()).toBeNull();
    expect(sent('list_project_docs')).toEqual([]);

    await click(item('/proj/a/src'));
    expect(docsButton().disabled).toBe(false);
    expect(docsButton().getAttribute('aria-pressed')).toBe('false');
  });

  test('点开：面板和终端并排（终端还在、还能用），按会话所在 git 工作区的顶层去要清单', async () => {
    await boot();
    const req = await openDocsForA();
    expect(req).toEqual({ type: 'list_project_docs', machineId: 'mA', cwd: '/proj/a', requestId: req.requestId });
    expect(req.requestId).toMatch(/^doc-\d+-[a-z0-9]+$/);

    expect(shell().getAttribute('data-docs-shell')).toBe('side');
    expect(docsButton().getAttribute('aria-pressed')).toBe('true');
    // 框只给正在看的那一页；开着的文档只是字变成强调色
    expect(docsButton().style.borderColor).toBe('transparent');
    expect(docsButton().style.color).toBe(viewPill('终端').style.color);
    expect(viewPill('终端').style.borderColor).not.toBe('transparent');
    // 并排：面板定宽、不是盖在上面的浮层；终端的输入框照常可见
    expect(shell().style.position).toBe('relative');
    expect(sideWidth()).toBe(520);
    // 终端在懒加载分块里，测试机忙时可能比文档面板晚到：等它出来
    expect(await waitFor(() => visibleComposer(), '终端输入框')).toBeTruthy();
    expect(host.querySelector('.md-body h1').textContent).toBe('A 项目');
    // 清单上的标记
    expect(host.querySelector('[data-doc-path="docs/my plan.md"] [data-doc-git]').textContent).toBe('新文件');

    await click(docsButton());
    expect(shell()).toBeNull();
    expect(docsButton().getAttribute('aria-pressed')).toBe('false');
  });

  test('不在仓库里的会话：按会话目录去要；切换会话，面板跟着换项目', async () => {
    await boot();
    await openDocsForA();
    await click(item('/plain/b'));
    const req = await waitFor(() => sent('list_project_docs').find(m => m.machineId === 'mB'), '按新会话重新要清单');
    expect(req.cwd).toBe('/plain/b');
    // 上一个项目的文档不留在面板里
    const panel = () => host.querySelector('.docs-panel[data-active="true"]');
    expect(panel().querySelector('.md-body')).toBeNull();
    expect(panel().textContent).toContain('正在读取文档清单…');
    // 切回来：还是刚才那份，没有重新读
    const reads = sent('read_file').length;
    await click(item('/proj/a/src'));
    expect(panel().querySelector('.md-body h1').textContent).toBe('A 项目');
    expect(sent('read_file').length).toBe(reads);
  });

  test('在别的视图里点「文档」：回到终端视图并把面板打开', async () => {
    await boot();
    await click(item('/proj/a/src'));
    await click(viewPill('用量'));
    expect(shell()).toBeNull();
    await click(docsButton());
    await waitFor(() => shell(), '面板打开');
    expect(visibleComposer()).toBeTruthy();
    // 已经开着时从别的视图点：只是回来，不关掉
    await click(viewPill('用量'));
    expect(shell()).toBeNull();
    await click(docsButton());
    await waitFor(() => shell(), '面板还开着');
    expect(stored().open).toBe(true);
  });
});

describe('面板的摆法', () => {
  test('开关、展开状态按浏览器记住：重新进页面，打开会话后面板还在原来的样子', async () => {
    await boot();
    await openDocsForA();
    expect(stored()).toEqual({ open: true, expanded: false, width: 520 });
    await click(button('展开'));
    expect(shell().getAttribute('data-docs-shell')).toBe('expanded');
    expect(shell().style.position).toBe('absolute');
    expect(stored().expanded).toBe(true);
    // 展开时终端在下面原样挂着（没有被卸载）
    expect(host.querySelectorAll('textarea[aria-label="终端输入框"]').length).toBe(1);

    act(() => root.unmount());
    root = createRoot(host);
    await boot();
    // openTerminals 也存在 localStorage 里：会话标签恢复了，面板跟着恢复成展开的
    await click(item('/proj/a/src'));
    await waitFor(() => shell(), '面板自动恢复');
    expect(shell().getAttribute('data-docs-shell')).toBe('expanded');
    await click(await waitFor(() => button('并排'), '「并排」按钮'));
    expect(shell().getAttribute('data-docs-shell')).toBe('side');
    // 页面上有好几个 ✕（关标签、关面板）：按名字找面板自己的那个
    await click(host.querySelector('button[aria-label="收起右侧面板"]'));
    expect(shell()).toBeNull();
    expect(stored()).toEqual({ open: false, expanded: false, width: 520 });
  });

  test('拖动分隔条调宽度：最窄 320，至少给终端留 320，松手后保存', async () => {
    await boot();
    await openDocsForA();
    // jsdom 没有布局：给「终端 + 面板」那一行一个 1200 宽、右边缘在 1400 的位置
    const rowEl = shell().parentElement;
    rowEl.getBoundingClientRect = () => ({ left: 200, right: 1400, top: 0, bottom: 800, width: 1200, height: 800, x: 200, y: 0 });
    const handle = shell().querySelector('[title="拖动调整宽度，双击回到一半"]');
    // 拖动中宽度按帧直接写到外壳上（见 useDocsPanelLayout）：每次移动后等一帧再看
    const pointer = (target, type, clientX) => act(async () => {
      target.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX }));
      await new Promise(resolve => requestAnimationFrame(() => resolve()));
    });

    await pointer(handle, 'pointerdown', 880);
    await pointer(window, 'pointermove', 700);
    expect(sideWidth()).toBe(700);
    expect(stored().width).toBe(520);                    // 拖动过程中不落盘
    await pointer(window, 'pointermove', 1390);           // 拖到几乎贴右边：不小于 320
    expect(sideWidth()).toBe(320);
    await pointer(window, 'pointermove', 100);            // 拖过左边界：给终端留 320
    expect(sideWidth()).toBe(880);
    await pointer(window, 'pointerup', 100);
    expect(stored().width).toBe(880);
    // 松手之后再动鼠标不再改宽度
    await pointer(window, 'pointermove', 900);
    expect(sideWidth()).toBe(880);
  });
});

describe('分隔条可以用键盘调', () => {
  test('文档面板的分隔条是 role=separator：← 变宽、→ 变窄，夹在 320 和「给终端留 320」之间', async () => {
    await boot();
    await openDocsForA();
    const rowEl = shell().parentElement;
    rowEl.getBoundingClientRect = () => ({ left: 200, right: 1400, top: 0, bottom: 800, width: 1200, height: 800, x: 200, y: 0 });
    const handle = shell().querySelector('[role="separator"]');
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.tabIndex).toBe(0);
    expect(handle.getAttribute('aria-label')).toBe('文档面板宽度：拖动或用左右方向键调整');
    const key = (k) => act(async () => { handle.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); });
    const before = sideWidth();
    await key('ArrowLeft');
    expect(sideWidth()).toBe(before + 16);
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(before + 16);
    await key('ArrowRight');
    await key('ArrowRight');
    expect(sideWidth()).toBe(before - 16);
    for (let i = 0; i < 80; i += 1) await key('ArrowLeft');
    expect(sideWidth()).toBe(880);
    expect(stored().width).toBe(880);
  });
});

describe('把路径给 agent', () => {
  test('带引号的路径加一个空格进当前会话的终端输入，没有回车', async () => {
    await boot();
    await openDocsForA();
    await click(host.querySelector('[data-doc-path="docs/my plan.md"]'));
    const read = await waitFor(() => sent('read_file').find(m => m.path === '/proj/a/docs/my plan.md'), '读第二篇');
    await act(async () => { ws().emit({ ...read, type: 'file_content', content: '# 计划\n', mtime: 2, size: 9 }); });
    await waitFor(() => host.querySelector('.md-body h1')?.textContent === '计划', '第二篇渲染出来');

    const before = ws().sent.length;
    await click(button('把路径给 agent'));
    const after = ws().sent.slice(before).filter(m => m.type === 'terminal_input');
    expect(after.map(m => [m.type, m.machineId, m.sessionId])).toEqual([
      ['terminal_input', 'mA', 'alpha'],
    ]);
    const typed = decode(after[0].data);
    expect(typed).toBe("'/proj/a/docs/my plan.md' ");
    expect(typed).not.toMatch(/[\r\n]/);
    expect(host.textContent).toContain('路径已放进终端输入，还没有回车');
  });

  test('没有特殊字符的路径不加引号', async () => {
    await boot();
    await openDocsForA();
    await click(button('把路径给 agent'));
    expect(decode(sent('terminal_input').at(-1).data)).toBe('/proj/a/README.md ');
  });

  test('连接断着的时候点：不装作放进去了，给出没连上的提示', async () => {
    await boot();
    await openDocsForA();
    FakeWebSocket.startConnecting = true;       // 断线后的新连接停在握手中
    await act(async () => { ws().close(); });
    const inputsBefore = FakeWebSocket.instances.flatMap(s => s.sent).filter(m => m.type === 'terminal_input').length;
    await click(button('把路径给 agent'));
    expect(FakeWebSocket.instances.flatMap(s => s.sent).filter(m => m.type === 'terminal_input').length).toBe(inputsBefore);
    expect(host.textContent).toContain('还没连上服务器，稍后再试');
    expect(host.textContent).not.toContain('路径已放进终端输入');
  });
});

describe('StrictMode 下 keptPanels 生命周期', () => {
  test('不在 render 期间更新状态，且关闭终端后清理对应的面板挂载', async () => {
    const errors = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => { errors.push(args.map(String).join(' ')); });
    try {
      await act(async () => { root.render(<StrictMode><App /></StrictMode>); });
      await act(async () => { ws().open(); });
      await act(async () => {
        ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }] });
        ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'alpha', cwd: '/proj/a/src', tool: 'claude' }] });
        ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'beta', cwd: '/plain/b', tool: 'bash' }] });
      });
      await click(item('/proj/a/src'));
      await click(docsButton());
      await waitFor(() => host.querySelectorAll('.docs-panel').length === 1, 'alpha 面板挂起');
      await click(item('/plain/b'));
      await waitFor(() => host.querySelectorAll('.docs-panel').length === 2, 'beta 面板挂起');

      // 停掉 alpha 后其已缓存的面板必须被卸载清理
      await act(async () => { ws().emit({ type: 'session_stopped', machineId: 'mA', sessionId: 'alpha' }); });
      await waitFor(() => host.querySelectorAll('.docs-panel').length === 1, 'alpha 面板随会话关闭卸载');
      expect(errors.filter(e => /Cannot update a component|while rendering/i.test(e))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
});
