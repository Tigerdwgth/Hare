// 桌面版交互细节的端到端回归：首屏连接中、重连横幅、快捷键与焦点、停止 / 改名的确认与回显、
// 标签页标题里的等待数、触屏与键盘可达。App → Dashboard → 侧栏 / 终端全是真组件，
// 替身只有宿主 API（tests/support/dashboard-harness.js）。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost, confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';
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

describe('停止与改名的确认和回显', () => {
  const stopBtn = () => item('/w/a').querySelector('button.sess-stop');
  const rowName = (cwd) => item(cwd).querySelector('.sess-name').textContent;
  async function feedSessions() {
    await render();
    await act(async () => { ws().open(); });
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [MACHINE] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [SESSION] });
    });
  }
  async function rename(value) {
    await act(async () => item('/w/a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await act(async () => { [...document.querySelectorAll('.hare-pop > div')].find(el => el.textContent === '重命名').click(); });
    const input = item('/w/a').querySelector('input');
    input.value = value;
    await act(async () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
  }

  test('停止用应用内确认框；确认后行上显示「停止中…」、按钮禁用，stop_terminal 只发一次', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm');
    await openSession();
    await act(async () => { stopBtn().click(); });
    expect(nativeConfirm).not.toHaveBeenCalled();
    expect(confirmDialog().textContent).toContain('确定停止「workbox:main」？里面运行的 bash 进程将被终止。');
    await act(async () => { confirmDialogButton('confirm').click(); });
    expect(confirmDialog()).toBeNull();
    expect(sent('stop_terminal')).toEqual([{ type: 'stop_terminal', machineId: 'workbox', sessionId: 'main' }]);
    expect(stopBtn().disabled).toBe(true);
    expect(item('/w/a').querySelector('.sess-stopping').textContent).toBe('停止中…');
    expect(host.querySelector('[data-terminal-heading] button[aria-label="停止会话"]').disabled).toBe(true);
    await act(async () => { stopBtn().click(); });
    expect(confirmDialog()).toBeNull();
    expect(sent('stop_terminal')).toHaveLength(1);
    await act(async () => { ws().emit({ type: 'session_stopped', machineId: 'workbox', sessionId: 'main' }); });
    expect(item('/w/a')).toBeUndefined();
    nativeConfirm.mockRestore();
  });

  test('停止失败或超时：撤掉「停止中…」，超时提示一句', async () => {
    await feedSessions();
    await act(async () => { stopBtn().click(); });
    await act(async () => { confirmDialogButton('confirm').click(); });
    await act(async () => { ws().emit({ type: 'pty_error', action: 'stop_terminal', machineId: 'workbox', sessionId: 'main', code: 'stop_failed', params: { detail: 'Permission denied' } }); });
    expect(stopBtn().disabled).toBe(false);
    expect(item('/w/a').querySelector('.sess-stopping')).toBeNull();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => { stopBtn().click(); });
    await act(async () => { confirmDialogButton('confirm').click(); });
    expect(stopBtn().disabled).toBe(true);
    await act(async () => { vi.advanceTimersByTime(20_000); });
    expect(stopBtn().disabled).toBe(false);
    expect(host.textContent).toContain('停止会话没有回应');
  });

  test('改名先显示新名（按开发机的规则规整）；失败显示回原名并提示', async () => {
    await feedSessions();
    await rename('fix login.bug');
    expect(sent('rename_session')).toEqual([{ type: 'rename_session', machineId: 'workbox', sessionId: 'main', newName: 'fix login.bug' }]);
    expect(rowName('/w/a')).toBe('fix-login-bug');
    await act(async () => { ws().emit({ type: 'rename_error', machineId: 'workbox', sessionId: 'main', code: 'rename_name_taken', params: { name: 'fix-login-bug' } }); });
    expect(rowName('/w/a')).toBe('main');
    expect(host.textContent).toContain('重命名失败');
  });

  test('改名成功：新名一直显示到新会话出现，旧名不会闪回来', async () => {
    await feedSessions();
    await rename('api');
    expect(rowName('/w/a')).toBe('api');
    await act(async () => {
      ws().emit({ type: 'session_renamed', machineId: 'workbox', oldSessionId: 'main', newSessionId: 'api' });
      ws().emit({ type: 'session_action_succeeded', action: 'rename_session' });
    });
    expect(rowName('/w/a')).toBe('api');
    await act(async () => { ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ ...SESSION, sessionId: 'api' }] }); });
    expect(rowName('/w/a')).toBe('api');
    expect([...host.querySelectorAll('.sess-item')]).toHaveLength(1);
  });

  test('改名没回音或断线：显示回原名', async () => {
    await feedSessions();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await rename('later');
    expect(rowName('/w/a')).toBe('later');
    await act(async () => { vi.advanceTimersByTime(20_000); });
    expect(rowName('/w/a')).toBe('main');
    expect(host.textContent).toContain('改名没有回应');

    await rename('again');
    expect(rowName('/w/a')).toBe('again');
    await act(async () => { ws().close(); });
    expect(rowName('/w/a')).toBe('main');
  });

  test('没连上时点停止直接提示，不弹确认框', async () => {
    await feedSessions();
    FakeWebSocket.startConnecting = true;
    await act(async () => { ws().close(); });
    await act(async () => { stopBtn().click(); });
    expect(confirmDialog()).toBeNull();
    expect(host.textContent).toContain('还没连上服务器，稍后再试');
  });
});

describe('标签页标题与图标', () => {
  function addIconLinks() {
    const ico = Object.assign(document.createElement('link'), { rel: 'icon' });
    ico.setAttribute('href', '/favicon.ico');
    ico.setAttribute('sizes', '32x32');
    const svg = Object.assign(document.createElement('link'), { rel: 'icon', type: 'image/svg+xml' });
    svg.setAttribute('href', '/favicon.svg');
    document.head.append(ico, svg);
    return [ico, svg];
  }

  test('两个会话等你处理：标题以 (2) 开头，切到用量页也保留；图标带圆点，处理完换回原样', async () => {
    const links = addIconLinks();
    try {
      await render();
      await act(async () => { ws().open(); });
      await act(async () => {
        ws().emit({ type: 'whoami', role: 'user', username: 'alice' });
        ws().emit({ type: 'machine_list', machines: [MACHINE] });
        ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
          { sessionId: 'a', cwd: '/w/a', owner: 'alice', statusPhase: 'permission', statusAt: 2 },
          { sessionId: 'b', cwd: '/w/b', owner: 'alice', statusPhase: 'question', statusAt: 1 },
          { sessionId: 'c', cwd: '/w/c', owner: 'alice', statusPhase: 'working', statusAt: 1 },
        ] });
      });
      expect(document.title).toMatch(/^\(2\) /);
      expect(links.map(l => l.getAttribute('href'))).toEqual([
        new URL('/favicon-alert.svg', location.href).href, new URL('/favicon-alert.svg', location.href).href,
      ]);
      await act(async () => { host.querySelector('.view-switcher button[aria-label="用量"]').click(); });
      expect(document.title).toBe('(2) 用量 — Hare');
      await act(async () => {
        ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
          { sessionId: 'a', cwd: '/w/a', owner: 'alice', statusPhase: 'working', statusAt: 3 },
          { sessionId: 'b', cwd: '/w/b', owner: 'alice', statusPhase: 'working', statusAt: 3 },
        ] });
      });
      expect(document.title).toBe('用量 — Hare');
      expect(links.map(l => l.getAttribute('href'))).toEqual(['/favicon.ico', '/favicon.svg']);
      expect(links[0].hasAttribute('type')).toBe(false);
    } finally {
      for (const link of links) link.remove();
    }
  });
});
