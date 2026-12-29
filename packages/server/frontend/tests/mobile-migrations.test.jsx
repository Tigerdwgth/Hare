// 手机版 agent 跨机迁移（docs/machine-load-and-migration.md 6.2）：只读 —— 会话列表行显示迁移状态（迁移中 → 目标机 / 已迁到 …），
// 不提供发起入口。useRelay / MobileShell / MobileSessionList 全是真组件；替身只有宿主 API（tests/support/dashboard-harness.js）。
// 迁移对象照 relay 契约的 wire 形状写全字段。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.now();
const CONV_A = '3f9a1c2e-5b7d-4e21-9c0a-6d1f2b3c4d5e';
const CONV_B = '7c1d0e9f-2a3b-4c5d-8e9f-0a1b2c3d4e5f';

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
const sent = (type) => ws().sent.filter(m => m.type === type);
const emit = async (...msgs) => { await act(async () => { for (const m of msgs) ws().emit(m); }); };
const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
/** 会话行上的迁移标记：{ 行里的会话名: 标记文字 }。 */
const badges = () => Object.fromEntries(Array.from(host.querySelectorAll('.sess-migration-badge')).map(b => {
  return [b.closest('.mobile-session-row').querySelector('button[title]').getAttribute('aria-label'), b.textContent];
}));

function migration(over = {}) {
  return {
    id: 'mg-3f9a1c2e', owner: 'alice', conversationId: CONV_A, agent: 'claude',
    source: { machineId: 'workbox', sessionId: 'alpha' }, target: { machineId: 'GpuRig', sessionId: null },
    state: 'copying',
    plan: {
      sourceCwd: '/work/alpha', targetCwd: '/home/sam/alpha.hare-3f9a1c2e', totalBytes: 2_097_152,
      files: [{ kind: 'conversation', path: '/Users/alice/.claude/projects/-work-alpha/3f9a1c2e.jsonl', size: 2_097_152 }],
      git: { mode: 'worktree', repoRoot: '/work/alpha', targetRepo: '/home/sam/alpha', branch: 'hare/migrate/3f9a1c2e', unpushed: 0, dirty: 0, untracked: 0, skipped: [] },
      resumeCommand: `claude --resume ${CONV_A}`, warnings: [], blockers: [],
    },
    progress: { bytes: 1_048_576, totalBytes: 2_097_152 }, error: null, rollback: null, finishPending: [],
    createdAt: NOW - 120_000, updatedAt: NOW - 10_000,
    events: [{ at: NOW - 120_000, kind: 'created', text: '发起迁移到 GpuRig' }],
    ...over,
  };
}
const doneBeta = () => migration({
  id: 'mg-7c1d0e9f', conversationId: CONV_B, source: { machineId: 'workbox', sessionId: 'beta' },
  target: { machineId: 'GpuRig', sessionId: 'beta' }, state: 'done', progress: null, updatedAt: NOW - 30_000,
});

async function boot({ withMigrations = true } = {}) {
  await act(async () => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} />
      </ThemeContext.Provider>
    );
  });
  await act(async () => { ws().open(); });
  await emit(
    { type: 'whoami', role: 'user', username: 'alice' },
    { type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }, { machineId: 'GpuRig', defaultWorkDir: '/home/sam' }] },
    {
      type: 'active_sessions', machineId: 'workbox', sessions: [
        { sessionId: 'alpha', cwd: '/work/alpha', tool: 'claude', isRunning: false, phase: 'idle', agent: 'claude', conversationId: CONV_A, mtime: new Date(NOW - 1000).toISOString() },
        { sessionId: 'beta', cwd: '/work/beta', tool: 'claude', isRunning: false, phase: 'idle', agent: 'claude', conversationId: CONV_B, mtime: new Date(NOW).toISOString() },
        { sessionId: 'gamma', cwd: '/work/gamma', tool: 'codex', isRunning: true, phase: 'running', agent: 'codex', conversationId: 'c0ffee00-0000-4000-8000-000000000001', mtime: new Date().toISOString() },
      ],
    },
  );
  if (withMigrations) await emit({ type: 'migrations', migrations: [migration(), doneBeta()] });
}

test('旧 relay（不推 migrations）：行上没有迁移标记', async () => {
  await boot({ withMigrations: false });
  expect(host.querySelector('.sess-migration-badge')).toBeNull();
  expect(sent('list_migrations')).toHaveLength(0);
});

/** 列表的「负载」里点再均衡建议：打开迁移对话框（alpha → GpuRig）。 */
async function openSuggested() {
  const stats = { at: NOW, os: { platform: 'linux', arch: 'x64', release: '6.8.0' }, cpu: { cores: 8, load1: 1, util: 0.1 }, mem: { totalMB: 1000, availMB: 500 }, gpus: [], gpuError: null, disk: [], agents: {} };
  await emit({ type: 'machine_list', machines: ['workbox', 'GpuRig'].map(machineId => ({ machineId, defaultWorkDir: '/work', stats, load: { agentSessions: 1, running: 0, idle: 1, waiting: 0 } })),
    rebalanceSuggestions: [{ machineId: 'workbox', sessionId: 'alpha', to: 'GpuRig' }] });
  await click(host.querySelector('button[aria-label="开发机负载"]'));
  await click(host.querySelector('[aria-label="机器忙，建议迁走"] button'));
  await act(() => vi.dynamicImportSettled());
}
const migrateDialog = () => host.querySelector('[role="dialog"][aria-label="迁移会话"]');

describe('新 relay', () => {
  test('再均衡建议打开的迁移页铺满整屏：外壳只让左右，顶边归顶栏，底边归滚动区', async () => {
    await boot({ withMigrations: false });
    await emit({ type: 'migrations', migrations: [] });
    await openSuggested();
    expect(migrateDialog().closest('[style*="position: fixed"]').style.padding).toBe('0 var(--safe-right) 0 var(--safe-left)');
  });

  test('迁完点「打开新会话」，列表里还没有它：说一声稍等，迁移页留着', async () => {
    await boot({ withMigrations: false });
    await emit({ type: 'migrations', migrations: [] });
    await openSuggested();
    await emit({ type: 'migration_candidates', requestId: sent('migrate_candidates')[0].requestId, machineId: 'workbox', sessionId: 'alpha', agent: 'claude', conversationId: CONV_A,
      machines: [{ machineId: 'GpuRig', cwd: '/home/sam/alpha', blockers: [], warnings: [] }] });
    await click([...migrateDialog().querySelectorAll('button')].find(b => b.textContent.includes('GpuRig') && !b.disabled && b.textContent.startsWith('查看')));
    await emit({ type: 'migration', requestId: sent('migrate_plan')[0].requestId,
      migration: migration({ state: 'done', target: { machineId: 'GpuRig', sessionId: 'alpha' }, progress: null }) });
    await click([...migrateDialog().querySelectorAll('button')].find(b => b.textContent === '打开新会话'));
    expect(host.textContent).toContain('新会话还没出现在列表里，稍等几秒再试');
    expect(migrateDialog()).not.toBeNull();
  });

  test('进行中显示「迁移中 → 目标机」，刚迁走显示「已迁到 目标机」；单条推送更新', async () => {
    await boot();
    expect(badges()).toEqual({ alpha: '迁移中 → GpuRig', beta: '已迁到 GpuRig' });
    // Session recency determines row order; inspect alpha's badge, not the first row.
    const copyingBadge = [...host.querySelectorAll('.sess-migration-badge')].find(b => b.textContent === '迁移中 → GpuRig');
    expect(copyingBadge.title).toBe('迁移到 GpuRig：传输 50%');

    await emit({ type: 'migration', migration: migration({ state: 'rolled_back', error: { step: 'copying', message: '断线' }, rollback: { sourceRelaunched: true, targetCleaned: true }, updatedAt: NOW - 1000 }) });
    expect(badges()).toEqual({ beta: '已迁到 GpuRig' });
  });

  test('只读：会话 ⋯ 面板里没有迁移入口，标记点了不打开任何东西', async () => {
    await boot();
    const row = host.querySelector('.sess-migration-badge').closest('.mobile-session-row');
    await click(row.querySelector('button[aria-label="会话操作"]'));
    const sheetText = document.body.textContent;
    expect(sheetText).toContain('重命名');
    expect(sheetText).not.toContain('迁移到');
    expect(host.querySelector('.sess-migration-badge').getAttribute('role')).toBeNull();
    expect(sent('migrate_candidates')).toHaveLength(0);
  });

  test('重连后补拉 list_migrations', async () => {
    await boot();
    expect(sent('list_migrations')).toHaveLength(0);   // 首次连上靠 relay 主动推
    const first = ws();
    await act(async () => { first.close(); });
    await act(async () => { window.dispatchEvent(new window.Event('online')); });   // 网络恢复：立刻重连，不等退避
    expect(ws()).not.toBe(first);
    await act(async () => { ws().open(); });
    expect(sent('list_migrations')).toEqual([{ type: 'list_migrations', requestId: expect.any(String) }]);
  });
});
