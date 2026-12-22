// 手机版交互细节的端到端回归（与桌面版 dashboard-interaction 对应）：首屏连接中、重连横幅、
// 停止 / 改名的确认与回显、标签页标题里的等待数、断线时的输入。MobileShell 及其子组件全是真组件，
// 替身只有宿主 API（tests/support/dashboard-harness.js）。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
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
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
  vi.useRealTimers();
});

const ws = () => FakeWebSocket.instances.at(-1);

async function mount() {
  await act(async () => {
    root.render(<ThemeContext.Provider value={DARK}>
      <MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} />
    </ThemeContext.Provider>);
  });
}

const MACHINE = { machineId: 'workbox', defaultWorkDir: '/work' };
const SESSION = { sessionId: 'main', cwd: '/work/alpha', tool: 'bash' };
const sent = (type) => ws().sent.filter(m => m.type === type);
const decode = (m) => new TextDecoder().decode(Uint8Array.from(atob(m.data), c => c.charCodeAt(0)));
const click = (el) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
const button = (text) => [...host.querySelectorAll('button')].find(b => b.textContent === text);

async function feed(machines = [MACHINE]) {
  await act(async () => {
    ws().emit({ type: 'machine_list', machines });
    if (machines.length) ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [SESSION] });
  });
}

/** 连上、点开一个会话的终端 */
async function openSession() {
  await mount();
  await act(async () => { ws().open(); });
  await feed();
  const row = [...host.querySelectorAll('div')].find(d => d.style.borderLeft && d.textContent.includes('/work/alpha'));
  click(row);
  await act(() => vi.dynamicImportSettled());
  expect(sent('open_terminal')).toHaveLength(1);
}

describe('首屏连接中', () => {
  test('还没收到开发机列表时显示「连接中…」，不说没有在线的开发机', async () => {
    FakeWebSocket.startConnecting = true;
    await mount();
    expect(host.querySelector('.empty-sessions')).toBeNull();
    expect([...host.querySelectorAll('[role="status"]')].some(el => el.textContent.includes('连接中…'))).toBe(true);
    await act(async () => { ws().open(); ws().emit({ type: 'machine_list', machines: [] }); });
    expect(host.querySelector('.empty-sessions')?.textContent).toContain('没有在线的开发机');
  });
});

describe('重连横幅', () => {
  test('倒计时 + 立即重连', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    await mount();
    await act(async () => { ws().open(); });
    FakeWebSocket.startConnecting = true;
    await act(async () => { ws().close(); });
    await act(async () => { vi.advanceTimersByTime(1000); });
    const before = FakeWebSocket.instances.length;
    await act(async () => { ws().close(); });
    const banner = host.querySelector('.reconnect-banner');
    expect(banner.textContent).toContain('2 秒后重试');
    await act(async () => { [...banner.querySelectorAll('button')].find(b => b.textContent === '立即重连').click(); });
    expect(FakeWebSocket.instances.length).toBe(before + 1);
  });
});

describe('断线期间的输入', () => {
  test('⌨ 直连时开发机掉线：按键先暂存并提示，键盘不收起；回来后按原顺序只发一次', async () => {
    await openSession();
    click(button('直连'));
    const ta = host.querySelector('.xterm-helper-textarea');
    await feed([]);
    expect(ta.hasAttribute('readonly')).toBe(false);
    act(() => { for (const key of 'ls') fireKey(ta, 'keydown', { key, keyCode: key.toUpperCase().charCodeAt(0) }); });
    expect(sent('terminal_input')).toEqual([]);
    expect(host.querySelector('.pending-input-notice').textContent).toBe('未连接，输入会在重连后发送');
    await feed();
    expect(sent('terminal_input').map(decode)).toEqual(['l', 's']);
    expect(host.querySelector('.pending-input-notice')).toBeNull();
  });

  test('输入框断线时只读但不失焦', async () => {
    await openSession();
    const composer = host.querySelector('textarea[aria-label="终端输入框"]');
    act(() => composer.focus());
    await feed([]);
    expect(composer.readOnly).toBe(true);
    expect(composer.getAttribute('aria-disabled')).toBe('true');
    expect(document.activeElement).toBe(composer);
  });
});
