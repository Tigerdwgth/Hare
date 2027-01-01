// 手机版主界面的端到端接线：relay 推来的会话 → 列表 → 打开终端 → 切换 → 关闭 → 新建。
//
// 唯一的替身是 WebSocket 构造器（jsdom 的那个会真去连网络，测试里不可用）——
// 它是宿主 API，替的不是被测对象：useRelay / MobileShell / MobileSessionList /
// MobileTerminal 全是真组件，事件也都是真派发。

import { describe, test, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { act, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { resetScreen, setScreen } from './support/device-screen';

// 渲染计数：给两个真组件套一层计数，照原样调用真实现（「高频消息不连带终端与会话行重渲染」用）
const renders = vi.hoisted(() => ({ keyBar: 0, badge: 0 }));
vi.mock('../src/mobile/MobileKeyBar.jsx', async (load) => {
  const real = await load();
  return { ...real, default: (props) => { renders.keyBar++; return real.default(props); } };
});
vi.mock('../src/docs/ShowIndicators.tsx', async (load) => {
  const real = await load();
  return { ...real, ShowBadge: (props) => { renders.badge++; return real.ShowBadge(props); } };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** 按 WebSocket 的契约造一个可驱动的替身：既支持 onX 赋值，也支持 addEventListener。 */
class FakeWebSocket extends window.EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    super();
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  send(raw) { this.sent.push(JSON.parse(raw)); }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: '' });
  }

  /** 服务端推一条消息：onmessage 与 addEventListener 两路都要送到。 */
  emit(msg) {
    const ev = new window.MessageEvent('message', { data: JSON.stringify(msg) });
    this.onmessage?.(ev);
    this.dispatchEvent(ev);
  }
}

let host;
let root;
let origWebSocket;
let authFailed = 0;
let renewed = [];         // 改密码后 relay 补发的票
let freshToken = null;   // onAuthFailed（续期）resolve 的新票；null = 续期没换成

// beta is newer so actions on alpha must target its row, not the first row.
const SESSIONS = [
  { sessionId: 'cc-one', cwd: '/work/alpha', isRunning: true, mtime: '2026-01-01T00:00:00.000Z' },
  { sessionId: 'cc-two', cwd: '/work/beta', isRunning: false, mtime: '2026-01-01T00:00:00.001Z' },
];

function ws() { return FakeWebSocket.instances[0]; }

function mount(token = 'tok') {
  act(() => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <MobileShell token={token} onAuthFailed={async () => { authFailed += 1; return freshToken; }} onTokenRenewed={ticket => renewed.push(ticket)} isDark onToggleTheme={() => {}} />
      </ThemeContext.Provider>
    );
  });
}

/** 让 relay 把「一台在线机器 + 两个会话」推下来，这是进任何界面的前置。 */
function feedSessions(sessions = SESSIONS) {
  act(() => { ws().onopen?.(); });
  act(() => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }] });
    ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions });
  });
}

const buttons = () => Array.from(host.querySelectorAll('button'));
const byText = (t) => buttons().find(b => b.textContent === t);
const byLabel = (l) => host.querySelector(`button[aria-label="${l}"]`);
const click = (el) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
const rowByCwd = (cwd) => {
  const el = Array.from(host.querySelectorAll('div')).find(d => d.style.borderLeft && d.textContent.includes(cwd));
  if (!el) throw new Error(`找不到 cwd 为「${cwd}」的会话行`);
  return el;
};
const terminals = () => Array.from(host.querySelectorAll('.xterm'));

/** 每个终端面板的根 div —— 可见性（display: flex / none）切在它身上。 */
function terminalPanels() {
  return terminals().map((x) => {
    let el = x;
    while (el && !(el.style && (el.style.display === 'flex' || el.style.display === 'none'))) el = el.parentElement;
    return el;
  });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  authFailed = 0;
  renewed = [];
  freshToken = null;
  localStorage.clear();
  FakeWebSocket.instances = [];
  origWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  window.WebSocket = FakeWebSocket;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  globalThis.WebSocket = origWebSocket;
  window.WebSocket = origWebSocket;
});

describe('连接', () => {
  afterEach(() => { vi.useRealTimers(); });

  test('带着 token 连 /ws，并按偏好带上 ownOnly', () => {
    mount();
    expect(ws()).toBeTruthy();
    expect(ws().url).toContain('/ws?token=tok');
    expect(ws().url).toMatch(/ownOnly=[01]/);
  });

  test('token 含 + / = & 特殊字符时在 /ws URL 中正确编码', () => {
    const special = 'tok+a/b=c&d';
    mount(special);
    expect(ws().url).toContain('token=tok%2Ba%2Fb%3Dc%26d');
    expect(new URL(ws().url).searchParams.get('token')).toBe(special);
  });

  test('relay 判 token 失效（4001）→ 交给续期逻辑，不立刻重连', () => {
    mount();
    act(() => { ws().onopen?.(); });
    act(() => { ws().onclose?.({ code: 4001, reason: 'Unauthorized' }); });
    expect(authFailed).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  // 换到的新票用在重连上，由 session-refresh-wiring.test.jsx 经真 App 验（这里的 token 属性不随续期变）
  test('握手就被拒（新 relay 回 HTTP 401，浏览器只看到没连上就 1006）→ 同样先交给续期，续期回来再重连', async () => {
    vi.useFakeTimers();
    mount();
    await act(async () => { ws().onclose?.({ code: 1006, reason: '' }); });
    expect(authFailed).toBe(1);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('连上过再断（1006）：不续期，直接按退避重连', () => {
    vi.useFakeTimers();
    mount();
    act(() => { ws().onopen?.(); });
    act(() => { ws().onclose?.({ code: 1006, reason: '' }); });
    expect(authFailed).toBe(0);
    act(() => { vi.advanceTimersByTime(1000); });
    expect(FakeWebSocket.instances).toHaveLength(2);
  });
});

// 手机锁屏 / 切后台时网络常断，连续重连失败会把退避推到 30s。用户切回来那一刻
// 不能再干等剩下的延迟 —— 「连接中断」横幅挂半分钟，看起来就是终端卡死了。
describe('切回前台 / 网络恢复', () => {
  const latest = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  // 断线期间的重连都是没连上就断：每次先续期（这里的 onAuthFailed 立即回 null）再排重连，异步 act 让续期的 Promise 落地
  const dropLatest = () => act(async () => { latest().readyState = FakeWebSocket.CLOSED; latest().onclose?.({ code: 1006, reason: '' }); });
  const fire = (target, type) => act(() => { target.dispatchEvent(new window.Event(type)); });

  afterEach(() => { vi.useRealTimers(); });

  test('断线后在退避等待中切回前台：立刻重连，原来那个定时器不再多连一条', async () => {
    vi.useFakeTimers();
    mount();
    // 连续失败几次，退避涨到 8s
    await dropLatest();
    act(() => { vi.advanceTimersByTime(1000); });
    await dropLatest();
    act(() => { vi.advanceTimersByTime(2000); });
    await dropLatest();
    act(() => { vi.advanceTimersByTime(4000); });
    await dropLatest();
    expect(FakeWebSocket.instances).toHaveLength(4);

    expect(document.visibilityState).toBe('visible');
    fire(document, 'visibilitychange');
    expect(FakeWebSocket.instances).toHaveLength(5);
    expect(latest().url).toContain('/ws?token=tok');

    act(() => { latest().onopen?.(); });
    // 被接管的那个 8s 定时器必须已撤掉，否则会凭空再开一条连接
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(FakeWebSocket.instances).toHaveLength(5);

    // 退避也回到起点：这条再断，1s 就重连
    await dropLatest();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(FakeWebSocket.instances).toHaveLength(6);
  });

  test('网络恢复（online）同样立刻重连', async () => {
    vi.useFakeTimers();
    mount();
    await dropLatest();
    fire(window, 'online');
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  test('连接好好的时候切回前台：不重建连接（重建会让所有终端重开 PTY）', () => {
    mount();
    act(() => { ws().onopen?.(); });
    fire(document, 'visibilitychange');
    fire(window, 'online');
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('4001 续期还在路上时切回前台：不抢先拿旧票重连', () => {
    mount();
    act(() => { ws().onclose?.({ code: 4001, reason: 'Unauthorized' }); });
    fire(document, 'visibilitychange');
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('卸载后不再响应前后台切换', async () => {
    vi.useFakeTimers();
    mount();
    await dropLatest();
    act(() => root.unmount());
    fire(document, 'visibilitychange');
    fire(window, 'online');
    expect(FakeWebSocket.instances).toHaveLength(1);
    root = createRoot(host);   // afterEach 还要卸一次
  });
});

describe('多机合并', () => {
  test('两台机器各推一条 active_sessions，谁的会话都不会被另一条冲掉', () => {
    mount();
    feedSessions();                       // workbox 两个会话
    act(() => {
      ws().emit({
        type: 'machine_list',
        machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }, { machineId: 'gpubox1', defaultWorkDir: '/home/sam' }],
      });
      ws().emit({ type: 'active_sessions', machineId: 'gpubox1', sessions: [{ sessionId: 'g-1', cwd: '/home/sam/x' }] });
    });
    expect(host.textContent).toContain('/work/alpha');
    expect(host.textContent).toContain('/work/beta');
    expect(host.textContent).toContain('/home/sam/x');
  });
});

describe('会话列表 → 打开终端', () => {
  test('一个终端都没开时，列表就是首页', () => {
    mount();
    feedSessions();
    expect(terminals()).toHaveLength(0);
    expect(host.textContent).toContain('/work/alpha');
    expect(host.textContent).toContain('/work/beta');
  });

  test('点一个会话 → 终端挂出来，列表让位', async () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(1);
    expect(host.querySelector('textarea[aria-label="终端输入框"]')).toBeTruthy();   // 输入框跟着出来
  });

  test('顶栏标题跟着当前会话走', () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    // cc- 前缀是自动会话，标题取 cwd 末段
    expect(host.textContent).toContain('alpha');
  });

  test('打开的会话记进 localStorage，刷新还在', () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    const saved = JSON.parse(localStorage.getItem('mobileOpenTerminals'));
    expect(saved.map(t => t.sessionId)).toEqual(['cc-one']);
    expect(saved[0].cwd).toBe('/work/alpha');
    expect(localStorage.getItem('mobileActiveSession')).toBe('cc-one');
  });
});

describe('抽屉与切换会话', () => {
  test('opening usage from the drawer preserves done until the terminal is shown', () => {
    mount();
    const filed = { ...SESSIONS[0], folderId: 'project', statusPhase: 'working' };
    feedSessions([filed]);
    act(() => ws().emit({ type: 'project_folders', folders: [{ id: 'project', name: 'Project', parentId: null }] }));
    click(rowByCwd(filed.cwd));
    click(byLabel('会话列表'));
    act(() => ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ ...filed, statusPhase: 'done', completionId: 'turn', completionUnread: true }] }));
    const phase = () => host.querySelector('.folder-status').dataset.phase;
    expect(phase()).toBe('done');
    click(byLabel('更多'));
    click(byText('用量'));
    click(byLabel('会话列表'));
    expect(phase()).toBe('done');
    const receipts = () => ws().sent.filter(m => m.type === 'read_session_completion');
    expect(receipts()).toHaveLength(0);
    click(rowByCwd(filed.cwd));
    expect(receipts()).toEqual([{ type: 'read_session_completion', machineId: 'workbox', sessionId: filed.sessionId, completionId: 'turn' }]);
    click(byLabel('会话列表'));
    expect(phase()).toBe('done');
  });

  test('有终端时列表收进抽屉，点 ☰ 才出来', () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    expect(host.textContent).not.toContain('/work/beta');   // 抽屉是关着的
    click(byLabel('会话列表'));
    expect(host.textContent).toContain('/work/beta');
  });

  test('从抽屉里点另一个会话 → 两个终端都挂着，只有新的那个可见', async () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    click(byLabel('会话列表'));
    click(rowByCwd('/work/beta'));
    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(2);       // 旧终端保持挂载，xterm 内容不丢
    const visible = terminalPanels().filter(el => el.style.display !== 'none');
    expect(visible).toHaveLength(1);           // 但同一时刻只有一个露面
    expect(localStorage.getItem('mobileActiveSession')).toBe('cc-two');
  });
});

describe('会话抽屉关了再开', () => {
  const search = () => host.querySelector('input[type="search"]');
  const type = text => act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(search(), text);
    search().dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  const drawer = () => click(byLabel('会话列表'));

  test('搜了没点开任何会话：字还在；从结果里点开了一个：清掉，别的会话不会看不见', () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    drawer();
    type('beta');
    drawer();
    drawer();
    expect(search().value).toBe('beta');
    click(rowByCwd('/work/beta'));
    drawer();
    expect(search().value).toBe('');
    expect(host.textContent).toContain('/work/alpha');
  });

  test('搜着的时候从「新建」开了一个会话，或从通知打开了一个：下次的列表是完整的', async () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    drawer();
    type('beta');
    click(byText('新建'));
    click(byText('bash'));
    click(byText('在这里启动'));
    const requested = ws().sent.find(m => m.type === 'open_terminal' && m.command?.[0] === 'bash');
    await act(async () => ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [...SESSIONS, { sessionId: requested.sessionId, cwd: requested.cwd }] }));
    expect(host.querySelector('.mobile-session-list')).toBeNull();
    drawer();
    expect(search().value).toBe('');
    expect(host.textContent).toContain('/work/alpha');

    type('beta');
    await act(async () => { location.hash = 'open=workbox%3A%3Acc-two'; window.dispatchEvent(new window.HashChangeEvent('hashchange')); });
    drawer();
    expect(search().value).toBe('');
  });

  test('搜了一半收起来，之后有会话开始等你：再打开是完整的列表，「需要你」在最上面', () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    drawer();
    type('beta');
    drawer();
    feedSessions(SESSIONS.map(s => (s.sessionId === 'cc-one' ? { ...s, statusPhase: 'permission', statusAt: 5 } : s)));
    drawer();
    expect(search().value).toBe('');
    expect(host.querySelector('.needs-you').textContent).toContain('alpha');
  });
});

describe('关闭会话', () => {
  test('关掉当前会话 → 接力给剩下的那个，不留白屏', async () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    click(byLabel('会话列表'));
    click(rowByCwd('/work/beta'));           // 当前是 cc-two
    click(byLabel('会话列表'));
    click(rowByCwd('/work/beta').querySelector('button[aria-label="关闭标签"]'));
    expect(localStorage.getItem('mobileActiveSession')).toBe('cc-one');
    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(1);
  });

  test('依次看过 1 2 3 2 3，关掉 3 → 回到 2；改过名、已经结束的不会接错', () => {
    mount();
    const three = ['one', 'two', 'three'].map((name, i) => ({ sessionId: name, cwd: `/work/${name}`, isRunning: true, mtime: `2026-01-0${i + 1}T00:00:00.000Z` }));
    feedSessions(three);
    const list = () => { if (!host.querySelector('.mobile-session-list')) click(byLabel('会话列表')); };
    const open = name => { list(); click(rowByCwd(`/work/${name}`)); };
    const close = name => { list(); click(rowByCwd(`/work/${name}`).querySelector('button[aria-label="关闭标签"]')); };
    const shown = () => localStorage.getItem('mobileActiveSession');
    for (const name of ['one', 'two', 'three', 'two', 'three']) open(name);
    close('three');
    expect(shown()).toBe('two');
    open('three');
    act(() => ws().emit({ type: 'session_renamed', machineId: 'workbox', oldSessionId: 'two', newSessionId: 'second' }));
    act(() => ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: three.map(s => (s.sessionId === 'two' ? { ...s, sessionId: 'second' } : s)) }));
    close('three');
    expect(shown()).toBe('second');
    open('three');
    act(() => ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: three.filter(s => s.sessionId !== 'two') }));
    close('three');
    expect(shown()).toBe('one');
  });

  test('关掉最后一个 → 回到列表首页', () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    click(byLabel('会话列表'));
    click(rowByCwd('/work/alpha').querySelector('button[aria-label="关闭标签"]'));
    expect(terminals()).toHaveLength(0);
    expect(host.textContent).toContain('/work/beta');       // 列表又铺满了
    expect(JSON.parse(localStorage.getItem('mobileOpenTerminals'))).toEqual([]);
  });

  test('relay 判归属被拒（pty_error）时自动关掉那个会话，不刷屏弹窗', async () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(1);
    act(() => {
      ws().emit({ type: 'pty_error', action: 'open_terminal', machineId: 'workbox', sessionId: 'cc-one', error: 'denied' });
    });
    expect(terminals()).toHaveLength(0);
    const notice = [...host.querySelectorAll('[role="status"]')].find(n => n.textContent.includes('denied'));
    expect(notice).toBeDefined();
    click(notice);
    expect(host.textContent).not.toContain('denied');
  });

  test('开发机侧处理失败（pty_open 等）不是归属被拒：会话不关，提示失败原因', async () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    act(() => {
      ws().emit({ type: 'pty_error', action: 'pty_open', machineId: 'workbox', sessionId: 'cc-one', error: 'posix_spawnp failed' });
    });
    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(1);
    expect(host.textContent).toContain('终端操作失败：posix_spawnp failed');
  });

  test('a failed read receipt shows the relay reason in a notice and leaves the terminal open', async () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    await act(() => vi.dynamicImportSettled());
    act(() => ws().emit({
      type: 'session_status_error', machineId: 'workbox', sessionId: 'cc-one',
      code: 'session_status_save_failed', params: { detail: 'ENOSPC' },
    }));
    expect(terminals()).toHaveLength(1);
    expect([...host.querySelectorAll('[role="status"]')].map(n => n.textContent))
      .toContain('无法保存会话状态：ENOSPC');
  });

  test('退出登录清掉手机版的打开列表与当前会话（下一个登录的人不继承），主题等设备偏好保留', async () => {
    const { clearSignedInState } = await import('../src/machine-prefs.js');
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    localStorage.setItem('theme', 'light');
    expect(JSON.parse(localStorage.getItem('mobileOpenTerminals'))).toHaveLength(1);
    expect(localStorage.getItem('mobileActiveSession')).toBe('cc-one');
    clearSignedInState();
    for (const k of ['mobileOpenTerminals', 'mobileActiveSession', 'mobileActiveMachine']) {
      expect(localStorage.getItem(k)).toBeNull();
    }
    expect(localStorage.getItem('theme')).toBe('light');
  });

});

describe('新建会话', () => {
  test('选 CLI + 目录 → 生成会话并直接进终端，目录被记住', async () => {
    mount();
    feedSessions([]);
    click(byText('新建'));
    click(byText('bash'));
    const dir = host.querySelector('input[placeholder="/home/you/project"]');
    expect(dir.value).toBe('/work');                 // 预填机器的默认工作目录
    click(byText('在这里启动'));
    expect(terminals()).toHaveLength(0);
    const requested = ws().sent.find(m => m.type === 'open_terminal');
    await act(async () => ws().emit({ type: 'active_sessions', machineId: requested.machineId, sessions: [{ sessionId: requested.sessionId, cwd: requested.cwd }] }));

    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(1);
    const saved = JSON.parse(localStorage.getItem('mobileOpenTerminals'));
    expect(saved).toHaveLength(1);
    expect(saved[0].command).toEqual(['bash']);
    expect(saved[0].cwd).toBe('/work');
    expect(saved[0].sessionId).toMatch(/^new-bash-\d+$/);
    expect(localStorage.getItem('lastDir:workbox')).toBe('/work');
  });

  test('平板分着屏：从右边的列表新建，等它起来时人去用左边了：新会话放进右边，左边的键盘和菜单不动', async () => {
    setScreen(1280, 800, 1280, 'landscape-primary');
    onTestFinished(resetScreen);
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    await act(() => vi.dynamicImportSettled());
    click(byLabel('分屏'));
    const headers = () => Array.from(host.querySelectorAll('.mobile-header')).map(header => `${header.dataset.side}: ${header.querySelector('strong').textContent}`);
    const active = () => { const { shown, active: id } = JSON.parse(localStorage.getItem('splitHalves')); return shown.findIndex(half => half.id === id); };
    expect(headers()).toEqual(['left: alpha', 'right: Hare']);
    expect(active()).toBe(1);
    click(byText('新建'));
    click(byText('bash'));
    click(byText('在这里启动'));

    const left = host.querySelector('.mobile-header[data-side="left"]');
    act(() => { left.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', isPrimary: true })); });
    expect(active()).toBe(0);
    click(left.querySelector('[aria-label="更多"]'));
    await act(() => vi.dynamicImportSettled());
    const menu = () => host.querySelector('[data-side="left"] [role="dialog"]');
    expect(menu()).not.toBeNull();
    const requested = ws().sent.find(m => m.create);
    await act(async () => ws().emit({ type: 'active_sessions', machineId: requested.machineId, sessions: [...SESSIONS, { sessionId: requested.sessionId, cwd: requested.cwd }] }));

    expect(headers()).toEqual(['left: alpha', 'right: work']);
    expect(active()).toBe(0);
    expect(menu()).not.toBeNull();
    expect(terminalPanels().map(panel => panel.style.display)).toEqual(['flex', 'flex']);
  });
});

// 通知点进来（Service Worker 发 hare-open）、深链接、消息里点会话名：终端都要真的露出来
describe('打开会话时收起盖住终端的页面', () => {
  const profile = () => document.querySelector('[role="dialog"][aria-label="设置"]');
  const visibleSession = () => localStorage.getItem('mobileActiveSession');
  async function openFromLink(sessionId) {
    await act(async () => { location.hash = `open=${encodeURIComponent(`workbox::${sessionId}`)}`; window.dispatchEvent(new window.HashChangeEvent('hashchange')); });
  }
  async function start() {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    await act(() => vi.dynamicImportSettled());
  }
  const openMenuItem = async (label) => {
    click(byLabel('更多'));
    click(byText(label));
    await act(() => vi.dynamicImportSettled());
  };

  test('用量页开着', async () => {
    await start();
    await openMenuItem('用量');
    expect(host.querySelector('.usage-panel')).not.toBeNull();
    await openFromLink('cc-two');
    expect(visibleSession()).toBe('cc-two');
    expect(host.querySelector('.usage-panel')).toBeNull();
  });

  test('顶栏的 ⋯ 菜单、设置页开着', async () => {
    await start();
    click(byLabel('更多'));
    await openFromLink('cc-two');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await openMenuItem('设置');
    expect(profile()).not.toBeNull();
    await openFromLink('cc-one');
    expect(profile()).toBeNull();
  });

  test('昵称改了还没保存：设置页留着，不丢草稿', async () => {
    await start();
    await openMenuItem('设置');
    const nickname = profile().querySelector('#profile-nickname');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(nickname, '小明');
      nickname.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await openFromLink('cc-two');
    expect(visibleSession()).toBe('cc-two');
    expect(profile().querySelector('#profile-nickname').value).toBe('小明');
  });
});

describe('设置：和桌面版同一套', () => {
  const settings = () => document.querySelector('[role="dialog"][aria-label="设置"]');
  const tabs = () => [...settings().querySelectorAll('[role=tab]')].map(el => el.textContent);
  const openTab = label => click([...settings().querySelectorAll('[role=tab]')].find(el => el.textContent === label));
  const option = value => settings().querySelector(`[data-setting="sessions-shown"] [data-value="${value}"]`);
  const type = (input, value) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  async function open(role) {
    mount();
    feedSessions();
    act(() => ws().emit({ type: 'whoami', role, username: 'alice' }));
    click(byLabel('设置'));
    await act(() => vi.dynamicImportSettled());
  }

  test('普通用户：没有「管理」，也没有只对桌面版有用的「手机」二维码和标签位置', async () => {
    await open('user');
    expect(tabs()).toEqual(['账号', '外观', '通知', '开发机负载']);
    openTab('外观');
    expect(settings().querySelector('[data-setting="session-tabs"]')).toBeNull();
    expect(settings().querySelector('[data-testid="accent-setting"]')).not.toBeNull();
  });

  test('管理员切「显示哪些会话」：告诉 relay、记住选择', async () => {
    await open('admin');
    openTab('管理');
    expect(option('false').getAttribute('aria-checked')).toBe('true');
    ws().sent.length = 0;
    click(option('true'));
    expect(ws().sent[0]).toEqual({ type: 'set_visibility_scope', ownOnly: false });
    expect(option('true').getAttribute('aria-checked')).toBe('true');
    expect(localStorage.getItem('hideOthers')).toBe('false');
    click(option('false'));
    expect(ws().sent.filter(m => m.type === 'set_visibility_scope').at(-1)).toEqual({ type: 'set_visibility_scope', ownOnly: true });
  });

  test('写了一半的昵称：切到别的页签再回来还在', async () => {
    await open('user');
    type(settings().querySelector('#profile-nickname'), '小明');
    openTab('外观');
    openTab('账号');
    expect(settings().querySelector('#profile-nickname').value).toBe('小明');
  });

  test('修改密码：对话框盖在设置上，成功后存下新票', async () => {
    const realFetch = globalThis.fetch;
    onTestFinished(() => { globalThis.fetch = realFetch; });
    const changes = [];
    globalThis.fetch = async (url, options) => {
      if (url !== '/api/change-password') return { ok: false, status: 404, json: async () => ({}) };
      changes.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ token: 'tok-new' }) };
    };
    await open('user');
    click([...settings().querySelectorAll('button')].find(b => b.textContent === '修改密码'));
    await act(() => vi.dynamicImportSettled());
    const dialog = document.querySelector('[role="dialog"][aria-label="修改密码"]');
    const [old, next, again] = dialog.querySelectorAll('input[type=password]');
    type(old, 'old-pass');
    type(next, 'new-pass');
    type(again, 'new-pass');
    await act(async () => { dialog.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
    expect(changes).toEqual([{ oldPassword: 'old-pass', newPassword: 'new-pass' }]);
    expect(renewed).toEqual(['tok-new']);
    expect(document.querySelector('[role="dialog"][aria-label="修改密码"]')).toBeNull();
    expect(settings()).not.toBeNull();
  });
});

describe('会话自己结束', () => {
  const machineList = (...ids) => ({ type: 'machine_list', machines: ids.map(machineId => ({ machineId, defaultWorkDir: '/work' })) });
  /** 当前露面的那个终端上的「已结束」横幅（藏着的标签各有各的） */
  const ended = () => [...host.querySelectorAll('.session-ended-banner')].find(el => el.parentElement.style.display !== 'none') ?? null;
  async function openBoth() {
    mount();
    feedSessions();
    if (!host.textContent.includes('/work/alpha')) click(byLabel('会话列表'));
    click(rowByCwd('/work/alpha'));
    click(byLabel('会话列表'));
    click(rowByCwd('/work/beta'));
    await act(() => vi.dynamicImportSettled());
  }

  test('列表里没有它了：写明已结束，标签能就地关掉，接力给还在跑的那个', async () => {
    localStorage.setItem('mobileOpenTerminals', JSON.stringify([{ machineId: 'workbox', sessionId: 'long-gone', cwd: '/old', command: ['bash'] }]));
    await openBoth();                       // 标签：long-gone（早就没了）、cc-one、cc-two（当前）
    expect(ended()).toBeNull();
    act(() => ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [SESSIONS[0]] }));
    expect(ended().textContent).toContain('会话已结束或不可见');
    const input = ended().parentElement.querySelector('textarea[aria-label="终端输入框"]');
    expect(input.placeholder).toBe('会话已结束或不可见');
    click(ended().querySelector('button'));
    expect(localStorage.getItem('mobileActiveSession')).toBe('cc-one');
    expect(ended()).toBeNull();
  });

  test('开发机重启：离线到重新报列表之前，都不说会话结束了', async () => {
    await openBoth();
    act(() => ws().emit(machineList()));
    expect(ended()).toBeNull();
    act(() => ws().emit(machineList('workbox')));
    expect(ended()).toBeNull();             // 回来了，列表还没到
    act(() => ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [] }));
    expect(ended()).not.toBeNull();
    act(() => ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: SESSIONS }));   // 崩溃恢复建回来了
    expect(ended()).toBeNull();
  });
});

describe('断线提示', () => {
  test('首次握手时不报警，断开两秒才显示重连提示，连上后消失', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    mount();
    expect(host.textContent).not.toContain('连接中断，正在重连…');
    act(() => { ws().onopen?.(); });
    act(() => { ws().close(); });
    act(() => { vi.advanceTimersByTime(1900); });
    expect(host.textContent).not.toContain('连接中断，正在重连…');
    act(() => { vi.advanceTimersByTime(100); });
    expect(host.textContent).toContain('连接中断，正在重连…');
    act(() => { FakeWebSocket.instances.at(-1).onopen?.(); });
    expect(host.textContent).not.toContain('连接中断，正在重连…');
  });
});

// ── 项目文件夹（跨开发机）──────────────────────────────────────
// 树是 relay 按登录用户存的一份（project_folders 消息，全量），不按机器分区；
// 每个会话在哪个文件夹跟着 active_sessions 里的 folderId 走。
describe('文件夹', () => {
  const pick = (text) => {
    const b = Array.from(host.querySelectorAll('.hare-sheet-up button')).find(x => x.textContent.includes(text));
    act(() => b.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
  };

  test('断线时新建文件夹：命名面板和起好的名字都留着，连上后再点就建', async () => {
    mount();
    feedSessions();
    act(() => ws().emit({ type: 'project_folders', folders: [] }));
    act(() => { ws().close(); });
    click(byLabel('新建文件夹'));
    const input = document.querySelector('.hare-sheet-up input');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '数据合成');
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    pick('创建');
    expect(host.textContent).toContain('还没连上服务器');
    expect(document.querySelector('.hare-sheet-up input').value).toBe('数据合成');
    act(() => { window.dispatchEvent(new window.Event('online')); });
    const next = FakeWebSocket.instances.at(-1);
    act(() => { next.onopen(); });
    pick('创建');
    expect(next.sent.filter(m => m.type === 'create_folder')).toEqual([{ type: 'create_folder', name: '数据合成', parentId: null }]);
    expect(document.querySelector('.hare-sheet-up')).toBeNull();
  });
  const TWO_MACHINES = [{ machineId: 'workbox', defaultWorkDir: '/work' }, { machineId: 'gpubox1', defaultWorkDir: '/home/sam' }];

  test('一个文件夹里放着两台开发机的会话：选中哪台都看得到整个文件夹，行上标出机器名', () => {
    mount();
    act(() => {
      ws().emit({ type: 'project_folders', folders: [{ id: 'f1', name: '机械臂', parentId: null }] });
      ws().emit({ type: 'machine_list', machines: TWO_MACHINES });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
        { sessionId: 'web', cwd: '/work/web', folderId: 'f1' }, { sessionId: 'loose', cwd: '/work/loose', folderId: null },
      ] });
      ws().emit({ type: 'active_sessions', machineId: 'gpubox1', sessions: [{ sessionId: 'train', cwd: '/gpu/train', folderId: 'f1' }] });
    });
    expect(host.querySelector('div[aria-label="文件夹 机械臂"]')).toBeTruthy();
    expect(host.textContent).toContain('/work/web');
    expect(host.textContent).toContain('/gpu/train');
    expect(host.querySelector('[title="开发机 gpubox1"]')).toBeTruthy();
    expect(host.textContent).toContain('/work/loose');


  });

  test('文件夹 ⋯ →「在这里新建会话」：打开共享的表单；选了机器，默认目录跟着它；建好的会话归进这个文件夹', async () => {
    mount();
    act(() => {
      ws().emit({ type: 'project_folders', folders: [{ id: 'f1', name: '机械臂', parentId: null }] });
      ws().emit({ type: 'machine_list', machines: TWO_MACHINES });
      ws().emit({ type: 'active_sessions', machineId: 'gpubox1', sessions: [{ sessionId: 'train', cwd: '/gpu/train', folderId: 'f1' }] });
    });
    click(byLabel('文件夹操作 机械臂'));
    pick('在这里新建会话');
    const dialog = document.querySelector('[role="dialog"]'), select = dialog.querySelector('select');
    act(() => { select.value = 'gpubox1'; select.dispatchEvent(new window.Event('change', { bubbles: true })); });
    expect(dialog.querySelector('input').value).toBe('/gpu/train');
    click([...dialog.querySelectorAll('button')].find(b => b.textContent === 'codex'));
    click([...dialog.querySelectorAll('button')].find(b => b.textContent.includes('在这里启动')));
    expect(ws().sent.filter(m => m.type === 'open_terminal')).toMatchObject([{ machineId: 'gpubox1', cwd: '/gpu/train', folderId: 'f1', create: true }]);
  });

  test('relay 没推过 project_folders（旧版本）：没有文件夹入口，会话照常平铺显示', () => {
    mount();
    feedSessions();
    expect(Boolean(host.querySelector('button[aria-label="新建文件夹"]'))).toBe(false);
    act(() => { ws().emit({ type: 'project_folders', folders: [] }); });
    expect(Boolean(host.querySelector('button[aria-label="新建文件夹"]'))).toBe(true);
  });

  test('移动会话真的发出 move_session（带机器与目标文件夹），这一行立刻进文件夹', () => {
    mount();
    feedSessions();
    act(() => { ws().emit({ type: 'project_folders', folders: [{ id: 'f1', name: '归档', parentId: null }] }); });
    const menu = Array.from(host.querySelectorAll('button[aria-label="会话操作"]'))[0];
    act(() => menu.dispatchEvent(new window.MouseEvent('click', { bubbles: true })));
    pick('移动到文件夹');
    pick('归档');
    pick('放在最后');

    const sent = ws().sent.filter(m => m.type === 'move_session');
    expect(sent).toHaveLength(1);
    expect(sent[0].machineId).toBe('workbox');
    expect(sent[0].folderId).toBe('f1');
    // 本地先改：不等 relay 回推，文件夹的计数已经是 1
    expect(host.querySelector('div[aria-label="文件夹 归档"]').textContent).toContain('1');
  });

  test('新建 / 改名文件夹发出的请求不带机器名（文件夹不挂在哪台开发机下面）', () => {
    mount();
    feedSessions();
    act(() => { ws().emit({ type: 'project_folders', folders: [{ id: 'f1', name: '归档', parentId: null }] }); });
    act(() => host.querySelector('button[aria-label="新建文件夹"]').click());
    const input = host.querySelector('.hare-sheet-up input');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    act(() => { setter.call(input, '机械臂'); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
    pick('创建');
    expect(ws().sent.filter(m => m.type === 'create_folder')).toEqual([{ type: 'create_folder', name: '机械臂', parentId: null }]);
    // relay 把新树推回来（id 是它生成的），列表跟着变
    act(() => { ws().emit({ type: 'project_folders', folders: [
      { id: 'f1', name: '归档', parentId: null }, { id: 'f2', name: '机械臂', parentId: null },
    ] }); });
    expect(host.querySelector('div[aria-label="文件夹 机械臂"]')).toBeTruthy();
  });

  test('rename_error 也走同一条行内提示（改名撞名时不能静默）', () => {
    mount();
    feedSessions();
    act(() => { ws().emit({ type: 'rename_error', machineId: 'workbox', sessionId: 'cc-one', error: '已存在同名会话: dev' }); });
    expect(host.textContent).toContain('已存在同名会话: dev');
  });

  test('folder_error 走行内提示，不弹系统 alert 挡住半屏', () => {
    const realAlert = window.alert;
    const alerts = [];
    try {
      window.alert = (m) => alerts.push(m);
      mount();
      feedSessions();
      act(() => { ws().emit({ type: 'folder_error', error: '不是你的文件夹' }); });
      expect(host.textContent).toContain('不是你的文件夹');
      expect(alerts).toEqual([]);
    } finally {
      window.alert = realAlert;
    }
  });
});

// ── 会话重命名（2026-09-26）──────────────────────────────────
// sessionId 就是开发机上的会话名：改名会把它换掉，所以「开着的标签」必须跟着换，
// 否则手机一切后台就重连，那个标签会照旧名发 open_terminal，开发机找不到就新建一个空会话。
describe('会话重命名', () => {
  /** 打开会话的 ⋯ 面板，点里面写着 text 的那一项。 */
  const pick = (text) => {
    const b = Array.from(host.querySelectorAll('button')).find(x => x.textContent.includes(text));
    if (!b) throw new Error(`面板里找不到「${text}」`);
    click(b);
  };
  const setInput = (el, value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    act(() => {
      setter.call(el, value);
      el.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };

  test('⋯ → 重命名 → 输入新名 → 发出 rename_session', () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha').querySelector('button[aria-label="会话操作"]'));
    pick('重命名');
    const input = host.querySelector('.hare-sheet-up input');
    expect(input.value).toBe('alpha');                 // 预填当前显示名（cc- 会话取 cwd 末段）
    setInput(input, '告警排查');
    pick('确定');

    const sent = ws().sent.filter(m => m.type === 'rename_session');
    expect(sent).toEqual([{ type: 'rename_session', machineId: 'workbox', sessionId: 'cc-one', newName: '告警排查' }]);
  });

  test('改名成功回推 session_renamed → 开着的标签换成新 sessionId（不是再开一个）', async () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));                    // 打开 cc-one
    expect(localStorage.getItem('mobileActiveSession')).toBe('cc-one');

    act(() => {
      ws().emit({
        type: 'session_renamed', machineId: 'workbox',
        oldSessionId: 'cc-one', newSessionId: '告警排查',
      });
    });

    const saved = JSON.parse(localStorage.getItem('mobileOpenTerminals'));
    expect(saved.map(t => t.sessionId)).toEqual(['告警排查']);
    expect(saved[0].command).toEqual(['claude', '--resume', '告警排查']);   // 命令里的旧名也换掉
    expect(localStorage.getItem('mobileActiveSession')).toBe('告警排查');
    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(1);               // 还是一个终端，没有多开
  });

  test('改名后输入框里没发出去的字还在', async () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    await act(() => vi.dynamicImportSettled());
    const composer = () => host.querySelector('[data-terminal-composer]');
    act(() => {
      composer().value = '写到一半的话';
      composer().dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    act(() => {
      ws().emit({ type: 'session_renamed', machineId: 'workbox', oldSessionId: 'cc-one', newSessionId: 'alerts' });
    });
    expect(composer().value).toBe('写到一半的话');
  });

  test('别的机器上同名会话改名，不动本机这个标签', () => {
    mount();
    feedSessions();
    click(rowByCwd('/work/alpha'));
    act(() => {
      ws().emit({
        type: 'session_renamed', machineId: 'gpubox1',
        oldSessionId: 'cc-one', newSessionId: '别人的',
      });
    });
    expect(JSON.parse(localStorage.getItem('mobileOpenTerminals')).map(t => t.sessionId)).toEqual(['cc-one']);
  });
});

// ── 会话认 machineId + sessionId（2026-11-06）─────────────────────
// sessionId 就是会话名，两台机器上重名很常见。只按 sessionId 认会话时，
// 点 B 机的 main 会切到已经开着的 A 机 main，打的字发去 A 机。
describe('两台机器上的同名会话', () => {
  const decode = (data) => new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)));

  function feedTwoMachines() {
    act(() => { ws().onopen?.(); });
    act(() => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'main', cwd: '/b' }] });
    });
  }

  test('先开 A 的 main 再开 B 的 main：两个终端都挂着，可见的是 B，输入发给 B', async () => {
    mount();
    feedTwoMachines();
    click(rowByCwd('/a'));
    click(byLabel('会话列表'));
    click(rowByCwd('/b'));

    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(2);
    expect(localStorage.getItem('mobileActiveSession')).toBe('main');
    expect(localStorage.getItem('mobileActiveMachine')).toBe('mB');

    const visible = Array.from(host.querySelectorAll('textarea[aria-label="终端输入框"]')).find((ta) => {
      for (let el = ta; el; el = el.parentElement) if (el.style?.display === 'none') return false;
      return true;
    });
    visible.value = 'whoami';
    act(() => {
      visible.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    const inputs = ws().sent.filter(m => m.type === 'terminal_input');
    expect(inputs.map(m => [m.machineId, m.sessionId, decode(m.data)])).toEqual([
      ['mB', 'main', 'whoami'],
      ['mB', 'main', '\r'],
    ]);
  });

  test('关掉 B 的 main 只关 B 的标签，当前接力给 A 的 main', () => {
    mount();
    feedTwoMachines();
    click(rowByCwd('/a'));
    click(byLabel('会话列表'));
    click(rowByCwd('/b'));
    click(byLabel('会话列表'));
    click(rowByCwd('/b').querySelector('button[aria-label="关闭标签"]'));

    const saved = JSON.parse(localStorage.getItem('mobileOpenTerminals'));
    expect(saved.map(t => `${t.machineId}:${t.sessionId}`)).toEqual(['mA:main']);
    expect(localStorage.getItem('mobileActiveMachine')).toBe('mA');
  });

  test('旧版只存了 sessionId 的当前会话：刷新后按打开列表找回它所在的机器', async () => {
    localStorage.setItem('mobileOpenTerminals', JSON.stringify([
      { machineId: 'mA', sessionId: 'cc-one', cwd: '/a', command: ['claude'] },
      { machineId: 'mA', sessionId: 'cc-two', cwd: '/b', command: ['claude'] },
    ]));
    localStorage.setItem('mobileActiveSession', 'cc-two');
    mount();
    await act(() => vi.dynamicImportSettled());
    // 只有当前那个露面、建了终端（没露过面的标签不挂载，见「保存的标签按需建终端」）
    expect(terminalPanels().map(el => el.style.display)).toEqual(['flex']);
    expect(localStorage.getItem('mobileActiveSession')).toBe('cc-two');
    expect(localStorage.getItem('mobileActiveMachine')).toBe('mA');
  });
});

describe('保存的标签按需建终端', () => {
  test('启动时 6 个保存的标签只给当前那个建 xterm；切到另一个再建一个，切回去不重建', async () => {
    const tabs = Array.from({ length: 6 }, (_, i) => ({ machineId: 'workbox', sessionId: `cc-${i}`, cwd: `/work/t${i}/`, command: ['claude'] }));
    localStorage.setItem('mobileOpenTerminals', JSON.stringify(tabs));
    localStorage.setItem('mobileActiveSession', 'cc-3');
    localStorage.setItem('mobileActiveMachine', 'workbox');
    mount();
    feedSessions(tabs.map(({ sessionId, cwd }) => ({ sessionId, cwd })));
    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(1);
    const first = terminals()[0];
    click(byLabel('会话列表'));
    click(rowByCwd('/work/t5/'));
    await act(() => vi.dynamicImportSettled());
    expect(terminals()).toHaveLength(2);
    click(byLabel('会话列表'));
    click(rowByCwd('/work/t3/'));
    expect(terminals()).toHaveLength(2);
    expect(terminals()).toContain(first);
  });
});

describe('机器下线', () => {
  test('machine_list 里没有了的机器，等了五秒它的会话从列表摘掉', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    mount();
    act(() => { ws().onopen?.(); });
    act(() => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'a1', cwd: '/a' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'b1', cwd: '/b' }] });
    });
    expect(host.textContent).toContain('/b');

    act(() => { ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] }); });
    expect(host.textContent).toContain('/b');
    act(() => { vi.advanceTimersByTime(5000); });
    // 下线机器的会话不再显示
    expect(host.textContent).not.toContain('/b');
  });
});

describe('置顶', () => {
  const TWO_MACHINES = [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }];
  const pinnedToggle = () => host.querySelector('button[aria-label$="置顶"]');
  const rowCwds = () => Array.from(host.querySelectorAll('div'))
    .filter(d => d.style.borderLeft)
    .map(d => d.textContent.match(/\/[a-z]\d?/)[0]);

  function feedTwo(sessionsA, sessionsB) {
    act(() => { ws().onopen?.(); });
    act(() => {
      ws().emit({ type: 'machine_list', machines: TWO_MACHINES });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: sessionsA });
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: sessionsB });
    });
  }

  test('别的开发机上置顶的会话，不用切机器就在列表最上面；点开连的是它自己的机器', () => {
    localStorage.setItem('preferredMachine', 'mA');
    mount();
    feedTwo(
      [{ sessionId: 'a1', cwd: '/a' }],
      [{ sessionId: 'b1', cwd: '/b', pinnedAt: 1000 }, { sessionId: 'b2', cwd: '/c' }],
    );
    expect(pinnedToggle()).toBeTruthy();
    // 置顶在前，所有机器上未归类的会话都在下面。
    expect(rowCwds()).toEqual(['/b', '/a', '/c']);

    click(rowByCwd('/b'));
    const saved = JSON.parse(localStorage.getItem('mobileOpenTerminals'));
    expect(saved.map(t => `${t.machineId}:${t.sessionId}`)).toEqual(['mB:b1']);
  });

  test('会话 ⋯ 切换不上浮，完成未读保留在原位置', () => {
    mount();
    feedTwo([{ sessionId: 'a1', cwd: '/a', statusPhase: 'done', completionUnread: true, completionId: 'turn' }], []);
    expect(host.querySelector('.needs-you')).toBeTruthy();
    click(rowByCwd('/a').querySelector('button[aria-label="会话操作"]'));
    click(buttons().find(b => b.textContent.startsWith('不上浮')));
    expect(host.querySelector('.needs-you')).toBeNull();
    expect(rowByCwd('/a').querySelector('[role=img]')).toBeTruthy();
    expect(ws().sent.filter(m => m.type === 'read_session_completion')).toHaveLength(0);
    click(rowByCwd('/a').querySelector('button[aria-label="会话操作"]'));
    click(buttons().find(b => b.textContent.startsWith('恢复上浮')));
    expect(host.querySelector('.needs-you')).toBeTruthy();
  });

  test('会话 ⋯ →「置顶」：发 pin_session，这一行立刻进置顶组', () => {
    localStorage.setItem('preferredMachine', 'mA');
    mount();
    feedTwo([{ sessionId: 'a1', cwd: '/a' }, { sessionId: 'a2', cwd: '/d' }], []);
    expect(pinnedToggle()).toBeNull();

    click(rowByCwd('/d').querySelector('button[aria-label="会话操作"]'));
    click(buttons().find(b => b.textContent.startsWith('置顶')));

    expect(ws().sent.filter(m => m.type === 'pin_session')).toEqual([
      { type: 'pin_session', machineId: 'mA', sessionId: 'a2', pinned: true },
    ]);
    expect(pinnedToggle()).toBeTruthy();
    expect(rowCwds()).toEqual(['/d', '/a']);
  });

  test('离线点置顶保留原分组并提示失败', () => {
    mount();
    feedSessions();
    act(() => ws().close());
    click(rowByCwd('/work/alpha').querySelector('button[aria-label="会话操作"]'));
    click(buttons().find(b => b.textContent.startsWith('置顶')));
    expect(pinnedToggle()).toBeNull();
    expect(ws().sent.filter(m => m.type === 'pin_session')).toEqual([]);
    expect(host.textContent).toContain('还没连上服务器，稍后再试');
  });

  test('「取消置顶」：发 pinned:false，回到所在开发机的列表里', () => {
    localStorage.setItem('preferredMachine', 'mA');
    mount();
    feedTwo([{ sessionId: 'a1', cwd: '/a', pinnedAt: 1000 }], []);

    click(rowByCwd('/a').querySelector('button[aria-label="会话操作"]'));
    click(buttons().find(b => b.textContent.startsWith('取消置顶')));

    expect(ws().sent.filter(m => m.type === 'pin_session')).toEqual([
      { type: 'pin_session', machineId: 'mA', sessionId: 'a1', pinned: false },
    ]);
    expect(pinnedToggle()).toBeNull();
    expect(rowCwds()).toEqual(['/a']);
  });

  test('桌面版那边置顶了（relay 重推带 pinnedAt 的列表）：这里跟着进置顶组', () => {
    localStorage.setItem('preferredMachine', 'mA');
    mount();
    feedTwo([{ sessionId: 'a1', cwd: '/a' }], [{ sessionId: 'b1', cwd: '/b' }]);
    expect(rowCwds()).toEqual(['/a', '/b']);
    act(() => {
      ws().emit({ type: 'active_sessions', machineId: 'mB', sessions: [{ sessionId: 'b1', cwd: '/b', pinnedAt: 5000 }] });
    });
    expect(rowCwds()).toEqual(['/b', '/a']);
  });
});

// ── 2026-11-19 走查回归（手机版同类问题） ────────────────────
describe('走查回归', () => {
  const pickItem = (text) => {
    const b = Array.from(host.querySelectorAll('button')).find(x => x.textContent.includes(text));
    if (!b) throw new Error(`面板里找不到「${text}」`);
    click(b);
  };

  test('新建会话可以选 opencode，启动命令就是 opencode', async () => {
    mount();
    feedSessions([]);
    click(byText('新建'));
    click(byText('opencode'));
    click(byText('在这里启动'));
    expect(terminals()).toHaveLength(0);
    const requested = ws().sent.find(m => m.type === 'open_terminal');
    await act(async () => ws().emit({ type: 'active_sessions', machineId: requested.machineId, sessions: [{ sessionId: requested.sessionId, cwd: requested.cwd }] }));
    const saved = JSON.parse(localStorage.getItem('mobileOpenTerminals'));
    expect(saved[0].command).toEqual(['opencode']);
    expect(saved[0].sessionId).toMatch(/^new-opencode-\d+$/);
  });

  test('停止会话的确认语写明「机器名:会话名」和在跑的工具；别人共享进来的会话没有「停止会话」', () => {
    const confirm = vi.spyOn(window, 'confirm');
    try {
      mount();
      feedSessions([
        { sessionId: 'mine', cwd: '/work/mine', tool: 'codex' },
        { sessionId: 'shared', cwd: '/work/shared', tool: 'claude', sharedBy: 'bob' },
      ]);
      const menus = Array.from(host.querySelectorAll('button[aria-label="会话操作"]'));
      click(menus[1]);
      expect(buttons().some(b => b.textContent.includes('停止会话'))).toBe(false);
      pickItem('取消');

      click(Array.from(host.querySelectorAll('button[aria-label="会话操作"]'))[0]);
      pickItem('停止会话');
      expect(confirm).not.toHaveBeenCalled();
      const dialog = host.querySelector('[role="alertdialog"]');
      expect(dialog.textContent).toContain('确定停止「workbox:mine」？里面运行的 codex 进程将被终止。');
      click(dialog.querySelectorAll('button')[0]);
      expect(host.querySelector('[role="alertdialog"]')).toBeNull();
      expect(ws().sent.filter(m => m.type === 'stop_terminal')).toEqual([]);
    } finally {
      confirm.mockRestore();
    }
  });

  test('停止失败保留列表与终端，重试后收到确认才关闭', () => {
    const confirm = vi.spyOn(window, 'confirm');
    try {
      mount();
      feedSessions();
      click(rowByCwd('/work/alpha'));
      click(byLabel('会话列表'));
      const stop = () => {
        click(rowByCwd('/work/alpha').querySelector('button[aria-label="会话操作"]'));
        pickItem('停止会话');
        const dialog = host.querySelector('[role="alertdialog"]');
        click([...dialog.querySelectorAll('button')].at(-1));
      };
      const session = { machineId: 'workbox', sessionId: 'cc-one' };
      stop();
      act(() => ws().emit({ ...session, type: 'pty_error', action: 'stop_terminal',
        code: 'stop_failed', params: { detail: 'Permission denied' } }));
      expect(host.textContent).toContain('停止失败：Permission denied');
      expect(JSON.parse(localStorage.getItem('mobileOpenTerminals'))).toHaveLength(1);
      stop();
      expect(ws().sent.filter(m => m.type === 'stop_terminal')).toEqual(Array(2).fill({ ...session, type: 'stop_terminal' }));
      act(() => ws().emit({ ...session, type: 'session_stopped' }));
      expect(JSON.parse(localStorage.getItem('mobileOpenTerminals'))).toEqual([]);
      expect(host.textContent).not.toContain('/work/alpha');
      expect(confirm).not.toHaveBeenCalled();
    } finally {
      confirm.mockRestore();
    }
  });
});

describe('高频消息不连带终端与会话行重渲染', () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ sessionId: `cc-${i}`, cwd: `/work/p${i}/`, mtime: 1000 + i }));

  async function openTwoAndDrawer() {
    mount();
    act(() => { ws().onopen?.(); });
    act(() => {
      ws().emit({ type: 'whoami', role: 'user', username: 'alice', features: ['show/1'] });
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }] });
      ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: many });
    });
    click(rowByCwd('/work/p0/'));
    click(byLabel('会话列表'));
    click(rowByCwd('/work/p1/'));
    await act(() => vi.dynamicImportSettled());
    click(byLabel('会话列表'));
    expect(host.textContent).toContain('/work/p119/');
    renders.keyBar = 0;
    renders.badge = 0;
  }

  test('20 条负载上报：终端与展示徽标一次都不渲染', async () => {
    await openTwoAndDrawer();
    for (let k = 0; k < 20; k++) {
      act(() => ws().emit({ type: 'machine_stats', machineId: 'workbox', stats: { cpu: { usage: k, cores: 8 }, memory: { total: 100, used: k } } }));
    }
    expect(renders.keyBar).toBe(0);
    expect(renders.badge).toBe(0);
  });

  test('20 条内容相同的 session_list：一次提交都没有', () => {
    let commits = 0;
    act(() => {
      root.render(
        <Profiler id="shell" onRender={() => { commits++; }}>
          <ThemeContext.Provider value={DARK}><MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} /></ThemeContext.Provider>
        </Profiler>
      );
    });
    feedSessions();
    const list = { type: 'session_list', sessions: SESSIONS.map(s => ({ sessionId: s.sessionId, machineId: 'workbox' })) };
    act(() => ws().emit(list));
    commits = 0;
    for (let k = 0; k < 20; k++) act(() => ws().emit(list));
    expect(commits).toBe(0);
  });

  test('某个会话有新展示：只有它那一行的徽标重渲染', async () => {
    await openTwoAndDrawer();
    act(() => ws().emit({ type: 'show_state', machineId: 'workbox', sessionId: 'cc-7', presentationId: 'p1', presentationTarget: '/work/p7/plan.md', seen: false,
      entries: [{ target: '/work/p7/plan.md', title: '计划', kind: 'md', at: 2, pinned: false }] }));
    expect(renders.keyBar).toBe(0);
    expect(renders.badge).toBeLessThanOrEqual(2);
    expect(host.querySelectorAll('[data-show-badge]')).toHaveLength(1);
  });
});
