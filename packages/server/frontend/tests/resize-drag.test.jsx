// 拖侧栏的分隔条：拖动过程中不能每个 pointermove 都让整页重渲染（会话多、终端多时就是拖不动的来源）。
// 拖动中按帧直接改那一列的宽度，只在跨过会改变布局的阈值（侧栏折叠 / 紧凑）时提交一次，
// 松手才写 state 与 localStorage。App 及以下全是真组件；替身只有宿主 API（support/dashboard-harness.js）。
// 左右两边之间的分隔条（文档面板、左右分屏）在 tests/split-view-browser.test.mts。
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
