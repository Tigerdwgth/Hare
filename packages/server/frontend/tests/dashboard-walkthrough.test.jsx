// 2026-11-19 Web Dashboard 走查出的交互问题回归（桌面版）。
// App → Dashboard → SessionTabs / TerminalPanel 全是真组件、事件真派发；
// 替身只有宿主 API（WebSocket 构造器、fetch、window.confirm、布局尺寸），见 support/dashboard-harness.js。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost, confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';
import { openSettings } from './support/settings';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const decode = (data) => new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)));

let host;
let root;
let restoreHost;
let confirms;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok');
  restoreHost = installDashboardHost();
  confirms = [];
  // 记下确认语，并且一律点「取消」：这里只看问了什么，不真停
  window.confirm = (text) => { confirms.push(text); return false; };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const emit = (msg) => act(async () => { ws().emit(msg); });
const sent = (type) => ws().sent.filter(m => m.type === type);
const click = (el) => act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

async function boot({ role = 'admin', username = 'admin' } = {}) {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await emit({ type: 'whoami', role, username });
}

const item = (text) => {
  const el = Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes(text));
  if (!el) throw new Error(`找不到含「${text}」的会话行`);
  return el;
};
const sessionMachineOrder = () => Array.from(host.querySelectorAll('.unfiled-list .sess-machine')).map(b => b.textContent);

describe('相同时间的平铺列表顺序不随推送乱跳', () => {
  test('任意一台机器再推一次列表，已有会话顺序不变（同时间按 machineId 排）', async () => {
    await boot();
    await emit({ type: 'machine_list', machines: [{ machineId: 'gpu-b' }, { machineId: 'edgebox' }, { machineId: 'workbox' }] });
    // 首轮恰好按字母序到达：旧代码这时的顺序也是对的，乱跳发生在之后的周期推送
    await emit({ type: 'active_sessions', machineId: 'edgebox', sessions: [{ sessionId: 'a1', cwd: '/a', tool: 'bash' }] });
    await emit({ type: 'active_sessions', machineId: 'gpu-b', sessions: [{ sessionId: 'b1', cwd: '/b', tool: 'bash' }] });
    await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'm1', cwd: '/m', tool: 'bash' }] });
    const before = sessionMachineOrder();
    expect(before).toEqual(['edgebox', 'gpu-b', 'workbox']);

    // 周期推送：旧代码在这里变成 edgebox, workbox, gpu-b（刚推送的被挪到末尾）
    await emit({ type: 'active_sessions', machineId: 'gpu-b', sessions: [{ sessionId: 'b1', cwd: '/b', tool: 'bash' }, { sessionId: 'b2', cwd: '/b2', tool: 'bash' }] });
    expect(sessionMachineOrder()).toEqual(['edgebox', 'gpu-b', 'gpu-b', 'workbox']);
    await emit({ type: 'active_sessions', machineId: 'edgebox', sessions: [{ sessionId: 'a1', cwd: '/a', tool: 'bash' }] });
    expect(sessionMachineOrder()).toEqual(['edgebox', 'gpu-b', 'gpu-b', 'workbox']);
  });

  test('首轮到达顺序不是字母序时也按 machineId 排（各设备、每次刷新看到的一样）', async () => {
    await boot();
    await emit({ type: 'machine_list', machines: [{ machineId: 'gpu-10' }, { machineId: 'gpu-2' }] });
    await emit({ type: 'active_sessions', machineId: 'gpu-10', sessions: [{ sessionId: 'x', cwd: '/x', tool: 'bash' }] });
    await emit({ type: 'active_sessions', machineId: 'gpu-2', sessions: [{ sessionId: 'y', cwd: '/y', tool: 'bash' }] });
    expect(sessionMachineOrder()).toEqual(['gpu-2', 'gpu-10']);
  });
});

describe('停止按钮防误杀', () => {
  async function feed() {
    await emit({ type: 'machine_list', machines: [{ machineId: 'mA' }] });
    await emit({ type: 'active_sessions', machineId: 'mA', sessions: [
      { sessionId: 'build', cwd: '/w/build', tool: 'bash' },
      { sessionId: 'their-work', cwd: '/w/theirs', tool: 'claude', sharedBy: 'bob' },
    ] });
  }
  const stopBtn = (row) => row.querySelector('button[title="停止此会话"]');

  test('确认语写明「机器名:会话名」和实际在跑的工具，不再一律说 claude', async () => {
    await boot();
    await feed();
    await click(stopBtn(item('/w/build')));
    expect(confirms).toEqual([]);                // 应用内确认框，不弹原生 confirm
    expect(confirmDialog().textContent).toContain('确定停止「mA:build」？里面运行的 bash 进程将被终止。');
    await click(confirmDialogButton('cancel'));
    expect(confirmDialog()).toBeNull();
    expect(sent('stop_terminal')).toEqual([]);   // 点了取消，什么都不发
  });

  test('停止按钮平时不可见、不接点击，悬停或键盘聚焦这一行才露出来，使用统一的点按尺寸', async () => {
    await boot();
    await feed();
    const row = item('/w/build');
    const btn = stopBtn(row);
    expect(btn.style.opacity).toBe('0');
    expect(btn.style.pointerEvents).toBe('none');
    expect(btn.style.minWidth).toBe('var(--hare-control-size, 28px)');
    expect(btn.style.minHeight).toBe('var(--hare-control-size, 28px)');

    await act(async () => { row.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
    expect(stopBtn(item('/w/build')).style.opacity).toBe('1');
    expect(stopBtn(item('/w/build')).style.pointerEvents).toBe('auto');
    await act(async () => { item('/w/build').dispatchEvent(new window.MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); });
    expect(stopBtn(item('/w/build')).style.opacity).toBe('0');

    await act(async () => { item('/w/build').querySelector('button.sess-name').focus(); });
    expect(stopBtn(item('/w/build')).style.opacity).toBe('1');
  });

  test('别人共享进来的会话不显示停止按钮', async () => {
    await boot({ role: 'user', username: 'alice' });
    await feed();
    expect(item('/w/theirs').textContent).toContain('共享');
    expect(stopBtn(item('/w/theirs'))).toBeNull();
    expect(stopBtn(item('/w/build'))).not.toBeNull();
  });
});

describe('Opus / Fable 切模型只对 claude 会话', () => {
  const pill = (label) => Array.from(host.querySelectorAll('button.model-pill')).find(b => b.textContent === label);

  async function openSession(cwd) {
    await click(item(cwd));
    await act(async () => { await sleep(80); });
  }

  test('当前终端是 bash：标题栏显示会话信息和停止按钮，隐藏模型按钮', async () => {
    await boot();
    await emit({ type: 'machine_list', machines: [{ machineId: 'mA' }] });
    await emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'sh', cwd: '/w/sh', tool: 'bash' }] });
    await openSession('/w/sh');

    const heading = host.querySelector('[data-terminal-heading]');
    expect(heading.textContent).toContain('/w/sh');
    expect(heading.textContent).toContain('mA');
    expect(heading.querySelector('button[aria-label="停止会话"]')).toBeTruthy();
    expect(pill('Opus')).toBeUndefined();
    expect(sent('terminal_input').map(m => decode(m.data))).toEqual([]);
  });

  test('当前终端是 Codex 同样隐藏模型按钮', async () => {
    await boot();
    await emit({ type: 'machine_list', machines: [{ machineId: 'mA' }] });
    await emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'new-codex-1', cwd: '/w/cx', tool: 'codex' }] });
    await openSession('/w/cx');
    expect(pill('Fable')).toBeUndefined();
  });

  test('切模型跟随前台程序进出 Claude', async () => {
    await boot();
    await emit({ type: 'machine_list', machines: [{ machineId: 'workbox' }] });
    const report = (tool, agent) => emit({ type: 'active_sessions', machineId: 'workbox',
      sessions: [{ sessionId: 'main', cwd: '/work', tool, agent }] });
    await report('claude', 'shell');
    await openSession('/work');
    expect(pill('Opus')).toBeUndefined();
    await report('bash', 'claude');
    expect(pill('Opus').disabled).toBe(false);
  });

  test('当前终端是 claude：可用，点了发 /model', async () => {
    await boot();
    await emit({ type: 'machine_list', machines: [{ machineId: 'mA' }] });
    await emit({ type: 'active_sessions', machineId: 'mA', sessions: [{ sessionId: 'new-claude-1', cwd: '/w/cc', tool: 'claude' }] });
    await openSession('/w/cc');

    const fable = pill('Fable');
    expect(fable.disabled).toBe(false);
    await click(fable);
    // Allow the old scheduled confirmation keystrokes to fire as well.
    await act(async () => { await sleep(2800); });
    expect(sent('terminal_input').map(m => decode(m.data))).toEqual(['\x03', '/model fable\r']);
  });
});

describe('「添加用户」只给管理员', () => {
  const tabs = settings => [...settings.querySelectorAll('[role=tab]')].map(tab => tab.textContent);
  const actions = settings => [...settings.querySelectorAll('button')].map(b => b.textContent);
  test('普通用户的设置里没有「管理」这一页', async () => {
    await boot({ role: 'user', username: 'alice' });
    const settings = await openSettings(host);
    expect(tabs(settings)).not.toContain('管理');
    // 修改密码、退出登录这类自己的操作照常在
    expect(actions(settings)).toEqual(expect.arrayContaining(['修改密码', '退出登录']));
  });

  test('管理员看得到', async () => {
    await boot({ role: 'admin', username: 'admin' });
    expect(actions(await openSettings(host, '管理'))).toEqual(expect.arrayContaining(['添加用户', '管理开发机']));
  });
});
