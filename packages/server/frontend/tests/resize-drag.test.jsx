// 拖侧栏 / 文档面板分隔条：拖动过程中不能每个 pointermove 都让整页重渲染（会话多、终端多时就是拖不动的来源）。
// 拖动中按帧直接改那一列的宽度，只在跨过会改变布局的阈值（侧栏折叠 / 紧凑、面板宽排版）时提交一次，
// 松手才写 state 与 localStorage。App 及以下全是真组件；替身只有宿主 API（support/dashboard-harness.js），
// jsdom 没有布局，文档面板那一行的尺寸由用例给。
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { act, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host, root, restoreHost, commits;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok');
  restoreHost = installDashboardHost();
  commits = 0;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const pointer = (target, type, clientX) => act(async () => {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX }));
});
const nextFrame = () => act(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
/** 并排时面板的宽度（px）。样式是 min(<宽度>px, 100% - 320px)（jsdom 会把 calc() 规范化掉） */
function sideWidth(shell) {
  const m = /^min\((\d+)px, (?:calc\()?100% - 320px\)?\)$/.exec(shell.style.width);
  if (!m) throw new Error(`面板宽度的写法变了：${shell.style.width}`);
  return Number(m[1]);
}

async function boot() {
  await act(async () => { root.render(<Profiler id="app" onRender={() => { commits++; }}><App /></Profiler>); });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
    ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'alpha', cwd: '/proj/a', tool: 'claude' }] });
  });
}

/** 页面打开满一秒会自己更新一次（Dashboard 的 waited）。数提交次数之前先等它过去。 */
const settled = () => act(() => sleep(1000));

describe('侧栏', () => {
  test('30 个 pointermove 零提交、松手一次提交；拖动中按帧改宽度，松手后宽度与记忆正确', async () => {
    await boot();
    await settled();
    const sidebar = host.querySelector('.workspace-sidebar');
    const handle = sidebar.querySelector(':scope > [style*="col-resize"]');
    await pointer(handle, 'pointerdown', 250);
    commits = 0;
    for (let x = 251; x <= 280; x++) await pointer(window, 'pointermove', x);
    await nextFrame();
    expect(commits).toBe(0);
    expect(sidebar.style.width).toBe('280px');
    expect(localStorage.getItem('sidebar-width')).toBeNull();
    await pointer(window, 'pointerup', 280);
    expect(commits).toBe(1);
    expect(sidebar.style.width).toBe('280px');
    expect(localStorage.getItem('sidebar-width')).toBe('280');
    expect(localStorage.getItem('sidebar-collapsed')).toBe('false');
    // 松手之后再动鼠标不再改宽度
    await pointer(window, 'pointermove', 300);
    await nextFrame();
    expect(sidebar.style.width).toBe('280px');
  });

  test('跨过紧凑阈值、拖进折叠区时立刻换布局；松手时最后一帧没画也按松手位置落定', async () => {
    await boot();
    const sidebar = host.querySelector('.workspace-sidebar');
    const handle = sidebar.querySelector(':scope > [style*="col-resize"]');
    await pointer(handle, 'pointerdown', 250);
    await pointer(window, 'pointermove', 230);
    expect(sidebar.classList.contains('sidebar-compact')).toBe(true);
    await pointer(window, 'pointermove', 100);
    expect(host.querySelector('button[title="展开侧边栏"]')).toBeTruthy();
    await pointer(window, 'pointermove', 300);
    await pointer(window, 'pointerup', 300);
    expect(sidebar.classList.contains('sidebar-compact')).toBe(false);
    expect(sidebar.style.width).toBe('300px');
    expect(localStorage.getItem('sidebar-width')).toBe('300');
    expect(localStorage.getItem('sidebar-collapsed')).toBe('false');
  });
});

describe('文档面板', () => {
  async function openSidePanel() {
    await boot();
    await act(async () => { host.querySelector('.sess-item').dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    const docs = Array.from(host.querySelectorAll('button.view-pill')).find(b => b.textContent.includes('文档'));
    await act(async () => { docs.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    let request;
    for (let i = 0; i < 250 && !(request = ws().sent.find(m => m.type === 'list_project_docs')); i++) {
      await act(async () => { await sleep(20); });
    }
    await act(async () => {
      ws().emit({ ...request, type: 'project_docs', root: '/proj/a', git: false, capsHit: [], limits: {},
        docs: [{ path: 'README.md', kind: 'md', group: 'core', pinned: true, size: 9, mtime: 1, git: 'clean' }] });
    });
    // 面板会接着读第一篇：也替开发机回了，等它渲染完，拖动期间不再有别的更新
    let read;
    for (let i = 0; i < 250 && !(read = ws().sent.find(m => m.type === 'read_file')); i++) {
      await act(async () => { await sleep(20); });
    }
    await act(async () => { ws().emit({ ...read, type: 'file_content', content: '# A\n', mtime: 1, size: 4 }); });
    for (let i = 0; i < 250 && !host.querySelector('[data-docs-shell="side"] .md-body h1'); i++) {
      await act(async () => { await sleep(20); });
    }
    const shell = host.querySelector('[data-docs-shell="side"]');
    shell.parentElement.getBoundingClientRect = () => ({ left: 200, right: 1400, top: 0, bottom: 800, width: 1200, height: 800, x: 200, y: 0 });
    return { shell, handle: shell.querySelector('[title="拖动调整宽度，双击回到一半"]') };
  }

  test('30 个 pointermove 零提交、松手一次提交；拖动中按帧改宽度，松手后才落盘', async () => {
    const { shell, handle } = await openSidePanel();
    await settled();
    const before = localStorage.getItem('hare-docs-panel');
    await pointer(handle, 'pointerdown', 880);
    commits = 0;
    for (let x = 879; x >= 850; x--) await pointer(window, 'pointermove', x);
    await nextFrame();
    expect(commits).toBe(0);
    expect(sideWidth(shell)).toBe(550);
    expect(localStorage.getItem('hare-docs-panel')).toBe(before);
    await pointer(window, 'pointerup', 850);
    expect(commits).toBe(1);
    expect(sideWidth(shell)).toBe(550);
    expect(JSON.parse(localStorage.getItem('hare-docs-panel'))).toMatchObject({ width: 550, sized: true });
  });

  test('拖过宽排版阈值时立刻换成左侧清单', async () => {
    const { shell, handle } = await openSidePanel();
    // 宽排版时清单在左边、定宽 260
    const wide = () => Boolean(shell.querySelector('[style*="width: 260px"]'));
    expect(wide()).toBe(false);
    await pointer(handle, 'pointerdown', 880);
    await pointer(window, 'pointermove', 600);   // 1400 - 600 = 800 ≥ 760
    expect(wide()).toBe(true);
    await pointer(window, 'pointerup', 600);
    expect(sideWidth(shell)).toBe(800);
  });
});
