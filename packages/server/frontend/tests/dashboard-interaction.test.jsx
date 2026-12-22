// 桌面版交互细节的端到端回归：首屏连接中、重连横幅、快捷键与焦点、停止 / 改名的确认与回显、
// 标签页标题里的等待数、触屏与键盘可达。App → Dashboard → 侧栏 / 终端全是真组件，
// 替身只有宿主 API（tests/support/dashboard-harness.js）。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let restoreHost;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok-alice');
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
  vi.useRealTimers();
});

const ws = () => FakeWebSocket.instances.at(-1);

async function render() {
  await act(async () => { root.render(<App />); });
}

describe('首屏连接中', () => {
  test('还没收到开发机列表时显示「连接中…」，不说没有在线的开发机', async () => {
    FakeWebSocket.startConnecting = true;
    await render();
    expect(host.querySelector('.empty-sessions')).toBeNull();
    const status = [...host.querySelectorAll('[role="status"]')].find(el => el.textContent.includes('连接中…'));
    expect(status).toBeTruthy();
    await act(async () => { ws().open(); });
    expect(host.querySelector('.empty-sessions')).toBeNull();
    await act(async () => { ws().emit({ type: 'machine_list', machines: [] }); });
    expect(host.querySelector('.empty-sessions')?.textContent).toContain('没有在线的开发机');
  });

  test('管理员切「只看我的」时列表不闪成空态', async () => {
    await render();
    await act(async () => {
      ws().emit({ type: 'whoami', role: 'admin', username: 'alice' });
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/w' }] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'main', cwd: '/w/a', owner: 'alice' }] });
    });
    const toggle = [...host.querySelectorAll('button.view-pill')].find(b => /只看我的|全部会话/.test(b.textContent));
    await act(async () => { toggle.click(); });
    expect(host.querySelector('.empty-sessions')).toBeNull();
    expect([...host.querySelectorAll('.sess-item')].some(row => row.textContent.includes('main'))).toBe(true);
  });
});

describe('重连横幅', () => {
  test('显示倒计时；退避涨到 8 秒后点「立即重连」马上新建连接', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    await render();
    // 连续断 3 次：1s、2s、4s 之后，下一次等 8 秒
    for (const wait of [1000, 2000, 4000]) {
      FakeWebSocket.startConnecting = true;
      const before = FakeWebSocket.instances.length;
      await act(async () => { ws().close(); });
      await act(async () => { vi.advanceTimersByTime(wait); });
      expect(FakeWebSocket.instances.length).toBe(before + 1);
    }
    const before = FakeWebSocket.instances.length;
    await act(async () => { ws().close(); });
    const banner = host.querySelector('.reconnect-banner');
    expect(banner.textContent).toContain('8 秒后重试');
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(banner.textContent).toContain('5 秒后重试');
    const now = [...banner.querySelectorAll('button')].find(b => b.textContent === '立即重连');
    await act(async () => { now.click(); });
    expect(FakeWebSocket.instances.length).toBe(before + 1);
  });
});
