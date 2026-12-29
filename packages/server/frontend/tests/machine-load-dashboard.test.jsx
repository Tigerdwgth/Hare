// 桌面版的机器负载（docs/machine-load-and-migration.md 第 4 节）端到端接线：machine_list(stats) / machine_stats → 设置里的负载条、
// 机器忙时建议迁走的会话、目录页给新会话推荐的机器。App → Dashboard → SessionTabs 全是真组件，事件真派发；
// 替身只有宿主 API（见 tests/support/dashboard-harness.js）。消息形状照三方契约（候选、stats）。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { openSettings } from './support/settings';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const NOW = Date.now();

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
});

// ── 小工具 ──
const ws = () => FakeWebSocket.instances.at(-1);
const sent = (type) => ws().sent.filter(m => m.type === type);
const buttons = (scope = host) => Array.from(scope.querySelectorAll('button'));
const byText = (text, scope = host) => buttons(scope).find(b => b.textContent.trim() === text);
const item = (name) => Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes(name));
const menuItem = (label) => Array.from(document.querySelectorAll('.hare-pop > div')).find(d => d.textContent === label);

const fire = async (el, type, init = {}) => {
  let ev;
  await act(async () => {
    ev = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10, ...init });
    el.dispatchEvent(ev);
  });
  return ev;
};
const click = (el) => fire(el, 'click');
// 文件页签、改密码弹窗是懒加载分块：点开后等分块到了再看
const openLazy = async (el) => { await click(el); await act(() => vi.dynamicImportSettled()); };
const contextMenu = (el) => fire(el, 'contextmenu');
async function waitFor(pred, what) {
  for (let i = 0; i < 100 && !pred(); i++) await act(async () => { await sleep(10); });
  if (!pred()) throw new Error(`等不到：${what}`);
}

// ── 契约形状的数据 ──
function stats(over = {}) {
  return {
    at: NOW, os: { platform: 'linux', arch: 'x64', release: '6.8.0' },
    cpu: { cores: 64, load1: 12.4, util: 0.19 },
    mem: { totalMB: 515000, availMB: 402000 },
    gpus: [{ index: 3, busId: '00000000:81:00.0', name: 'NVIDIA L20', util: 0.05, memUsedMB: 512, memTotalMB: 46068 }],
    gpuError: null,
    disk: [{ path: '/home/sam/data', freeGB: 820 }],
    agents: { claude: '2.1.329', codex: '0.171.0' },
    ...over,
  };
}
const LOAD_A = { agentSessions: 3, running: 2, idle: 1, waiting: 0 };
const machinesNew = () => [
  { machineId: 'mA', defaultWorkDir: '/w', stats: stats(), load: LOAD_A, capabilities: ['messaging/1', 'stats/1'] },
  { machineId: 'mB', defaultWorkDir: '/w', stats: null, load: { agentSessions: 0, running: 0, idle: 0, waiting: 0 }, capabilities: ['messaging/1'] },
];
const machinesOld = () => [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }];

const sessionsA = () => [
  { sessionId: 'api', cwd: '/w/api', tool: 'claude', isRunning: true, phase: 'running', agent: 'claude' },
  { sessionId: 'train', cwd: '/w/train', tool: 'codex', isRunning: false, phase: 'idle', agent: 'codex' },
  { sessionId: 'sh', cwd: '/w', tool: 'bash', isRunning: false, phase: 'unknown', agent: 'shell' },
];

async function boot({ machines = machinesNew() } = {}) {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'whoami', role: 'user', username: 'alice' });
    ws().emit({ type: 'machine_list', machines });
    ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: sessionsA() });
  });
}
describe('机器忙，建议迁走', () => {
  test('rebalance opens the suggested migration without requesting a plan until clicked', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'migrations', migrations: [] });
      ws().emit({ type: 'machine_list', machines: machinesNew(), rebalanceSuggestions: [{ machineId: 'mA', sessionId: 'api', to: 'mB' }] });
    });
    await click((await openSettings(host, '开发机负载')).querySelector('[aria-label="机器忙，建议迁走"] button'));
    await waitFor(() => sent('migrate_candidates').length, 'migration candidates');
    const requestId = sent('migrate_candidates').at(-1).requestId;
    await act(async () => ws().emit({ type: 'migration_candidates', machineId: 'mA', sessionId: 'api', requestId,
      machines: [{ machineId: 'mB', score: 90, blockers: [], reasons: [] }] }));
    expect(host.querySelector('.migrate-candidate[aria-pressed="true"]').dataset.machine).toBe('mB');
    expect(sent('migrate_plan')).toHaveLength(0);
    await click(byText('查看迁到 mB 的计划'));
    expect(sent('migrate_plan').at(-1)).toMatchObject({ sessionId: 'api', machineId: 'mA', to: 'mB' });
  });
  test('a suggestion inside the Machines dialog opens the migrate dialog above it', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'whoami', role: 'admin', username: 'alice' });
      ws().emit({ type: 'migrations', migrations: [] });
      ws().emit({ type: 'machine_list', machines: machinesNew(), rebalanceSuggestions: [{ machineId: 'mA', sessionId: 'api', to: 'mB' }] });
    });
    await openLazy(buttons(await openSettings(host, '管理')).find(b => b.textContent === '管理开发机'));
    const machines = host.querySelector('[role="dialog"][aria-label="开发机"]');
    await openLazy(machines.querySelector('[aria-label="机器忙，建议迁走"] button'));
    const layer = el => Number(el.closest('[style*="z-index"]').style.zIndex);
    expect(layer(host.querySelector('.migrate-overlay'))).toBeGreaterThan(layer(machines));
  });
});

describe('旧 relay（machine_list 没有 stats）', () => {
  test('设置里一句说明，不画空行；目录页没等到推荐就不提', async () => {
    await boot({ machines: machinesOld() });
    expect(host.querySelector('select')).toBeNull();   // 开发机下拉照旧
    // 负载在「设置」面板里；旧 relay 没有负载字段 → 面板里一句说明，不画空行
    await click(host.querySelector('button[aria-label="设置"]'));
    await waitFor(() => host.querySelector('[role="dialog"][aria-label="设置"]'), '设置');
    const settings = host.querySelector('[role="dialog"][aria-label="设置"]');
    const settingsTab = (name) => Array.from(settings.querySelectorAll('[role="tab"]')).find(b => b.textContent === name);
    // 账号就在设置里（第一个页签）：侧栏顶部不再常驻头像行，也没有单独的个人信息弹窗；昵称、头像直接在这里改
    expect(host.querySelector('button[aria-label="个人信息"]')).toBeNull();
    expect(settingsTab('账号').getAttribute('aria-selected')).toBe('true');
    const account = settings.querySelector('[aria-label="账号"]');
    expect(account.querySelector('#profile-nickname').placeholder).toBe('alice');
    expect(account.textContent).toContain('登录账号 alice');
    // 界面语言、主题、强调色在「外观」页签（docs/appearance.md），账号页签只剩资料与密码
    expect(buttons(account).map(b => b.textContent)).toEqual(['点击选择图片，或拖进来', '恢复默认头像', '保存', '修改密码', '退出登录']);
    await click(settingsTab('外观'));
    expect(settings.querySelector('[aria-label="外观"] [data-locale="en"]')).toBeTruthy();
    await click(settingsTab('账号'));
    // 负载在「开发机负载」页签；旧 relay 没有负载字段 → 一句说明，不画空行
    await click(settingsTab('开发机负载'));
    expect(settings.querySelector('[aria-label="账号"]').hidden).toBe(true);
    expect(settings.querySelector('.machine-load-row')).toBeNull();
    expect(settings.textContent).toContain('没有负载数据');
    // 「修改密码」= 设置关掉、改密码弹窗打开
    await click(settingsTab('账号'));
    await openLazy(buttons(settings).find(b => b.textContent === '修改密码'));
    expect(host.querySelector('[role="dialog"][aria-label="设置"]')).toBeNull();
    expect(host.querySelector('input[type="password"]')).toBeTruthy();
    await click(buttons().find(b => b.textContent === '取消'));
    await click(host.querySelector('button[aria-label="设置"]'));
    await click(buttons(host.querySelector('[role="dialog"][aria-label="设置"]')).find(b => b.textContent === '关闭'));
    expect(host.querySelector('[role="dialog"][aria-label="设置"]')).toBeNull();
    await contextMenu(item('train'));
    expect(menuItem('置顶')).toBeTruthy();
    await fire(document.body, 'mousedown');
    await openLazy(byText('目录'));
    expect(host.querySelector('.machine-suggestion')).toBeNull();
  });
});

describe('机器负载', () => {
  test('在「设置」面板里：每台机器一行 CPU / 内存 / GPU（nvidia-smi 编号 + 型号）与跑 / 闲 / 等；旧 daemon 显示「—」；machine_stats 更新', async () => {
    await boot();
    // 侧栏不常驻负载行（机器一多会挤掉会话列表），没有全局机器选择；负载在 ⚙ 设置里
    expect(host.querySelector('.machine-load-row')).toBeNull();
    expect(host.querySelector('select')).toBeNull();
    await click(host.querySelector('button[aria-label="设置"]'));
    await click(Array.from(host.querySelectorAll('[role="dialog"][aria-label="设置"] [role="tab"]')).find(b => b.textContent === '开发机负载'));
    expect(host.querySelector('[role="dialog"][aria-label="设置"] [aria-label="开发机负载"]')).toBeTruthy();
    const rowA = host.querySelector('.machine-load-row[data-machine-id="mA"]');
    const rowB = host.querySelector('.machine-load-row[data-machine-id="mB"]');
    expect(rowA.querySelector('[data-load="CPU"]').textContent).toBe('CPU19%');
    expect(rowA.querySelector('[data-load="内存"]').textContent).toBe('内存22%');
    expect(rowA.querySelector('[data-load="GPU 3 L20"]').textContent).toBe('GPU 3 L205%');
    expect(rowA.querySelector('.load-counts').textContent).toBe('跑 2 · 闲 1 · 等 0');
    expect(rowB.querySelector('.load-none').textContent).toBe('—');

    await act(async () => {
      ws().emit({ type: 'machine_stats', machineId: 'mA', stats: stats({ cpu: { cores: 64, load1: 40, util: 0.55 } }), load: { ...LOAD_A, waiting: 1 } });
      ws().emit({ type: 'machine_stats', machineId: 'mB', stats: stats({ gpus: [], gpuError: 'Failed to initialize NVML: Driver/library version mismatch' }), load: { agentSessions: 1, running: 0, idle: 1, waiting: 0 } });
    });
    expect(rowA.querySelector('[data-load="CPU"]').textContent).toBe('CPU55%');
    expect(rowA.querySelector('.load-counts').textContent).toBe('跑 2 · 闲 1 · 等 1');
    expect(host.querySelector('.machine-load-row[data-machine-id="mB"]').textContent).toContain('GPU 异常');


  });

  test('目录页推荐仅作提示，不改默认选择', async () => {
    await boot();
    await openLazy(byText('目录'));
    const [req] = sent('suggest_machines');
    expect(req).toEqual({ type: 'suggest_machines', requestId: expect.any(String), purpose: 'new_session' });
    await act(async () => {
      ws().emit({
        type: 'machine_suggestions', requestId: req.requestId, purpose: 'new_session',
        machines: [
          { machineId: 'mB', score: 80, reasons: ['CPU 空闲 81%', 'L20 空闲显存 45GB'], blockers: [] },
          { machineId: 'mA', score: 50, reasons: ['CPU 空闲 45%'], blockers: [] },
        ],
      });
    });
    expect(host.querySelector('.machine-suggestion').textContent).toContain('推荐 mB：CPU 空闲 81% · L20 空闲显存 45GB');
    expect(Array.from(host.querySelectorAll('select')).map(s => s.value)).toEqual(['mA']);
    expect(localStorage.getItem('preferredMachine')).toBeNull();   // 推荐不是用户的选择，不写进偏好
  });

  test('已明确选过机器：推荐不改选择，点「改用它」才换', async () => {
    localStorage.setItem('preferredMachine', 'mA');
    await boot();
    await openLazy(byText('目录'));
    const [req] = sent('suggest_machines');
    await act(async () => {
      ws().emit({ type: 'machine_suggestions', requestId: req.requestId, purpose: 'new_session', machines: [{ machineId: 'mB', score: 80, reasons: ['CPU 空闲 81%'], blockers: [] }] });
    });
    expect(Array.from(host.querySelectorAll('select')).map(s => s.value)).toEqual(['mA']);
    await click(byText('改用它'));
    expect(Array.from(host.querySelectorAll('select')).map(s => s.value)).toEqual(['mB']);
  });

  test('没收到回复（或候选全被挡住）就维持原来的默认机器', async () => {
    await boot();
    await openLazy(byText('目录'));
    expect(Array.from(host.querySelectorAll('select')).map(s => s.value)).toEqual(['mA']);
    const [req] = sent('suggest_machines');
    await act(async () => {
      ws().emit({ type: 'machine_suggestions', requestId: req.requestId, purpose: 'new_session', machines: [{ machineId: 'mB', score: 0, reasons: [], blockers: ['磁盘不足 2GB'] }] });
    });
    expect(Array.from(host.querySelectorAll('select')).map(s => s.value)).toEqual(['mA']);
    expect(host.querySelector('.machine-suggestion')).toBeNull();
  });
});
