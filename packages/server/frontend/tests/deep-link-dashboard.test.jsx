// 深链接 /?open=<machineId::sessionId> 的端到端：App → Dashboard → SessionTabs / TerminalPanel 全是真组件，
// 替身只有宿主 API（见 tests/support/dashboard-harness.js）。手机版 /m?open=… 走同一个 useDeepLinkOpen。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { DEEP_LINK_NOTICE_MS, DEEP_LINK_TIMEOUT_MS, useDeepLinkOpen } from '../src/deep-link.js';
import { MOBILE_ACTIVE_KEY, MOBILE_ACTIVE_MACHINE_KEY } from '../src/machine-prefs.js';
import { LOCALE_STORAGE_KEY, bootLocale } from '../src/i18n';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { startProfileRelay } from './support/real-profile-relay.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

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
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

const ws = () => FakeWebSocket.instances.at(-1);
const sent = (type) => ws().sent.filter(m => m.type === type);
const link = (machineId, sessionId, path = '/') => `${path}?open=${encodeURIComponent(`${machineId}::${sessionId}`)}`;

async function boot(url) {
  window.history.replaceState(null, '', url);
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
}

/** 两台机器各有一个 main（同名会话：深链接必须带机器才认得准） */
async function feedTwoMachines() {
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }] });
    ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a', tool: 'bash' }] });
  });
  await act(async () => {
    ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'main', cwd: '/b', tool: 'bash' }] });
  });
}

const notices = () => Array.from(host.querySelectorAll('.hare-slide-in-right[role="status"]')).map(n => n.textContent);

describe('桌面版深链接', () => {
  test('会话陆续到达：等到那台机器的会话出现就打开它的终端，参数随即清掉', async () => {
    await boot(link('mB', 'main'));
    await feedTwoMachines();
    await act(() => vi.dynamicImportSettled());
    await act(async () => { await sleep(150); });   // TerminalPanel 注册监听后才发 open_terminal
    expect(sent('open_terminal').map(m => `${m.machineId}:${m.sessionId}`)).toEqual(['mB:main']);
    expect(host.querySelectorAll('textarea[aria-label="终端输入框"]')).toHaveLength(1);
    expect(window.location.search).toBe('');
    expect(notices()).toEqual([]);
  });

  test('会话来得晚：先说正在找，打开之后那条提示就收掉', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await boot(link('mB', 'main'));
    await act(async () => { vi.advanceTimersByTime(DEEP_LINK_NOTICE_MS); });
    expect(notices()).toEqual(['正在 mB 上找会话「main」…']);
    await feedTwoMachines();
    expect(notices()).toEqual([]);
    expect(window.location.search).toBe('');
  });

  test('已经开着的标签：切过去，不再开第二个', async () => {
    await boot('/');
    await feedTwoMachines();
    // 本页先开着 mA:main（点侧栏）
    const row = Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes('/a'));
    await act(async () => { row.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await act(async () => { root.unmount(); });
    // 同一个浏览器再从菜单栏点 mA:main（localStorage 里记着开着的标签）
    root = createRoot(host);
    FakeWebSocket.instances = [];
    await boot(link('mA', 'main'));
    await feedTwoMachines();
    await act(() => vi.dynamicImportSettled());
    await act(async () => { await sleep(150); });
    expect(host.querySelectorAll('textarea[aria-label="终端输入框"]')).toHaveLength(1);
    expect(sent('open_terminal').map(m => `${m.machineId}:${m.sessionId}`)).toEqual(['mA:main']);
  });

  test('等不到会话：超时后提示一句，不报错，参数清掉', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await boot(link('mA', 'gone'));
    await feedTwoMachines();
    expect(notices()).toEqual([]);
    await act(async () => { vi.advanceTimersByTime(DEEP_LINK_NOTICE_MS); });
    expect(notices()).toEqual(['正在 mA 上找会话「gone」…']);
    await act(async () => { vi.advanceTimersByTime(DEEP_LINK_TIMEOUT_MS); });
    expect(notices()).toEqual(['没找到会话「gone」：可能已经关掉，或不属于你']);
    expect(window.location.search).toBe('');
    expect(sent('open_terminal')).toEqual([]);
  });

  test('机器不在线：超时后说是机器不在线', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await boot(link('mOff', 'main'));
    await feedTwoMachines();
    await act(async () => { vi.advanceTimersByTime(DEEP_LINK_TIMEOUT_MS); });
    expect(notices().join('')).toContain('开发机「mOff」不在线');
  });

  test('页面开着时菜单栏只改 hash：不刷新、不重连，切到那个会话；同一个会话再点一次还能触发', async () => {
    await boot('/');
    await feedTwoMachines();
    const goto = async (machineId, sessionId) => {
      await act(async () => {
        window.location.hash = `open=${encodeURIComponent(`${machineId}::${sessionId}`)}`;
        await sleep(150);
      });
    };
    await goto('mB', 'main');
    expect(sent('open_terminal').map(m => `${m.machineId}:${m.sessionId}`)).toEqual(['mB:main']);
    expect(window.location.hash).toBe('');
    await goto('mA', 'main');
    await goto('mB', 'main');
    expect(sent('open_terminal').map(m => `${m.machineId}:${m.sessionId}`)).toEqual(['mB:main', 'mA:main']);
    const boxes = Array.from(host.querySelectorAll('textarea[aria-label="终端输入框"]'));
    expect(boxes).toHaveLength(2);
    // 终端按打开顺序排（mB、mA），不显示的那个祖先是 display:none；最后点的是 mB，应该显示第一个
    const shown = boxes.map(box => {
      for (let el = box; el && el !== host; el = el.parentElement) if (el.style.display === 'none') return false;
      return true;
    });
    expect(shown).toEqual([true, false]);
    expect(window.location.hash).toBe('');
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('hash 指向等不到的会话：超时提示，hash 清掉', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await boot('/');
    await feedTwoMachines();
    await act(async () => {
      window.history.replaceState(null, '', `/#open=${encodeURIComponent('mA::gone')}`);
      window.dispatchEvent(new window.HashChangeEvent('hashchange'));
    });
    await act(async () => { vi.advanceTimersByTime(DEEP_LINK_TIMEOUT_MS); });
    expect(notices().join('')).toContain('没找到会话「gone」');
    expect(window.location.hash).toBe('');
  });

  test('没带参数：什么都不做', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await boot('/');
    await feedTwoMachines();
    await act(async () => { vi.advanceTimersByTime(DEEP_LINK_TIMEOUT_MS); });
    expect(notices()).toEqual([]);
    expect(sent('open_terminal')).toEqual([]);
  });
});

describe('登录页收到深链接', () => {
  test('菜单栏改 hash 时正在填表：填的字还在，地址里不挂 #open，登录后打开最后点的那个会话', async () => {
    const relay = await startProfileRelay({ users: ['alice'], password: 'secret123' });
    try {
      restoreHost();
      restoreHost = installDashboardHost({ fetchImpl: (url, init) => relay.pageFetch(url, init) });
      localStorage.clear();
      localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
      bootLocale();
      const fill = (name, value) => {
        const input = host.querySelector(`input[name="${name}"]`);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      };
      window.history.replaceState(null, '', `/#open=${encodeURIComponent('mA::main')}`);
      await act(async () => { root.render(<App />); });
      expect(window.location.hash).toBe('');
      await act(async () => { fill('username', 'alice'); });
      await act(async () => {
        window.location.hash = `open=${encodeURIComponent('mB::main')}`;
        await sleep(50);
      });
      expect(window.location.hash).toBe('');
      expect(host.querySelector('input[name="username"]').value).toBe('alice');

      await act(async () => { fill('password', 'secret123'); });
      await act(async () => { host.querySelector('form').requestSubmit(); });
      await vi.waitFor(() => act(async () => { expect(ws()).toBeTruthy(); }), { timeout: 5000 });
      await act(async () => { ws().open(); });
      await feedTwoMachines();
      await act(() => vi.dynamicImportSettled());
      await act(async () => { await sleep(150); });
      expect(sent('open_terminal').map(m => `${m.machineId}:${m.sessionId}`)).toEqual(['mB:main']);
      expect(window.location.search).toBe('');
    } finally {
      await relay.close();
    }
  });
});

describe('手机版深链接', () => {
  test('新标签首次收到会话列表时 hash 同时变化，只打开最新目标', async () => {
    const opened = [];
    function SessionList({ sessions }) {
      useDeepLinkOpen({ activeSessions: sessions, onlineMachines: [], ready: true,
        onOpen: s => opened.push(s.sessionId), notify: message => { throw new Error(message); }, dismiss: () => {} });
      useLayoutEffect(() => {
        if (!sessions.length) return;
        window.history.replaceState(null, '', '/m#open=workbox%3A%3Abeta');
        window.dispatchEvent(new window.HashChangeEvent('hashchange'));
      }, [sessions]);
      return null;
    }
    await act(async () => { root.render(<SessionList sessions={[]} />); });
    await act(async () => { root.render(<SessionList sessions={[
      { machineId: 'workbox', sessionId: 'alpha' }, { machineId: 'workbox', sessionId: 'beta' },
    ]} />); });
    expect(opened).toEqual(['beta']);
    expect(window.location.hash).toBe('');
  });

  test('/m?open=…：会话出现就切到它的终端', async () => {
    window.history.replaceState(null, '', link('workbox', 'cc-two', '/m'));
    await act(async () => {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} />
        </ThemeContext.Provider>,
      );
    });
    await act(async () => { ws().open(); });
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
        { sessionId: 'cc-one', cwd: '/work/alpha', isRunning: true },
        { sessionId: 'cc-two', cwd: '/work/beta', isRunning: false },
      ] });
    });
    expect(localStorage.getItem(MOBILE_ACTIVE_KEY)).toBe('cc-two');
    expect(localStorage.getItem(MOBILE_ACTIVE_MACHINE_KEY)).toBe('workbox');
    expect(window.location.pathname + window.location.search).toBe('/m');
  });
});
