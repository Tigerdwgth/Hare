// 桌面版交互细节的端到端回归：首屏连接中、重连横幅、快捷键与焦点、停止 / 改名的确认与回显、
// 标签页标题里的等待数、触屏与键盘可达。App → Dashboard → 侧栏 / 终端全是真组件，
// 替身只有宿主 API（tests/support/dashboard-harness.js）。

import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost, confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';
import { openSettings, settingOption, settingValue } from './support/settings';
import { fireKey } from './setup-jsdom.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let restoreHost;

// 终端面板是懒加载的，第一次 import 要现转译 xterm 那一串模块：机器忙时能有好几秒。
// 先在这里加载好，别让这段时间算进第一条打开终端的用例的超时里
beforeAll(async () => { await import('../src/TerminalPanel.jsx'); }, 60_000);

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
const heading = () => host.querySelector('[data-terminal-heading]');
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
  // 面板显示后 100ms 会量尺寸并把焦点交给终端（TerminalPanel 的 visible 效应）：等它做完，免得和后面的焦点断言抢
  await act(async () => { await sleep(150); });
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
    const settings = await openSettings(host, '管理');
    const before = settingValue(settings, 'sessions-shown');
    await act(async () => { settingOption(settings, 'sessions-shown', before === 'true' ? 'false' : 'true').click(); });
    expect(settingValue(settings, 'sessions-shown')).not.toBe(before);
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

describe('终端在屏幕上时的断线提示', () => {
  const light = () => heading().querySelector('[role=img]');
  const announced = () => heading().querySelector('[role=status]').textContent;
  /** 断开，之后的重连都停在握手里 */
  async function drop() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    FakeWebSocket.startConnecting = true;
    await act(async () => { ws().close(); });
  }
  const pass = ms => act(async () => { vi.advanceTimersByTime(ms); });

  test('两秒之内只有灯变灰；之后写在标题行里，可以立即重连；没有横幅。换到用量页时马上换成横幅', async () => {
    await openSession();
    expect([light().style.background, light().getAttribute('aria-label')]).not.toEqual(['', null]);
    const [lit, said] = [light().outerHTML, light().getAttribute('aria-label')];
    await drop();
    await pass(1000);
    await act(async () => { ws().close(); });
    expect(light().outerHTML).not.toBe(lit);
    expect(light().getAttribute('aria-label')).toBe(said);
    expect(heading().textContent).toContain(said);
    expect(heading().textContent).not.toContain('没连上');
    await pass(1000);
    expect(heading().textContent).toContain('没连上，1 秒后重试');
    expect(announced()).toBe('没连上');   // 倒数不念
    expect(host.querySelector('.reconnect-banner')).toBeNull();

    const before = FakeWebSocket.instances.length;
    await act(async () => { [...heading().querySelectorAll('button')].find(b => b.textContent === '立即重连').click(); });
    expect(FakeWebSocket.instances.length).toBe(before + 1);
    expect(heading().textContent).toContain('正在重连…');
    expect([...heading().querySelectorAll('button')].find(b => b.textContent === '立即重连').disabled).toBe(true);

    await act(async () => { host.querySelector('.view-switcher button[aria-label="用量"]').click(); });
    expect(host.querySelector('.reconnect-banner').textContent).toContain('连接中断，正在重连…');
    await act(async () => { host.querySelector('.view-switcher button[aria-label="终端"]').click(); });
    expect(host.querySelector('.reconnect-banner')).toBeNull();
    expect(heading().textContent).toContain('正在重连…');
    await act(async () => { ws().open(); });
    expect(heading().textContent).not.toContain('正在重连…');
  });

  test('开发机离线：五秒之内不说它不在线，之后写在标题行里，终端上面没有横幅', async () => {
    await openSession();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const said = light().getAttribute('aria-label');
    await act(async () => { ws().emit({ type: 'machine_list', machines: [] }); });
    expect(light().getAttribute('aria-label')).toBe(said);
    await pass(2000);
    expect(heading().textContent).toContain('正在连接会话');
    await pass(3000);
    expect(heading().textContent).toContain('workbox 不在线');
    expect(announced()).toBe('workbox 不在线');
    expect(host.querySelector('.reconnect-banner')).toBeNull();
    expect(item('/w/a')).toBeUndefined();
  });

  test('开发机没报会话之前，停止和改名都不发，说一声没连上；断线前打开的确认框也一样', async () => {
    await openSession();
    const refused = () => [...host.querySelectorAll('[role=status]')].filter(el => el.textContent.includes('还没连上服务器，稍后再试')).length;
    await act(async () => { heading().querySelector('button[aria-label="停止会话"]').click(); });
    await act(async () => { ws().emit({ type: 'machine_list', machines: [] }); });
    await act(async () => { confirmDialogButton('confirm').click(); });
    expect(refused()).toBe(1);
    await act(async () => { item('/w/a').querySelector('button[title="停止此会话"]').click(); });
    expect(confirmDialog()).toBeNull();
    await act(async () => { item('/w/a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => { [...document.querySelectorAll('.hare-pop > div')].find(el => el.textContent === '重命名').click(); });
    const name = item('/w/a').querySelector('input');
    name.value = 'api';
    await act(async () => { name.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    expect([sent('stop_terminal'), sent('rename_session')]).toEqual([[], []]);
    expect(refused()).toBeGreaterThan(0);
  });

  test('开发机没报会话之前，切换模型、停止和迁移都按不了', async () => {
    await openSession();
    const stop = () => heading().querySelector('button[aria-label="停止会话"]');
    expect(stop().disabled).toBe(false);
    await drop();
    await pass(1000);
    await act(async () => { ws().open(); ws().emit({ type: 'machine_list', machines: [MACHINE] }); });
    expect(stop().disabled).toBe(true);
    await act(async () => { ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [SESSION] }); });
    expect(stop().disabled).toBe(false);
  });
});

describe('断线期间的输入', () => {
  test('开发机掉线时终端里敲的字先暂存并提示，回来后按原顺序只发一次；输入框照样能打字', async () => {
    await openSession();
    const composer = host.querySelector('textarea[aria-label="终端输入框"]');
    act(() => composer.focus());
    await act(async () => { ws().emit({ type: 'machine_list', machines: [] }); });
    expect([composer.disabled, composer.readOnly, composer.hasAttribute('aria-disabled')]).toEqual([false, false, false]);
    expect(document.activeElement).toBe(composer);

    typeInTerminal('ls');
    expect(sent('terminal_input')).toEqual([]);
    const notice = host.querySelector('.pending-input-notice');
    expect(notice.getAttribute('role')).toBe('status');
    expect(notice.textContent).toBe('未连接，已存下 2 个字，重连后自动发送，不用重打');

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

  test('会话结束后：标题行写明，掉线时存下的和之后敲的字都不留，同名会话回来也不补发', async () => {
    await openSession();
    const list = async sessions => act(async () => {
      ws().emit({ type: 'machine_list', machines: [MACHINE] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions });
    });
    await act(async () => { ws().emit({ type: 'machine_list', machines: [] }); });
    typeInTerminal('ls');
    expect(host.querySelector('.pending-input-notice')).not.toBeNull();
    await list([]);
    expect(heading().textContent).toContain('已结束');
    expect(host.querySelector('textarea[aria-label="终端输入框"]').placeholder).toBe('会话已结束或不可见');
    expect(host.querySelector('textarea[aria-label="终端输入框"]').readOnly).toBe(true);
    expect(host.querySelector('.pending-input-notice')).toBeNull();
    typeInTerminal('rm');
    expect(host.querySelector('.pending-input-notice')).toBeNull();
    await list([SESSION]);
    expect(heading().textContent).not.toContain('已结束');
    typeInTerminal('x');
    expect(sent('terminal_input').map(decode)).toEqual(['x']);
  });

  test('刚发的一句没等到回话连接就断了：人切到别的会话、会话又改了名，字回到它自己的输入框，回去看时才提示', async () => {
    await openSession();
    const box = () => [...host.querySelectorAll('textarea[aria-label="终端输入框"]')].find(el => el.checkVisibility?.() ?? el.closest('[style*="display: none"]') === null);
    const write = text => act(async () => {
      box().value = text;
      box().dispatchEvent(new window.Event('input', { bubbles: true }));
      fireKey(box(), 'keydown', { key: 'Enter' });
    });
    await act(async () => {
      ws().emit({ type: 'whoami', role: 'user', username: 'alice', features: ['ping/1'] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [SESSION, { ...SESSION, sessionId: 'other', cwd: '/w/b' }] });
    });
    await write('到了的');
    await act(async () => { ws().emit({ type: 'pong' }); });
    await write('没到的');
    expect(sent('terminal_input').map(decode)).toEqual(['到了的', '\r', '没到的', '\r']);
    await act(async () => { item('/w/b').click(); });
    await act(async () => { ws().emit({ type: 'session_renamed', machineId: 'workbox', oldSessionId: 'main', newSessionId: 'renamed' }); });
    await act(async () => { ws().close(); });
    expect(box().value).toBe('');
    await act(async () => { item('/w/a').click(); });
    expect(box().value).toBe('没到的');
    expect(box().parentElement.querySelector('[data-composer-notice]').textContent).toContain('可能没送到');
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
  async function openRename() {
    await act(async () => item('/w/a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await act(async () => { [...document.querySelectorAll('.hare-pop > div')].find(el => el.textContent === '重命名').click(); });
    return item('/w/a').querySelector('input');
  }
  async function rename(value) {
    const input = await openRename();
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

  test('自动命名的会话：改名框里预填的是目录名，没改就回车或点到别处都不发改名', async () => {
    await render();
    await act(async () => { ws().open(); });
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [MACHINE] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ ...SESSION, sessionId: 'cc-1' }] });
    });
    let input = await openRename();
    expect(input.value).toBe('a');
    await act(async () => { input.blur(); });
    expect(item('/w/a').querySelector('input')).toBeNull();
    input = await openRename();
    await act(async () => { fireKey(input, 'keydown', { key: 'Enter' }); });
    expect(item('/w/a').querySelector('input')).toBeNull();
    expect(sent('rename_session')).toEqual([]);

    input = await openRename();
    input.value = 'api';
    await act(async () => { input.blur(); });
    expect(sent('rename_session')).toEqual([{ type: 'rename_session', machineId: 'workbox', sessionId: 'cc-1', newName: 'api' }]);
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

describe('快捷键与焦点', () => {
  const TWO = [
    { sessionId: 'alpha', cwd: '/w/alpha', tool: 'bash', owner: 'alice' },
    { sessionId: 'beta', cwd: '/w/beta', tool: 'bash', owner: 'alice' },
  ];
  async function feedTwo(sessions = TWO) {
    await render();
    await act(async () => { ws().open(); });
    await act(async () => {
      ws().emit({ type: 'whoami', role: 'user', username: 'alice' });
      ws().emit({ type: 'machine_list', machines: [MACHINE] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions });
    });
  }
  const rowKeys = () => [...host.querySelectorAll('.sess-item[data-session-key]')]
    .filter(row => !row.closest('.needs-you')).map(row => row.dataset.sessionKey);
  const search = () => host.querySelector('input[type="search"]');
  const press = (target, init) => act(() => { fireKey(target, 'keydown', init); });
  const opened = () => sent('open_terminal').map(m => `${m.machineId}::${m.sessionId}`);

  test('点当前会话的行：焦点回到它的终端', async () => {
    await openSession();
    act(() => search().focus());
    expect(document.activeElement).toBe(search());
    await act(async () => { item('/w/a').querySelector('.sess-name').click(); });
    expect(document.activeElement.closest('.xterm')).not.toBeNull();
    expect(sent('open_terminal')).toHaveLength(1);
  });

  test('Ctrl+K 聚焦会话搜索（侧栏收着也先摊开）；焦点在终端里时 Ctrl+K 归终端', async () => {
    await openSession();
    act(() => document.activeElement.blur());
    await act(async () => { host.querySelector('button[title="折叠侧边栏"]').click(); });
    expect(search()).toBeNull();
    press(document.body, { key: 'k', code: 'KeyK', ctrlKey: true });
    expect(document.activeElement).toBe(search());

    const xterm = host.querySelector('.xterm-helper-textarea');
    act(() => xterm.focus());
    const ev = await act(async () => fireKey(xterm, 'keydown', { key: 'k', code: 'KeyK', ctrlKey: true, keyCode: 75 }));
    expect(document.activeElement).toBe(xterm);
    expect(ev).toBeDefined();
    expect(sent('terminal_input').map(decode)).toEqual(['\x0b']);
  });

  test('Mac 上 ⌘K 在终端里也聚焦搜索', async () => {
    const platform = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    try {
      await openSession();
      const xterm = host.querySelector('.xterm-helper-textarea');
      act(() => xterm.focus());
      press(xterm, { key: 'k', code: 'KeyK', metaKey: true });
      expect(document.activeElement).toBe(search());
      expect(sent('terminal_input')).toEqual([]);
    } finally {
      platform.mockRestore();
    }
  });

  test('搜索框回车打开第一条结果（并拦下默认动作），↑↓ 在结果间移动', async () => {
    await feedTwo();
    const input = search();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    await act(async () => { input.focus(); setter.call(input, 'beta'); input.dispatchEvent(new Event('input', { bubbles: true })); });
    press(input, { key: 'ArrowDown', code: 'ArrowDown' });
    expect(document.activeElement.closest('.sess-item').dataset.sessionKey).toBe('workbox::beta');
    press(document.activeElement, { key: 'ArrowUp', code: 'ArrowUp' });
    expect(document.activeElement).toBe(input);
    let enter;
    await act(async () => { enter = fireKey(input, 'keydown', { key: 'Enter', code: 'Enter' }); });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(enter.defaultPrevented).toBe(true);
    expect(opened()).toEqual(['workbox::beta']);
  });

  test('Alt+Shift+↓ / Alt+Shift+↑ 按侧栏顺序切会话，在终端里也生效', async () => {
    await feedTwo();
    const keys = rowKeys();
    expect(keys).toHaveLength(2);
    press(document.body, { key: 'ArrowDown', code: 'ArrowDown', altKey: true, shiftKey: true });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(opened()).toEqual([keys[0]]);
    const xterm = host.querySelector('.xterm-helper-textarea');
    act(() => xterm.focus());
    press(xterm, { key: 'ArrowDown', code: 'ArrowDown', altKey: true, shiftKey: true });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(opened()).toEqual([keys[0], keys[1]]);
    expect(sent('terminal_input')).toEqual([]);
    press(document.body, { key: 'ArrowUp', code: 'ArrowUp', altKey: true, shiftKey: true });
    expect(host.querySelector('[data-terminal-heading] strong').textContent).toBe(keys[0].split('::')[1]);
  });

  test('Alt+J 跳到下一个需要你处理的会话', async () => {
    await feedTwo([
      { sessionId: 'alpha', cwd: '/w/alpha', tool: 'bash', owner: 'alice' },
      { sessionId: 'beta', cwd: '/w/beta', tool: 'bash', owner: 'alice', statusPhase: 'permission', statusAt: 5 },
    ]);
    press(document.body, { key: '∆', code: 'KeyJ', altKey: true });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(opened()).toEqual(['workbox::beta']);
  });

  test('开着确认框时快捷键不动作', async () => {
    await feedTwo();
    await act(async () => { item('/w/alpha').querySelector('button.sess-stop').click(); });
    expect(confirmDialog()).not.toBeNull();
    press(document.body, { key: 'ArrowDown', code: 'ArrowDown', altKey: true, shiftKey: true });
    expect(opened()).toEqual([]);
  });
});

describe('触屏与可访问性', () => {
  function stubHoverNone() {
    return vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query === '(hover: none)', media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
    }));
  }

  test('触屏（hover: none）：每行常驻「⋯」打开同一个菜单，停止按钮常驻', async () => {
    const media = stubHoverNone();
    try {
      await openSession();
      const more = item('/w/a').querySelector('button[aria-haspopup="menu"]');
      expect(more.getAttribute('aria-label')).toBe('main 的操作');
      const stop = item('/w/a').querySelector('button.sess-stop');
      expect(stop.style.opacity).toBe('1');
      expect(stop.style.pointerEvents).toBe('auto');
      await act(async () => { more.click(); });
      const menu = document.querySelector('[role="menu"]');
      expect(menu).not.toBeNull();
      expect(menu.textContent).toContain('重命名');
      expect(sent('open_terminal')).toHaveLength(1);   // 点「⋯」不会顺带打开 / 切换会话
    } finally {
      media.mockRestore();
    }
  });

  test('有悬停的设备上没有「⋯」，停止按钮平时隐藏', async () => {
    await openSession();
    expect(item('/w/a').querySelector('button[aria-haspopup="menu"]')).toBeNull();
    expect(item('/w/a').querySelector('button.sess-stop').style.opacity).toBe('0');
  });

  test('侧栏分隔条是 role=separator，→ 变宽、← 变窄，并记住宽度', async () => {
    await openSession();
    const handle = host.querySelector('[role="separator"][aria-label="侧栏宽度：拖动或用左右方向键调整，双击恢复默认"]');
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.tabIndex).toBe(0);
    const before = Number(handle.getAttribute('aria-valuenow'));
    await act(async () => { fireKey(handle, 'keydown', { key: 'ArrowRight', code: 'ArrowRight' }); });
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(before + 16);
    expect(localStorage.getItem('sidebar-width')).toBe(String(before + 16));
    await act(async () => { fireKey(handle, 'keydown', { key: 'ArrowLeft', code: 'ArrowLeft' }); });
    await act(async () => { fireKey(handle, 'keydown', { key: 'ArrowLeft', code: 'ArrowLeft' }); });
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(before - 16);
    for (let i = 0; i < 40; i += 1) await act(async () => { fireKey(handle, 'keydown', { key: 'ArrowLeft', code: 'ArrowLeft' }); });
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(Number(handle.getAttribute('aria-valuemin')));
    expect(host.querySelector('input[type="search"]')).not.toBeNull();   // 键盘调窄不会把侧栏收起
  });
});
