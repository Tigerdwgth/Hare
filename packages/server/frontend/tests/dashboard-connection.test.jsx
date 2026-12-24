// 桌面版 Dashboard 在「连接」与「登录态」边界上的端到端回归（2026-11-19 第二轮审查）。
// App → Dashboard → SessionTabs / FileBrowser / TerminalPanel / PixelView 全是真组件，事件真派发；
// 替身只有宿主 API（见 tests/support/dashboard-harness.js）。
//
// 锁住的几件事：
//  · 断线重连握手期间 Dashboard 一重渲染，目录树就对 CONNECTING 的连接 send → 抛异常 → 整页白屏；
//  · 握手期间点「停止」「预览」同样会抛，且界面装作做成了；
//  · 退出登录后，同一浏览器下一个登录的人继承上一个人开着的终端（自动按旧 sessionId 开 PTY）；
//  · 建连日志把带登录票的 WebSocket 地址打进控制台；
//  · 开发机侧的 pty_error（PTY 起不来）被当成「无权」，标签一闪就静默关掉；
//  · 每条 hook 事件都让 Dashboard 整体重渲染一次（哪怕灯本来就是这个颜色）；
//  · 像素小镇每次 Dashboard 重渲染都重算一遍楼层、重读一遍座位表；

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { SettingsModal as TownSettings } from '../src/pixel-components/SettingsModal';
import { signIn, readSessionToken } from '../src/session-ticket';
import { FakeWebSocket, installDashboardHost, confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';
import { openSettings, settingOption, settingValue } from './support/settings';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let host;
let root;
let restoreHost;
let commits;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok-alice');
  restoreHost = installDashboardHost();
  commits = 0;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const sent = (type, socket = ws()) => socket.sent.filter(m => m.type === type);

async function boot() {
  await act(async () => {
    root.render(<Profiler id="app" onRender={() => { commits++; }}><App /></Profiler>);
  });
  await act(async () => { ws().open(); });
}

async function feedOneMachine() {
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
    ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a', tool: 'bash' }] });
  });
}

const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
const item = (cwd) => Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes(cwd));
const tabBtn = (label) => Array.from(host.querySelectorAll('.tab-btn')).find(b => b.textContent.startsWith(label));
const composers = () => host.querySelectorAll('textarea[aria-label="终端输入框"]');
const openTerminalsStored = () => JSON.parse(localStorage.getItem('openTerminals') || '[]');

/** 断开当前连接，等 Dashboard 起好下一条 —— 下一条停在握手中（CONNECTING）。 */
async function dropAndReconnecting() {
  const first = ws();
  FakeWebSocket.startConnecting = true;
  await act(async () => { first.close(); });
  await act(async () => { await sleep(1100); });
  expect(ws()).not.toBe(first);
  expect(ws().readyState).toBe(FakeWebSocket.CONNECTING);
  return first;
}

test('像素小镇里改提示音，设置里跟着变；反过来也一样', async () => {
  await boot();
  const settings = await openSettings(host, '通知');
  const town = document.createElement('div'), townRoot = createRoot(town);
  await act(async () => { townRoot.render(<TownSettings isOpen onClose={() => {}} isDebugMode={false} onToggleDebugMode={() => {}} />); });
  const inTown = () => Array.from(town.querySelectorAll('button')).find(b => b.textContent.startsWith('Sound Notifications'));
  const states = () => [settingValue(settings, 'sound') === 'true', inTown().textContent.endsWith('X')];
  expect(states()).toEqual([false, false]);
  await click(inTown());
  expect(states()).toEqual([true, true]);
  await click(settingOption(settings, 'sound', false));
  expect(states()).toEqual([false, false]);
  await act(async () => { townRoot.unmount(); });
});

test('一直收不到消息列表（连不上、旧 relay）：一秒后照样给出空页和「新建」', async () => {
  await boot();
  await feedOneMachine();
  expect(host.textContent).not.toContain('选择或新建会话');
  await act(async () => { await sleep(1100); });
  expect(host.textContent).toContain('选择或新建会话');
});

describe('断线重连的握手期间', () => {
  test('离线点置顶保留原分组并提示失败', async () => {
    await boot();
    await feedOneMachine();
    await dropAndReconnecting();
    await act(async () => item('/a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    await click([...document.querySelectorAll('.hare-pop > div')].find(el => el.textContent === '置顶'));
    expect(host.querySelector('button.pinned-toggle')).toBeNull();
    expect(sent('pin_session')).toEqual([]);
    expect(host.textContent).toContain('还没连上服务器，稍后再试');
  });

  test('用量页重连后切回终端才在新连接上重新打开', async () => {
    await boot();
    await feedOneMachine();
    await click(item('/a'));
    // The first session click loads TerminalPanel. Its mount sends open_terminal.
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(sent('open_terminal')).toHaveLength(1);
    await click(host.querySelector('.view-switcher button[aria-label="用量"]'));
    await dropAndReconnecting();
    await act(async () => { ws().open(); await sleep(160); });
    expect(sent('open_terminal')).toHaveLength(0);
    await click(host.querySelector('.view-switcher button[aria-label="终端"]'));
    await vi.waitFor(() => expect(sent('open_terminal').map(m => m.sessionId)).toEqual(['main']));
  });

  test('开着「目录」页时 Dashboard 重渲染不白屏；连上后目录树在新连接上重新列目录', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
    });
    await click(tabBtn('目录'));
    await dropAndReconnecting();

    // 握手期间任何一次 Dashboard 重渲染（这里用打开设置）都会把还在握手的连接传给目录树
    await openSettings(host);
    expect(tabBtn('目录')).toBeTruthy();                      // 页面还在，没被卸载

    await act(async () => { ws().open(); });
    expect(sent('list_dir')).toEqual([{ type: 'list_dir', machineId: 'mA', path: '/w', requestId: expect.any(String) }]);
  });

  test('点「停止」不抛异常、不装作停掉了，给出没连上的提示', async () => {
    await boot();
    await feedOneMachine();
    await dropAndReconnecting();

    await click(item('/a').querySelector('button[title="停止此会话"]'));
    expect(confirmDialog()).toBeNull();                        // 没连上就不问了，直接说
    expect(item('/a')).toBeTruthy();                          // 没发出去就别从列表里摘
    expect(host.textContent).toContain('还没连上服务器，稍后再试');
  });
});

describe('退出登录', () => {
  test('下一个在这个浏览器登录的人不继承上一个人开着的终端和浏览过的目录', async () => {
    await boot();
    await feedOneMachine();
    await click(item('/a'));
    await click(tabBtn('目录'));
    expect(openTerminalsStored()).toHaveLength(1);
    expect(localStorage.getItem('lastDir:mA')).toBe('/w');

    await click(Array.from((await openSettings(host)).querySelectorAll('button')).find(b => b.textContent === '退出登录'));
    await click(confirmDialogButton('confirm'));
    expect(readSessionToken()).toBeNull();
    expect(localStorage.getItem('openTerminals')).toBeNull();
    expect(localStorage.getItem('lastDir:mA')).toBeNull();

    // bob 在同一个浏览器登录：一个终端都不该自动挂上，更不能按 alice 的 sessionId 开 PTY
    act(() => root.unmount());
    signIn('tok-bob');
    root = createRoot(host);
    await boot();
    await feedOneMachine();
    await act(async () => { await sleep(150); });
    expect(composers()).toHaveLength(0);
    expect(sent('open_terminal')).toEqual([]);
  });
});

describe('登录票不进日志', () => {
  test('建连日志里没有票；票照常随握手带给 relay', async () => {
    const logged = [];
    const origLog = console.log;
    console.log = (...args) => { logged.push(args.map(String).join(' ')); };
    try {
      await boot();
    } finally {
      console.log = origLog;
    }
    expect(logged.some(line => line.includes('WebSocket connecting'))).toBe(true);
    expect(logged.filter(line => line.includes('tok-alice'))).toEqual([]);
    expect(new URL(ws().url).searchParams.get('token')).toBe('tok-alice');
  });
});

describe('pty_error 分清「开发机处理失败」与「无权」', () => {
  test('PTY 起不来保留标签，访问被拒关闭标签，两种失败都显示原因', async () => {
    await boot();
    await feedOneMachine();
    await click(item('/a'));
    await act(async () => { await sleep(150); });
    expect(sent('open_terminal')).toHaveLength(1);

    await act(async () => {
      ws().emit({ type: 'pty_error', action: 'pty_open', machineId: 'mA', sessionId: 'main', error: 'posix_spawnp failed.' });
    });
    expect(composers()).toHaveLength(1);
    expect(openTerminalsStored()).toHaveLength(1);
    expect(host.textContent).toContain('终端操作失败：posix_spawnp failed.');

    await act(async () => {
      ws().emit({ type: 'pty_error', action: 'open_terminal', machineId: 'mA', sessionId: 'main', error: '无权访问该会话' });
    });
    expect(composers()).toHaveLength(0);
    expect(host.textContent).toContain('无权访问该会话');
    expect(openTerminalsStored()).toEqual([]);
  });
});

test('terminal heading follows all five relay states and a failed read receipt leaves Done visible', async () => {
  await boot();
  await feedOneMachine();
  await click(item('/a'));
  const heading = host.querySelector('[data-terminal-heading]');
  for (const [statusPhase, label] of [['idle', '空闲'], ['working', '工作中'], ['permission', '等你确认'],
    ['question', '等你回答'], ['done', '已完成']]) {
    await act(async () => ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [
      { sessionId: 'main', cwd: '/a', tool: 'bash', statusPhase,
        completionId: statusPhase === 'done' ? 'turn' : null, completionUnread: statusPhase === 'done' },
    ] }));
    expect(heading.querySelector('[role="img"]').getAttribute('aria-label')).toBe(label);
    expect(heading.textContent).toContain(label);
  }
  expect(sent('read_session_completion')).toEqual([
    { type: 'read_session_completion', machineId: 'mA', sessionId: 'main', completionId: 'turn' },
  ]);
  await act(async () => ws().emit({ type: 'session_status_error', machineId: 'mA', sessionId: 'main',
    code: 'session_status_save_failed', params: { detail: 'ENOSPC' } }));
  expect(Array.from(host.querySelectorAll('[role="status"]'), el => el.textContent)).toContain('无法保存会话状态：ENOSPC');
  expect(heading.textContent).toContain('已完成');
});

describe('不白白重渲染', () => {
  test('灯已经亮着时再来一条 running 的 hook 事件：Dashboard 不提交新的一帧', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a', tool: 'bash', isRunning: true }] });
    });
    const hook = (sessionId, hookState) => act(async () => {
      ws().emit({ type: 'hook_event', machineId: 'mA', sessionId, hookEvent: 'PostToolUse', hookState });
    });
    // 第一条之后 React 才走得到「状态没变、不渲染」的快速路径（eager bailout 的前提是
    // 这个组件身上没有挂着的更新），所以从第二条起数：之后每一条都不该再提交
    await hook('main', 'running');
    const before = commits;
    await hook('main', 'running');                 // 灯本来就亮着（工具调用当心跳，一轮几十条）
    await hook('main', 'running');
    await hook('0a1b2c3d-not-in-list', 'done');    // claude 的 UUID，列表里是会话名，对不上
    expect(commits).toBe(before);
  });

  test('像素小镇：与会话无关的重渲染不重算楼层', async () => {
    await boot();
    await feedOneMachine();
    await click(Array.from(host.querySelectorAll('button')).find(b => b.textContent.includes('像素')));
    // 视图是按需加载的，等它挂上并跑完首轮
    for (let i = 0; i < 150 && !host.querySelector('[data-testid="pixel-machine-tabs"]'); i++) {   // 全量并行跑时首次转译像素分块要 0.4s 以上
      await act(async () => { await sleep(20); });
    }
    expect(host.querySelector('[data-testid="pixel-machine-tabs"]')).toBeTruthy();

    // 每次楼层规划都要现量一次画布那块地方 —— 数它被量了几次
    const stage = host.querySelector('[data-testid="pixel-machine-tabs"]').nextElementSibling.firstElementChild;
    let plans = 0;
    stage.getBoundingClientRect = () => { plans++; return Element.prototype.getBoundingClientRect.call(stage); };
    try {
      const settings = await openSettings(host);
      await click(Array.from(settings.querySelectorAll('button')).find(b => b.textContent === '关闭'));
      expect(plans).toBe(0);

      // 会话真的变了才重算
      await act(async () => {
        ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'main', cwd: '/a', tool: 'bash', isRunning: true }] });
      });
      expect(plans).toBeGreaterThan(0);
    } finally {
      delete stage.getBoundingClientRect;
    }
  });
});
