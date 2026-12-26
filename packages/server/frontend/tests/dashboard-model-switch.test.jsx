// 终端标题栏的 Opus / Fable：切换前会先按 Ctrl+C。它在干活、或停着等人时先问一句，空闲时照旧马上切。
// App 是真组件、事件真派发，替身只有宿主 API（tests/support/dashboard-harness.js）。
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, confirmDialog, confirmDialogButton, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host, root, restoreHost;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok');
  restoreHost = installDashboardHost();
});
afterEach(() => { act(() => root.unmount()); host.remove(); restoreHost(); });

const ws = () => FakeWebSocket.instances.at(-1);
const emit = msg => act(async () => { ws().emit(msg); });
const click = el => act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
const wait = ms => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const typed = () => ws().sent.filter(m => m.type === 'terminal_input').map(m => [m.sessionId, atob(m.data)]);
const pill = label => [...host.querySelectorAll('.model-pill')].find(b => b.textContent === label);
const report = statusPhase => emit({ type: 'active_sessions', machineId: 'workbox', sessions: ['api', 'web'].map(sessionId => ({ sessionId, cwd: `/work/${sessionId}`, tool: 'claude', statusPhase })) });
const open = sessionId => click(host.querySelector(`.unfiled-list [data-session-key="workbox::${sessionId}"]`));

async function boot(phase) {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await emit({ type: 'machine_list', machines: [{ machineId: 'workbox' }] });
  await report(phase);
  await open('api');
}

describe('switching the model', () => {
  test.each(['working', 'permission', 'question'])('%s: asks first, and only the confirmation interrupts', async phase => {
    await boot(phase);
    expect(pill('Opus').title).toBe('切换到 Opus（先 Ctrl+C 打断）');
    await click(pill('Opus'));
    expect(confirmDialog().textContent).toContain('先打断它？');
    expect(confirmDialog().textContent).toContain('它正在干活，切换到 Opus 会先打断。');
    await click(confirmDialogButton('cancel'));
    await wait(80);
    expect(typed()).toEqual([]);
    await click(pill('Opus'));
    expect(confirmDialogButton('confirm').textContent).toBe('打断并切换');
    await click(confirmDialogButton('confirm'));
    await wait(80);
    expect(typed()).toEqual([['api', '\x03'], ['api', '/model opus\r']]);
  });

  test.each(['idle', 'done'])('%s: at once', async phase => {
    await boot(phase);
    await click(pill('Fable'));
    expect(confirmDialog()).toBeNull();
    await wait(80);
    expect(typed()).toEqual([['api', '\x03'], ['api', '/model fable\r']]);
  });

  test('goes out over the new connection when the page reconnected while it was asking', async () => {
    await boot('working');
    await click(pill('Opus'));
    const old = ws();
    await act(async () => { old.close(); });
    await wait(1100);
    expect(ws()).not.toBe(old);
    await act(async () => { ws().open(); });
    await emit({ type: 'machine_list', machines: [{ machineId: 'workbox' }] });
    await report('working');
    await click(confirmDialogButton('confirm'));
    await wait(80);
    expect(typed()).toEqual([['api', '\x03'], ['api', '/model opus\r']]);
    expect(old.sent.filter(m => m.type === 'terminal_input')).toEqual([]);
  });

  test('says so when the connection dropped while it was asking', async () => {
    await boot('working');
    await click(pill('Opus'));
    const socket = ws();
    await act(async () => { socket.close(); });
    await click(confirmDialogButton('confirm'));
    expect(host.textContent).toContain('还没连上服务器');
    expect(socket.sent.filter(m => m.type === 'terminal_input')).toEqual([]);
  });
});
