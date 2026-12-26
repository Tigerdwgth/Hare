// 手机版交互细节的端到端回归（与桌面版 dashboard-interaction 对应）：首屏连接中、重连横幅、
// 停止 / 改名的确认与回显、标签页标题里的等待数、断线时的输入。MobileShell 及其子组件全是真组件，
// 替身只有宿主 API（tests/support/dashboard-harness.js）。

import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { FakeWebSocket, installDashboardHost, confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';
import { fireKey } from './setup-jsdom.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let restoreHost;

// 终端面板是懒加载的，第一次 import 要现转译 xterm 那一串模块：先加载好，别算进用例的超时里
beforeAll(async () => { await import('../src/mobile/MobileTerminal.jsx'); }, 60_000);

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

async function feed(machines = [MACHINE], sessions = [SESSION]) {
  await act(async () => {
    ws().emit({ type: 'machine_list', machines });
    if (machines.length) ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions });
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
    expect(host.querySelector('.reconnect-banner')).toBeNull();   // 断开还不到两秒
    await act(async () => { vi.advanceTimersByTime(1000); });
    const banner = host.querySelector('.reconnect-banner');
    expect(banner.textContent).toContain('1 秒后重试');
    await act(async () => { [...banner.querySelectorAll('button')].find(b => b.textContent === '立即重连').click(); });
    expect(FakeWebSocket.instances.length).toBe(before + 1);
  });
});

describe('终端在屏幕上时的断线提示', () => {
  const header = () => host.querySelector('.mobile-header');
  const details = () => header().querySelector('.mobile-header-details');
  const announced = () => header().querySelector('[role=status]').textContent;

  test('两秒之内只有灯变灰；之后写在标题下面那一行，点一下马上重连；没有横幅', async () => {
    await openSession();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const shown = details().textContent, light = details().querySelector('[role=img]').outerHTML;
    expect(shown).toContain('workbox');
    FakeWebSocket.startConnecting = true;
    await act(async () => { ws().close(); });
    await act(async () => { vi.advanceTimersByTime(1000); });
    await act(async () => { ws().close(); });
    expect(details().textContent).toBe(shown);
    expect(details().querySelector('[role=img]').outerHTML).not.toBe(light);
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(details().textContent).toContain('没连上，1 秒后重试· 点这里重连');
    expect(details().textContent).not.toContain('workbox');
    expect(announced()).toBe('没连上');   // 倒数不念
    expect(host.querySelector('.reconnect-banner')).toBeNull();
    const before = FakeWebSocket.instances.length;
    click([...details().querySelectorAll('button')].find(b => b.textContent.includes('点这里重连')));
    expect(FakeWebSocket.instances.length).toBe(before + 1);
    expect(details().textContent).toContain('正在重连…');
    expect(details().textContent).not.toContain('点这里重连');
    await act(async () => { ws().open(); });
    await feed();
    expect(details().textContent).toBe(shown);
    expect(announced()).toBe('');
  });

  test('开发机离线：五秒之后写在同一行里，终端上面没有横幅；这之前停止、改名都不发', async () => {
    await openSession();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const shown = details().textContent;
    await feed([]);
    click(host.querySelector('button[aria-label="会话列表"]'));
    click(host.querySelector('.mobile-session-row button[aria-label="会话操作"]'));
    await act(() => vi.dynamicImportSettled());
    click([...document.querySelectorAll('.hare-sheet-up button')].find(b => b.textContent.includes('停止会话')));
    expect(confirmDialog()).toBeNull();
    expect(host.textContent).toContain('还没连上服务器，稍后再试');
    expect(sent('stop_terminal')).toEqual([]);
    await act(async () => { vi.advanceTimersByTime(1900); });
    expect(details().textContent).toBe(shown);
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(details().textContent).toBe('main正在连接会话');
    await act(async () => { vi.advanceTimersByTime(100); });
    expect(details().textContent).toContain('workbox 不在线');
    expect(announced()).toBe('workbox 不在线');
    expect(host.querySelector('.reconnect-banner')).toBeNull();
    expect(host.querySelector('.mobile-session-row')).toBeNull();
  });

  test('等批准的会话，开发机不在线时回答的按钮和输入框照最后知道的留着（按不动）；回来后已经不等了才收起', async () => {
    const asking = { ...SESSION, tool: 'agy', statusPhase: 'permission' };
    await openSession();
    await feed([MACHINE], [asking]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    const answers = () => host.querySelector('.terminal-permission-answers');
    const box = () => host.querySelector('textarea[data-terminal-composer]').style.padding;
    expect(answers().disabled).toBe(false);
    const padding = box();
    await feed([]);
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(details().textContent).toContain('workbox 不在线');
    expect([answers().disabled, box()]).toEqual([true, padding]);
    await feed([MACHINE], [asking]);
    expect(answers().disabled).toBe(false);
    await feed([MACHINE], [{ ...asking, statusPhase: 'idle' }]);
    expect(answers()).toBeNull();
  });

  test.each([['一直连着', false], ['开发机离开又回来', true]])('等批准的会话结束了（%s）：回答的按钮收起，只剩「会话已结束」', async (_name, absence) => {
    await openSession();
    await feed([MACHINE], [{ ...SESSION, statusPhase: 'permission' }]);
    expect(host.querySelector('.terminal-permission-answers')).not.toBeNull();
    if (absence) {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
      await feed([]);
      await act(async () => { vi.advanceTimersByTime(5000); });
    }
    await feed([MACHINE], []);
    expect(host.querySelector('.session-ended-banner')).not.toBeNull();
    expect(host.querySelector('.terminal-permission-answers')).toBeNull();
  });
});

describe('断线期间的输入', () => {
  test('⌨ 直连时开发机掉线：按键先暂存并提示，键盘不收起；回来后按原顺序只发一次', async () => {
    await openSession();
    click(host.querySelector('[role=switch]'));
    const ta = host.querySelector('.xterm-helper-textarea');
    await feed([]);
    expect(ta.hasAttribute('readonly')).toBe(false);
    act(() => { for (const key of 'ls') fireKey(ta, 'keydown', { key, keyCode: key.toUpperCase().charCodeAt(0) }); });
    expect(sent('terminal_input')).toEqual([]);
    expect(host.querySelector('.pending-input-notice').textContent).toBe('未连接，已存下 2 个字，重连后自动发送，不用重打');
    await feed();
    expect(sent('terminal_input').map(decode)).toEqual(['l', 's']);
    expect(host.querySelector('.pending-input-notice')).toBeNull();
  });

  test('⌨ 直连时会话结束：存下的和之后敲的字都不留，同名会话回来也不补发', async () => {
    await openSession();
    click(host.querySelector('[role=switch]'));
    const ta = host.querySelector('.xterm-helper-textarea');
    const type = text => act(() => { for (const key of text) fireKey(ta, 'keydown', { key, keyCode: key.toUpperCase().charCodeAt(0) }); });
    await feed([]);
    type('ls');
    expect(host.querySelector('.pending-input-notice')).not.toBeNull();
    await feed([MACHINE], []);
    expect(host.querySelector('.session-ended-banner')).not.toBeNull();
    expect(host.querySelector('.pending-input-notice')).toBeNull();
    type('rm');
    expect(host.querySelector('.pending-input-notice')).toBeNull();
    await feed();
    type('x');
    expect(sent('terminal_input').map(decode)).toEqual(['x']);
  });

  test('开发机掉线时输入框照样能打字，点发送只说没连上；会话结束了才只读', async () => {
    await openSession();
    const composer = host.querySelector('textarea[aria-label="终端输入框"]');
    act(() => composer.focus());
    await feed([]);
    expect(composer.readOnly).toBe(false);
    expect(document.activeElement).toBe(composer);
    composer.value = '稍后发';
    click(host.querySelector('.mobile-send'));
    expect(host.querySelector('[data-composer-notice]').textContent).toBe('没连上，连上后再发');
    await feed();
    expect([composer.value, sent('terminal_input')]).toEqual(['稍后发', []]);   // 不会自己发出去
    await feed([MACHINE], []);
    expect([composer.readOnly, composer.getAttribute('aria-disabled')]).toEqual([true, 'true']);
  });
});

describe('停止与改名的确认和回显', () => {
  const row = () => [...host.querySelectorAll('div')].find(d => d.style.borderLeft && d.textContent.includes('/work/alpha'));
  const pick = (text) => click([...host.querySelectorAll('button')].find(b => b.textContent.includes(text)));
  async function listed() {
    await mount();
    await act(async () => { ws().open(); });
    await feed();
  }

  test('停止：应用内确认框，确认后行上「停止中…」、菜单里不再有停止，stop_terminal 只发一次', async () => {
    const nativeConfirm = vi.spyOn(window, 'confirm');
    await listed();
    click(row().querySelector('button[aria-label="会话操作"]'));
    pick('停止会话');
    expect(nativeConfirm).not.toHaveBeenCalled();
    click(confirmDialogButton('confirm'));
    expect(confirmDialog()).toBeNull();
    expect(sent('stop_terminal')).toEqual([{ type: 'stop_terminal', machineId: 'workbox', sessionId: 'main' }]);
    expect(row().querySelector('.sess-stopping').textContent).toBe('停止中…');
    click(row().querySelector('button[aria-label="会话操作"]'));
    expect([...host.querySelectorAll('button')].some(b => b.textContent.includes('停止会话'))).toBe(false);
    expect(sent('stop_terminal')).toHaveLength(1);
    nativeConfirm.mockRestore();
  });

  test('改名先显示新名，rename_error 后显示回原名', async () => {
    await listed();
    click(row().querySelector('button[aria-label="会话操作"]'));
    pick('重命名');
    const input = host.querySelector('.hare-sheet-up input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    act(() => { setter.call(input, 'deploy now'); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
    pick('确定');
    expect(sent('rename_session')).toHaveLength(1);
    expect(row().textContent).toContain('deploy-now');
    await act(async () => { ws().emit({ type: 'rename_error', machineId: 'workbox', sessionId: 'main', code: 'rename_session_not_found', params: { sessionId: 'main' } }); });
    expect(row().textContent).not.toContain('deploy-now');
    expect(row().textContent).toContain('main');
  });
});

describe('标签页标题', () => {
  test('两个会话等你处理：标题以 (2) 开头；处理完去掉', async () => {
    await mount();
    await act(async () => { ws().open(); });
    await act(async () => {
      ws().emit({ type: 'whoami', role: 'user', username: 'alice' });
      ws().emit({ type: 'machine_list', machines: [MACHINE] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
        { sessionId: 'a', cwd: '/work/a', owner: 'alice', statusPhase: 'permission', statusAt: 2 },
        { sessionId: 'b', cwd: '/work/b', owner: 'alice', statusPhase: 'question', statusAt: 1 },
      ] });
    });
    expect(document.title).toMatch(/^\(2\) /);
    await act(async () => {
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'a', cwd: '/work/a', owner: 'alice', statusPhase: 'idle', statusAt: 3 }] });
    });
    expect(document.title).not.toMatch(/^\(/);
  });
});
