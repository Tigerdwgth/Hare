// 桌面版交互细节的端到端回归：首屏连接中、重连横幅、快捷键与焦点、停止 / 改名的确认与回显、
// 标签页标题里的等待数、触屏与键盘可达。App → Dashboard → 侧栏 / 终端全是真组件，
// 替身只有宿主 API（tests/support/dashboard-harness.js）。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { fireKey } from './setup-jsdom.js';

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

const sent = (type, socket = ws()) => socket.sent.filter(m => m.type === type);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const item = (text) => [...host.querySelectorAll('.sess-item')].find(row => row.textContent.includes(text));
const decode = (m) => new TextDecoder().decode(Uint8Array.from(atob(m.data), c => c.charCodeAt(0)));
const MACHINE = { machineId: 'workbox', defaultWorkDir: '/w' };
const SESSION = { sessionId: 'main', cwd: '/w/a', tool: 'bash' };

/** 连上、推一台机器和一个会话，点开它的终端 */
async function openSession() {
  await render();
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [MACHINE] });
    ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [SESSION] });
  });
  await act(async () => { item('/w/a').click(); });
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(sent('open_terminal')).toHaveLength(1);
}

/** 往 xterm 里敲字（xterm 在 keydown 里直接发小写字母） */
function typeInTerminal(text) {
  const ta = host.querySelector('.xterm-helper-textarea');
  act(() => { for (const key of text) fireKey(ta, 'keydown', { key, keyCode: key.toUpperCase().charCodeAt(0) }); });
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

describe('断线期间的输入', () => {
  test('开发机掉线时终端里敲的字先暂存并提示，回来后按原顺序只发一次；输入框不丢焦点', async () => {
    await openSession();
    const composer = host.querySelector('textarea[aria-label="终端输入框"]');
    act(() => composer.focus());
    await act(async () => { ws().emit({ type: 'machine_list', machines: [] }); });
    expect(composer.disabled).toBe(false);
    expect(composer.readOnly).toBe(true);
    expect(composer.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(composer);

    typeInTerminal('ls');
    expect(sent('terminal_input')).toEqual([]);
    const notice = host.querySelector('.pending-input-notice');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toBe('未连接，输入会在重连后发送');

    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [MACHINE] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [SESSION] });
    });
    expect(sent('terminal_input').map(decode)).toEqual(['l', 's']);
    expect(host.querySelector('.pending-input-notice')).toBeNull();
    typeInTerminal('x');
    expect(sent('terminal_input').map(decode)).toEqual(['l', 's', 'x']);
  });

  test('relay 断线重连：暂存的字等终端在新连接上重新打开之后才发', async () => {
    await openSession();
    const first = ws();
    FakeWebSocket.startConnecting = true;
    await act(async () => { first.close(); });
    typeInTerminal('pwd');
    await act(async () => { await sleep(1100); });
    const next = ws();
    expect(next).not.toBe(first);
    await act(async () => { next.open(); await sleep(150); });
    await act(async () => {
      next.emit({ type: 'machine_list', machines: [MACHINE] });
      next.emit({ type: 'active_sessions', machineId: 'workbox', sessions: [SESSION] });
    });
    const types = next.sent.map(m => m.type).filter(t => t === 'open_terminal' || t === 'terminal_input');
    expect(types[0]).toBe('open_terminal');
    expect(sent('terminal_input', next).map(decode)).toEqual(['p', 'w', 'd']);
    expect(sent('terminal_input', first)).toEqual([]);
  });

  test('暂存超过上限：提示已满，之后的字不保存', async () => {
    await openSession();
    await act(async () => { ws().emit({ type: 'machine_list', machines: [] }); });
    const ta = host.querySelector('.xterm-helper-textarea');
    act(() => { for (let i = 0; i < 4100; i += 1) fireKey(ta, 'keydown', { key: 'a', keyCode: 65 }); });
    const notice = host.querySelector('.pending-input-notice');
    expect(notice.getAttribute('role')).toBe('alert');
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [MACHINE] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [SESSION] });
    });
    expect(sent('terminal_input')).toHaveLength(4096);
  });
});
