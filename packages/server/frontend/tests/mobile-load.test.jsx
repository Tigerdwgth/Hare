// 手机版的机器负载（docs/machine-load-and-migration.md 6.2）：列表工具条上的「负载」→ 每台机器一行。
// useRelay / MobileShell / MobileSessionList 全是真组件；替身只有宿主 API（tests/support/dashboard-harness.js）。

import { test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();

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
});

const ws = () => FakeWebSocket.instances.at(-1);
const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
function stats() {
  return {
    at: NOW, os: { platform: 'darwin', arch: 'arm64', release: '25.2.0' },
    cpu: { cores: 10, load1: 2.1, util: 0.31 }, mem: { totalMB: 32768, availMB: 16384 },
    gpus: [], gpuError: null, disk: [{ path: '/Users/alice', freeGB: 120 }], agents: { claude: '2.1.329' },
  };
}
async function boot({ newRelay = true } = {}) {
  await act(async () => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} />
      </ThemeContext.Provider>
    );
  });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'whoami', role: 'user', username: 'alice' });
    ws().emit({
      type: 'machine_list', machines: newRelay
        ? [
          { machineId: 'workbox', defaultWorkDir: '/work', stats: stats(), load: { agentSessions: 2, running: 1, idle: 1, waiting: 0 }, capabilities: ['stats/1'] },
          { machineId: 'gpu', defaultWorkDir: '/work', stats: null, load: { agentSessions: 0, running: 0, idle: 0, waiting: 0 }, capabilities: [] },
        ]
        : [{ machineId: 'workbox', defaultWorkDir: '/work' }],
    });
    ws().emit({
      type: 'active_sessions', machineId: 'workbox', sessions: [
        { sessionId: 'cc-one', cwd: '/work/alpha', tool: 'claude', isRunning: true, phase: 'running', agent: 'claude', mtime: new Date().toISOString() },
        { sessionId: 'cc-two', cwd: '/work/beta', tool: 'claude', isRunning: false, phase: 'idle', agent: 'claude', mtime: new Date().toISOString() },
      ],
    });
  });
}

test('旧 relay：没有负载面板入口', async () => {
  await boot({ newRelay: false });
  expect(host.querySelector('[aria-label="开发机负载"]')).toBeNull();
});

test('负载面板：有数据的画 CPU / 内存与跑 / 闲 / 等，旧 daemon 写「—」', async () => {
  await boot();
  await click(host.querySelector('[aria-label="开发机负载"]'));
  const chips = ['gpu', 'workbox'].map(mid => host.querySelector(`.machine-load-row[data-machine-id="${mid}"]`));
  expect(chips).toHaveLength(2);
  expect(chips[1].querySelector('[data-load="CPU"]').textContent).toBe('CPU31%');   // 按 machineId 排：gpu、workbox
  expect(chips[1].querySelector('[data-load="内存"]').textContent).toBe('内存50%');
  expect(chips[1].querySelector('.load-counts').textContent).toBe('跑 1 · 闲 1 · 等 0');
  expect(chips[0].querySelector('.load-none').textContent).toBe('—');
});
