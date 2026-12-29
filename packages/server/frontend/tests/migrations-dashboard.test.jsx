// 桌面版 agent 跨机迁移（docs/machine-load-and-migration.md 5 / 6.1）的端到端接线：relay 推来的 migrations / migration /
// migration_candidates / migration_error → 会话右键「迁移到… / 迁移中…」、懒加载的迁移对话框（候选 → 计划 → 确认 →
// 逐步进度 → 结果）、会话行上的迁移标记、重连后补拉 list_migrations、旧 relay 不出任何入口。
// App → Dashboard → SessionTabs / MigrateDialog 全是真组件，事件真派发；替身只有宿主 API（tests/support/dashboard-harness.js）。
// 迁移对象照 relay 契约的 wire 形状写全字段。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const NOW = Date.now();
const CONV = '3f9a1c2e-5b7d-4e21-9c0a-6d1f2b3c4d5e';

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
const dialog = () => host.querySelector('[role="dialog"][aria-label="迁移会话"]');
const openTerminals = () => JSON.parse(localStorage.getItem('openTerminals') || '[]');

const fire = async (el, type) => {
  await act(async () => {
    el.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
  });
};
const click = (el) => fire(el, 'click');
const contextMenu = (el) => fire(el, 'contextmenu');
const closeMenu = () => fire(document.body, 'mousedown');
const emit = async (...msgs) => { await act(async () => { for (const m of msgs) ws().emit(m); }); };

async function waitFor(pred, what) {
  for (let i = 0; i < 100 && !pred(); i++) await act(async () => { await sleep(10); });
  if (!pred()) throw new Error(`等不到：${what}`);
}

// ── 契约形状的数据 ──
const sessionsA = () => [
  { sessionId: 'rover', cwd: '/Users/alice/rover', tool: 'claude', isRunning: false, phase: 'idle', agent: 'claude', conversationId: CONV },
  { sessionId: 'oc', cwd: '/Users/alice/web', tool: 'opencode', isRunning: false, phase: 'idle', agent: 'opencode', conversationId: 'ses_3f2a9c0d1e7bXYZabc' },
  { sessionId: 'fresh', cwd: '/Users/alice/new', tool: 'claude', isRunning: false, phase: 'idle', agent: 'claude' },   // 还没绑定对话
  { sessionId: 'sh', cwd: '/Users/alice', tool: 'bash', isRunning: false, phase: 'unknown', agent: 'shell' },
];
const sessionsB = () => [
  { sessionId: 'mig-3f9a', cwd: '/home/sam/data/repo.hare-3f9a1c2e', tool: 'claude', isRunning: true, phase: 'running', agent: 'claude', conversationId: CONV },
];

function plan(over = {}) {
  return {
    sourceCwd: '/Users/alice/rover', targetCwd: '/home/sam/data/rover.hare-3f9a1c2e', totalBytes: 3_670_016,
    files: [
      { kind: 'conversation', path: '/Users/alice/.claude/projects/-Users-alice-rover/3f9a1c2e-5b7d-4e21-9c0a-6d1f2b3c4d5e.jsonl', size: 2_097_152 },
      { kind: 'bundle', path: 'unpushed.bundle', size: 1_048_576 },
      { kind: 'patch', path: 'worktree.patch', size: 4096 },
      { kind: 'untracked', path: 'untracked.tar', size: 520_192 },
    ],
    git: {
      mode: 'worktree', repoRoot: '/Users/alice/rover', targetRepo: '/home/sam/data/rover', branch: 'hare/migrate/3f9a1c2e',
      unpushed: 2, dirty: 3, untracked: 4, skipped: [{ path: '.env.local', reason: '疑似凭据' }],
    },
    resumeCommand: `claude --resume ${CONV}`,
    warnings: ['目标机 claude 大版本不同（2.1 → 2.2）'], blockers: [],
    ...over,
  };
}
function migration(over = {}) {
  return {
    id: 'mg-3f9a1c2e', owner: 'alice', conversationId: CONV, agent: 'claude',
    source: { machineId: 'workbox', sessionId: 'rover' }, target: { machineId: 'GpuRig', sessionId: null },
    state: 'planning', plan: null, progress: null, error: null, rollback: null, finishPending: [],
    createdAt: NOW - 60_000, updatedAt: NOW - 60_000,
    events: [{ at: NOW - 60_000, kind: 'created', text: '发起迁移到 GpuRig' }],
    ...over,
  };
}
let tick = 0;
const step = (over) => migration({ updatedAt: NOW - 50_000 + (++tick) * 100, ...over });

async function boot({ withMigrations = true, migrations = [] } = {}) {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await emit(
    { type: 'whoami', role: 'user', username: 'alice' },
    { type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/Users/alice' }, { machineId: 'GpuRig', defaultWorkDir: '/home/sam' }] },
    { type: 'active_sessions', machineId: 'workbox', sessions: sessionsA() },
  );
  if (withMigrations) await emit({ type: 'migrations', migrations });
}

/** 右键 rover →「迁移到…」→ 对话框出来、候选已请求。 */
async function openDialogFor(name = 'rover') {
  await contextMenu(item(name));
  await click(menuItem('迁移到…'));
  await waitFor(() => dialog(), '迁移对话框');
}
const candidates = (req) => ({
  type: 'migration_candidates', requestId: req.requestId, machineId: 'workbox', sessionId: 'rover', agent: 'claude', conversationId: CONV,
  machines: [
    { machineId: 'GpuRig', score: 82, reasons: ['同一 origin 的仓库已在', 'GPU 空闲'], blockers: [] },
    { machineId: 'node01', score: 60, reasons: ['磁盘充足'], blockers: [] },
    { machineId: 'edgebox', score: 90, reasons: [], blockers: ['目标机没登录 claude'] },
  ],
});

describe('旧 relay（不推 migrations）', () => {
  test('右键没有迁移项、会话行没有迁移标记；万一回了迁移请求的 pty_error 也不关终端标签', async () => {
    await boot({ withMigrations: false });
    await contextMenu(item('rover'));
    expect(menuItem('置顶')).toBeTruthy();
    expect(menuItem('迁移到…')).toBeUndefined();
    await closeMenu();
    expect(host.querySelector('.sess-migration-badge')).toBeNull();
    expect(sent('list_migrations')).toHaveLength(0);

    await click(item('rover'));
    expect(openTerminals()).toHaveLength(1);
    await emit({ type: 'pty_error', action: 'migrate_candidates', machineId: 'workbox', sessionId: 'rover', error: '无权访问该会话' });
    expect(openTerminals()).toHaveLength(1);
  });
});

describe('迁移入口', () => {
  test('只有三家 agent、绑定了对话的会话才有「迁移到…」', async () => {
    await boot();
    for (const [name, has] of [['rover', true], ['oc', true], ['fresh', false], ['sh', false]]) {
      await contextMenu(item(name));
      expect(!!menuItem('迁移到…')).toBe(has);
      await closeMenu();
    }
  });

  test('收到 migrations 之后才出现入口', async () => {
    await boot({ withMigrations: false });
    await contextMenu(item('rover'));
    expect(menuItem('迁移到…')).toBeUndefined();
    await closeMenu();
    await emit({ type: 'migrations', migrations: [] });
    await contextMenu(item('rover'));
    expect(menuItem('迁移到…')).toBeTruthy();
  });
});

describe('迁移对话框：候选 → 计划 → 确认 → 进度 → 完成', () => {
  test('整条主线', async () => {
    await boot();
    await openDialogFor('rover');
    // 外壳固定定位，懒加载的对话框只填满它（「加载中…」不进终端那一行 flex）
    expect(dialog().closest('.migrate-overlay').style.position).toBe('fixed');
    const [creq] = sent('migrate_candidates');
    expect(creq).toEqual({ type: 'migrate_candidates', requestId: expect.any(String), machineId: 'workbox', sessionId: 'rover' });
    expect(dialog().textContent).toContain('正在比较各台开发机…');
    expect(dialog().textContent).toContain('claude · 3f9a1c2e');

    // 候选：没 blocker 的在前，第一项是推荐；blocker 灰显不可点、写明原因
    await emit(candidates(creq));
    const rows = Array.from(dialog().querySelectorAll('.migrate-candidate'));
    expect(rows.map(r => r.dataset.machine)).toEqual(['GpuRig', 'node01', 'edgebox']);
    expect(rows[0].querySelector('.migrate-recommended').textContent).toBe('推荐');
    expect(rows[0].querySelector('.migrate-recommended [data-icon="star"]')).toBeTruthy();
    expect(rows[1].querySelector('.migrate-recommended')).toBeNull();
    expect(rows[0].querySelector('.migrate-candidate-reasons').textContent).toBe('同一 origin 的仓库已在 · GPU 空闲');
    expect(rows[2].disabled).toBe(true);
    expect(rows[2].querySelector('.migrate-candidate-blockers').textContent).toBe('目标机没登录 claude');
    await click(rows[2]);
    expect(sent('migrate_plan')).toHaveLength(0);

    // 选 GpuRig → migrate_plan；回执带 requestId，之后的推送不带
    await click(rows[0]);
    const [preq] = sent('migrate_plan');
    expect(preq).toEqual({ type: 'migrate_plan', requestId: expect.any(String), machineId: 'workbox', sessionId: 'rover', to: 'GpuRig' });
    expect(dialog().textContent).toContain('正在发起规划…');
    await emit({ type: 'migration', requestId: preq.requestId, migration: step({ state: 'planning' }) });
    expect(dialog().querySelector('.migrate-state').textContent).toBe('规划中');
    expect(byText('取消迁移', dialog())).toBeTruthy();

    // 计划：文件与大小、总大小、代码同步方式、未推送 / 未提交 / 未跟踪、跳过的凭据、目标目录、warnings
    await emit({ type: 'migration', migration: step({ state: 'planned', plan: plan() }) });
    const p = dialog().querySelector('.migrate-plan');
    expect(p.textContent).toContain('要搬的文件（4 个，共 3.5 MB）');
    expect(Array.from(p.querySelectorAll('.migrate-file')).map(f => f.textContent)).toEqual([
      '对话记录/Users/alice/.claude/projects/-Users-alice-rover/3f9a1c2e-5b7d-4e21-9c0a-6d1f2b3c4d5e.jsonl2.0 MB',
      '未推送的提交（bundle）unpushed.bundle1.0 MB',
      '未提交的改动（补丁）worktree.patch4.0 KB',
      '未跟踪文件untracked.tar508 KB',
    ]);
    expect(p.textContent).toContain('目标仓库里开新 worktree（分支 hare/migrate/3f9a1c2e）');
    expect(p.querySelector('.migrate-git-state').textContent).toBe('未推送提交 2 个 · 未提交改动 3 处 · 未跟踪文件 4 个');
    expect(p.querySelector('.migrate-skipped').textContent).toBe('.env.local（疑似凭据）');
    expect(p.querySelector('.migrate-target-cwd').textContent).toBe('GpuRig:/home/sam/data/rover.hare-3f9a1c2e');
    expect(p.querySelector('.migrate-warnings').textContent).toBe('目标机 claude 大版本不同（2.1 → 2.2）');
    expect(p.querySelector('.migrate-blockers')).toBeNull();
    const confirmBtn = byText('确认迁移', dialog());
    expect(confirmBtn.disabled).toBe(false);
    await click(confirmBtn);
    expect(sent('migrate_confirm')).toEqual([{ type: 'migrate_confirm', requestId: expect.any(String), migrationId: 'mg-3f9a1c2e' }]);

    // 逐步进度
    await emit({ type: 'migration', migration: step({ state: 'freezing', plan: plan() }) });
    const statuses = () => Object.fromEntries(Array.from(dialog().querySelectorAll('.migrate-steps li')).map(li => [li.dataset.step, li.dataset.status]));
    expect(statuses()).toEqual({ freezing: 'current', copying: 'pending', starting: 'pending', verifying: 'pending', finishing: 'pending' });
    expect(byText('取消迁移', dialog())).toBeUndefined();   // 动手之后不能取消
    await emit({ type: 'migration', migration: step({ state: 'copying', plan: plan(), progress: { bytes: 1_548_000, totalBytes: 3_670_016 } }) });
    expect(dialog().querySelector('[data-step="copying"] .migrate-step-label').textContent).toBe('传输 42%');
    expect(dialog().querySelector('[role="progressbar"]').getAttribute('aria-valuenow')).toBe('42');
    expect(statuses().freezing).toBe('done');

    // 会话行上的标记；关掉对话框迁移不停，右键变「迁移中…」，点开看同一条（不再请求候选）
    expect(item('rover').querySelector('.sess-migration-badge').textContent).toBe('迁移中 → GpuRig');
    await click(dialog().querySelector('[aria-label="关闭迁移对话框"]'));
    expect(dialog()).toBeNull();
    await contextMenu(item('rover'));
    expect(menuItem('迁移到…')).toBeUndefined();
    await click(menuItem('迁移中…'));
    await waitFor(() => dialog(), '迁移对话框（再开）');
    expect(sent('migrate_candidates')).toHaveLength(1);
    expect(dialog().querySelector('.migrate-state').textContent).toBe('传输 42%');

    // 目标机的新会话出现 → 完成，收尾没做完
    await emit(
      { type: 'active_sessions', machineId: 'GpuRig', sessions: sessionsB() },
      { type: 'migration', migration: step({ state: 'verifying', plan: plan(), target: { machineId: 'GpuRig', sessionId: 'mig-3f9a' } }) },
    );
    expect(item('mig-3f9a').querySelector('.sess-migration-badge').textContent).toBe('迁入中 ← workbox');
    await emit({
      type: 'migration', migration: step({
        state: 'done', plan: plan(), target: { machineId: 'GpuRig', sessionId: 'mig-3f9a' }, finishPending: ['源机对话文件归档'],
        events: [{ at: NOW - 60_000, kind: 'created', text: '发起迁移到 GpuRig' }, { at: NOW - 1000, kind: 'verified', text: '新会话已回复「已就绪」' }],
      }),
    });
    expect(dialog().querySelector('.migrate-new-location').textContent).toBe('GpuRig/mig-3f9a');
    expect(dialog().querySelector('.migrate-finish-pending').textContent).toBe('源机对话文件归档');
    expect(item('mig-3f9a').querySelector('.sess-migration-badge').textContent).toBe('收尾未完');
    expect(item('rover').querySelector('.sess-migration-badge').textContent).toBe('已迁到 GpuRig');
    await click(byText('重试收尾', dialog()));
    expect(sent('migrate_retry')).toEqual([{ type: 'migrate_retry', requestId: expect.any(String), migrationId: 'mg-3f9a1c2e' }]);
    await click(byText('过程记录（2）', dialog()));
    expect(dialog().querySelector('.migrate-events').textContent).toContain('新会话已回复「已就绪」');

    // 打开新会话
    await click(byText('打开新会话', dialog()));
    expect(dialog()).toBeNull();
    expect(openTerminals()).toEqual([expect.objectContaining({ machineId: 'GpuRig', sessionId: 'mig-3f9a' })]);
  });

  test('有 blocker：列出原因，确认不可用；支持关闭或重新选择目标机', async () => {
    await boot();
    await openDialogFor('rover');
    await emit(candidates(sent('migrate_candidates')[0]));
    await click(dialog().querySelector('.migrate-candidate[data-machine="node01"]'));
    const preq = sent('migrate_plan')[0];
    await emit({
      type: 'migration', requestId: preq.requestId,
      migration: step({ state: 'blocked', target: { machineId: 'node01', sessionId: null }, plan: plan({ blockers: ['目标机 claude 版本低于源机（2.0 < 2.1）'] }) }),
    });
    expect(dialog().querySelector('.migrate-blockers').textContent).toBe('目标机 claude 版本低于源机（2.0 < 2.1）');
    expect(byText('确认迁移', dialog()).disabled).toBe(true);
    expect(byText('取消迁移', dialog())).toBeUndefined();
    await click(byText('关闭', dialog()));
    expect(dialog()).toBeNull();
    // 被挡住的不算进行中：右键还是「迁移到…」
    await contextMenu(item('rover'));
    expect(menuItem('迁移到…')).toBeTruthy();
    await click(menuItem('迁移到…'));
    await waitFor(() => dialog(), '再次打开规划');
    await emit(candidates(sent('migrate_candidates').at(-1)));
    await click(dialog().querySelector('.migrate-candidate[data-machine="node01"]'));
    await emit({
      type: 'migration', requestId: sent('migrate_plan').at(-1).requestId,
      migration: step({ state: 'blocked', plan: plan({ blockers: ['目标机离线'] }) }),
    });
    // 换一台：回到候选，重新请求
    await click(byText('重新选择目标机', dialog()));
    expect(sent('migrate_candidates')).toHaveLength(3);
    expect(dialog().textContent).toContain('正在比较各台开发机…');
  });

  test('回滚：写明失败在哪一步、源会话是否恢复、目标是否清理；回滚失败给手工步骤与「重试回滚」', async () => {
    const base = { plan: plan(), target: { machineId: 'GpuRig', sessionId: null } };
    await boot({ migrations: [step({ ...base, state: 'rolling_back', error: { step: 'copying', message: 'unpushed.bundle 的 sha256 不一致' } })] });
    expect(item('rover').querySelector('.sess-migration-badge').textContent).toBe('迁移中 → GpuRig');
    await contextMenu(item('rover'));
    await click(menuItem('迁移中…'));
    await waitFor(() => dialog(), '迁移对话框');
    expect(dialog().textContent).toContain('出错了，正在回滚…');

    await emit({
      type: 'migration', migration: step({
        ...base, state: 'rolled_back', error: { step: 'copying', message: 'unpushed.bundle 的 sha256 不一致' },
        rollback: { sourceRelaunched: true, targetCleaned: true },
      }),
    });
    const f = dialog().querySelector('.migrate-failure');
    expect(f.textContent).toContain('迁移失败，已回滚');
    expect(f.querySelector('.migrate-error').textContent).toBe('「传输」：unpushed.bundle 的 sha256 不一致');
    expect(f.textContent).toContain('已在原窗格恢复');
    expect(f.textContent).toContain('本次新建的东西已清理');
    expect(dialog().querySelector('[data-step="copying"]').dataset.status).toBe('failed');
    expect(byText('重试回滚', dialog())).toBeUndefined();
    expect(item('rover').querySelector('.sess-migration-badge')).toBeNull();   // 回滚完了，源会话照常用

    await emit({
      type: 'migration', migration: step({
        ...base, state: 'failed', error: { step: 'starting', message: '目标机启动超时，回滚时源机离线' },
        rollback: { sourceRelaunched: false, targetCleaned: false, manual: '在 workbox 上执行：claude --resume 3f9a1c2e…' },
      }),
    });
    expect(dialog().textContent).toContain('迁移失败，回滚也没有完成');
    expect(dialog().textContent).toContain('没有恢复');
    expect(dialog().textContent).toContain('没有清理');
    expect(dialog().querySelector('.migrate-manual').textContent).toBe('在 workbox 上执行：claude --resume 3f9a1c2e…');
    expect(item('rover').querySelector('.sess-migration-badge').textContent).toBe('迁移失败');
    await click(byText('重试回滚', dialog()));
    expect(sent('migrate_retry')).toEqual([{ type: 'migrate_retry', requestId: expect.any(String), migrationId: 'mg-3f9a1c2e' }]);
  });
});

describe('错误与重连', () => {
  test('migration_error 在对话框里行内显示，不关终端标签；可以换一台再试', async () => {
    await boot();
    await click(item('rover'));
    expect(openTerminals()).toHaveLength(1);
    await openDialogFor('rover');
    await emit(candidates(sent('migrate_candidates')[0]));
    await click(dialog().querySelector('.migrate-candidate[data-machine="GpuRig"]'));
    const preq = sent('migrate_plan')[0];
    await emit(
      { type: 'migration_error', requestId: preq.requestId, error: { code: 'busy', message: '会话在跑（running）' } },
      { type: 'pty_error', action: 'migrate_plan', machineId: 'workbox', sessionId: 'rover', error: '无权访问该会话' },
    );
    expect(dialog().querySelector('.migrate-inline-error').textContent).toBe('会话正忙（只有空闲的会话能迁移）（会话在跑（running））');
    expect(openTerminals()).toHaveLength(1);
    // 候选还在，换一台
    await click(dialog().querySelector('.migrate-candidate[data-machine="node01"]'));
    expect(sent('migrate_plan')[1]).toMatchObject({ to: 'node01' });
    expect(dialog().querySelector('.migrate-inline-error')).toBeNull();

    // 对某条迁移的操作被拒（只带 migrationId）
    await emit({ type: 'migration', requestId: sent('migrate_plan')[1].requestId, migration: step({ state: 'planned', plan: plan(), target: { machineId: 'node01', sessionId: null } }) });
    expect(byText('确认迁移', dialog()).style.minHeight).toBe('');   // 行内高度会压过触屏 44px 的公共规则（motion.css）
    await click(byText('确认迁移', dialog()));
    await emit({ type: 'migration_error', requestId: sent('migrate_confirm')[0].requestId, migrationId: 'mg-3f9a1c2e', error: { code: 'bad_state', message: '会话不再空闲' } });
    expect(dialog().querySelector('.migrate-inline-error').textContent).toBe('当前状态不能这样操作（会话不再空闲）');
  });

  test('重连后重新 list_migrations（首次连上靠 relay 主动推，不发）', async () => {
    await boot();
    expect(sent('list_migrations')).toHaveLength(0);
    const first = ws();
    await act(async () => { first.close(); });
    await act(async () => { await sleep(1100); });
    expect(ws()).not.toBe(first);
    await act(async () => { ws().open(); });
    expect(sent('list_migrations')).toEqual([{ type: 'list_migrations', requestId: expect.any(String) }]);
  });

  /** 断开，立刻换上一条还在握手的新连接。 */
  async function drop() {
    FakeWebSocket.startConnecting = true;
    const first = ws();
    await act(async () => { first.close(); });
    await act(async () => { window.dispatchEvent(new window.Event('online')); });
    expect(ws()).not.toBe(first);
  }
  const inlineError = () => dialog().querySelector('.migrate-inline-error')?.textContent;
  const machinesShown = () => [...dialog().querySelectorAll('.migrate-candidate')].map(el => el.dataset.machine);

  test('候选还没回来就断线：写明没等到，连上后自己再拉', async () => {
    await boot();
    await openDialogFor('rover');
    await drop();
    expect(inlineError()).toBe('连接断了，没等到结果');
    expect(sent('migrate_candidates')).toHaveLength(0);
    await act(async () => { ws().open(); });
    const [request] = sent('migrate_candidates');
    await emit(candidates(request));
    expect(inlineError()).toBeUndefined();
    expect(machinesShown()).toContain('GpuRig');
  });

  test('断线时打开：不弹没连上的提示，连上后拉候选', async () => {
    await boot();
    await drop();
    await openDialogFor('rover');
    expect(host.textContent).not.toContain('还没连上服务器');
    await act(async () => { ws().open(); });
    expect(sent('migrate_candidates')).toHaveLength(1);
  });

  test('点了目标机、计划没回来就断线：回到选目标机，列表不重新拉；再点一次照常', async () => {
    await boot();
    await openDialogFor('rover');
    await emit(candidates(sent('migrate_candidates')[0]));
    await click(dialog().querySelector('[data-machine="GpuRig"]'));
    expect(dialog().textContent).toContain('正在发起规划');
    await drop();
    expect(inlineError()).toBe('连接断了，没等到结果');
    await act(async () => { ws().open(); });
    expect(sent('migrate_candidates')).toHaveLength(0);
    expect(machinesShown()).toContain('GpuRig');
    await click(dialog().querySelector('[data-machine="GpuRig"]'));
    expect(sent('migrate_plan')).toEqual([{ type: 'migrate_plan', machineId: 'workbox', sessionId: 'rover', to: 'GpuRig', requestId: expect.any(String) }]);
    expect(inlineError()).toBeUndefined();
  });
});
