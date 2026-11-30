// agent 跨机迁移纯逻辑（src/migrations.js）的单测。迁移对象照 relay 契约的 wire 形状写全字段。

import { describe, test, expect } from 'vitest';
import {
  EMPTY_MIGRATION_STATE, applyMigrationMessage, mergeMigration, sortMigrations, migrationForSession,
  sessionMigrationBadges, RECENT_DONE_MS, stepLabel, stepStatus, progressPercent, formatBytes, canMigrate,
  canConfirmMigration, canCancelMigration, retryAction, isOpenMigration, isRunningMigration, isTerminalMigration,
  errorStepLabel, gitModeText, migrationRefLabel, migrationErrorText, recommendedCandidate, orderMigrationCandidates,
  MIGRATION_REQUEST_TYPES, MIGRATION_STATE_LABEL,
} from '../src/migrations.js';

const T0 = 1_764_000_000_000;
const CONV = '3f9a1c2e-5b7d-4e21-9c0a-6d1f2b3c4d5e';

/** relay 契约的 migration 对象，全字段。 */
function migration(over = {}) {
  return {
    id: 'mg-3f9a1c2e', owner: 'alice', conversationId: CONV, agent: 'claude',
    source: { machineId: 'workbox', sessionId: 'rover' }, target: { machineId: 'GpuRig', sessionId: null },
    state: 'planning', plan: null, progress: null, error: null, rollback: null, finishPending: [],
    createdAt: T0, updatedAt: T0,
    events: [{ at: T0, kind: 'created', text: '发起迁移到 GpuRig' }],
    ...over,
  };
}
function plan(over = {}) {
  return {
    sourceCwd: '/Users/alice/rover', targetCwd: '/home/sam/data/rover.hare-3f9a1c2e', totalBytes: 3_670_016,
    files: [
      { kind: 'conversation', path: '/Users/alice/.claude/projects/-Users-alice-rover/3f9a1c2e.jsonl', size: 2_097_152 },
      { kind: 'bundle', path: 'unpushed.bundle', size: 1_048_576 },
      { kind: 'patch', path: 'worktree.patch', size: 4096 },
      { kind: 'untracked', path: 'untracked.tar', size: 520_192 },
    ],
    git: {
      mode: 'worktree', repoRoot: '/Users/alice/rover', targetRepo: '/home/sam/data/rover', branch: 'hare/migrate/3f9a1c2e',
      unpushed: 2, dirty: 3, untracked: 4, skipped: [{ path: '.env.local', reason: '疑似凭据' }],
    },
    resumeCommand: 'claude --resume 3f9a1c2e-5b7d-4e21-9c0a-6d1f2b3c4d5e',
    warnings: ['目标机 claude 大版本不同（2.1 → 2.2）'], blockers: [],
    ...over,
  };
}

describe('归并 relay 消息', () => {
  test('migrations 全量：loaded 变真、按 id 建表；没收到全量之前单条 migration 不算可用', () => {
    let s = applyMigrationMessage(EMPTY_MIGRATION_STATE, { type: 'migration', migration: migration() });
    expect(s.loaded).toBe(false);
    s = applyMigrationMessage(s, { type: 'migrations', migrations: [migration(), migration({ id: 'mg-2' })] });
    expect(s.loaded).toBe(true);
    expect(Object.keys(s.byId).sort()).toEqual(['mg-2', 'mg-3f9a1c2e']);
  });

  test('全量是替换：不在新列表里的摘掉', () => {
    let s = applyMigrationMessage(EMPTY_MIGRATION_STATE, { type: 'migrations', migrations: [migration(), migration({ id: 'mg-2' })] });
    s = applyMigrationMessage(s, { type: 'migrations', migrations: [migration({ id: 'mg-2' })] });
    expect(Object.keys(s.byId)).toEqual(['mg-2']);
  });

  test('单条按 id 覆盖；带 requestId 的回执记下 requestId → 迁移 id', () => {
    let s = applyMigrationMessage(EMPTY_MIGRATION_STATE, { type: 'migrations', migrations: [] });
    s = applyMigrationMessage(s, { type: 'migration', requestId: 'r1', migration: migration() });
    expect(s.byRequest).toEqual({ r1: 'mg-3f9a1c2e' });
    s = applyMigrationMessage(s, { type: 'migration', migration: migration({ state: 'planned', plan: plan(), updatedAt: T0 + 5 }) });
    expect(s.byId['mg-3f9a1c2e'].state).toBe('planned');
  });

  test('迟到的旧版本不覆盖新的（migrate_plan 的回执晚于状态推送）', () => {
    const newer = migration({ state: 'planned', plan: plan(), updatedAt: T0 + 10 });
    expect(mergeMigration(newer, migration({ updatedAt: T0 }))).toBe(newer);
    let s = applyMigrationMessage(EMPTY_MIGRATION_STATE, { type: 'migrations', migrations: [newer] });
    const before = s;
    s = applyMigrationMessage(s, { type: 'migration', migration: migration({ updatedAt: T0 }) });
    expect(s).toBe(before);   // 什么都没变就是同一个对象
    // 迟到的旧回执仍然记下 requestId（对话框要靠它认出自己的那条）
    s = applyMigrationMessage(s, { type: 'migration', requestId: 'r9', migration: migration({ updatedAt: T0 }) });
    expect(s.byId['mg-3f9a1c2e'].state).toBe('planned');
    expect(s.byRequest.r9).toBe('mg-3f9a1c2e');
  });

  test('不认识的消息、没有 id 的迁移原样返回', () => {
    const s = applyMigrationMessage(EMPTY_MIGRATION_STATE, { type: 'migrations', migrations: [] });
    expect(applyMigrationMessage(s, { type: 'tasks', tasks: [] })).toBe(s);
    expect(applyMigrationMessage(s, { type: 'migration', migration: { state: 'planning' } })).toBe(s);
  });
});

describe('状态与步骤', () => {
  test('每个状态都有中文名；传输带百分比', () => {
    expect(Object.keys(MIGRATION_STATE_LABEL).sort()).toEqual([
      'blocked', 'canceled', 'copying', 'done', 'failed', 'finishing', 'freezing', 'planned', 'planning',
      'rolled_back', 'rolling_back', 'starting', 'verifying',
    ]);
    expect(stepLabel(migration({ state: 'planning' }))).toBe('规划中');
    expect(stepLabel(migration({ state: 'planned' }))).toBe('待确认');
    expect(stepLabel(migration({ state: 'blocked' }))).toBe('无法迁移');
    expect(stepLabel(migration({ state: 'copying', progress: { bytes: 1_548_000, totalBytes: 3_670_016 } }))).toBe('传输 42%');
    expect(stepLabel(migration({ state: 'copying' }))).toBe('传输');
    expect(stepLabel(migration({ state: 'rolling_back' }))).toBe('回滚中');
    expect(stepLabel(migration({ state: 'rolled_back' }))).toBe('已回滚');
    expect(stepLabel(migration({ state: 'done' }))).toBe('已完成');
  });

  test('进度百分比：向下取整、夹在 0–100；总量为 0 或没有进度为 null', () => {
    expect(progressPercent(migration({ progress: { bytes: 999, totalBytes: 1000 } }))).toBe(99);
    expect(progressPercent(migration({ progress: { bytes: 2000, totalBytes: 1000 } }))).toBe(100);
    expect(progressPercent(migration({ progress: { bytes: 0, totalBytes: 0 } }))).toBeNull();
    expect(progressPercent(migration())).toBeNull();
  });

  test('每一步的状态：进行中按当前位置；失败按 error.step；完成全部 done', () => {
    const verifying = migration({ state: 'verifying' });
    expect(['freezing', 'copying', 'starting', 'verifying', 'finishing'].map(s => stepStatus(verifying, s)))
      .toEqual(['done', 'done', 'done', 'current', 'pending']);
    const rolled = migration({ state: 'rolled_back', error: { step: 'copying', message: 'sha256 不一致' } });
    expect(['freezing', 'copying', 'starting'].map(s => stepStatus(rolled, s))).toEqual(['done', 'failed', 'pending']);
    expect(stepStatus(migration({ state: 'done' }), 'finishing')).toBe('done');
    expect(stepStatus(migration({ state: 'planned' }), 'freezing')).toBe('pending');
  });

  test('终态 / 没结束 / 已动手', () => {
    for (const st of ['done', 'canceled', 'rolled_back', 'failed', 'blocked']) {
      expect(isTerminalMigration(migration({ state: st }))).toBe(true);
      expect(isOpenMigration(migration({ state: st }))).toBe(false);
    }
    for (const st of ['planning', 'planned']) {
      expect(isOpenMigration(migration({ state: st }))).toBe(true);
      expect(isRunningMigration(migration({ state: st }))).toBe(false);
    }
    for (const st of ['freezing', 'copying', 'starting', 'verifying', 'finishing', 'rolling_back']) {
      expect(isRunningMigration(migration({ state: st }))).toBe(true);
    }
  });

  test('确认只在 planned 且没有 blocker；取消在规划中 / 待确认 / 被挡住；重试分回滚与收尾', () => {
    expect(canConfirmMigration(migration({ state: 'planned', plan: plan() }))).toBe(true);
    expect(canConfirmMigration(migration({ state: 'planned', plan: plan({ blockers: ['目标机没登录 claude'] }) }))).toBe(false);
    expect(canConfirmMigration(migration({ state: 'blocked', plan: plan({ blockers: ['x'] }) }))).toBe(false);
    expect(['planning', 'planned', 'blocked', 'freezing', 'done'].map(st => canCancelMigration(migration({ state: st }))))
      .toEqual([true, true, true, false, false]);
    expect(retryAction(migration({ state: 'failed' }))).toBe('重试回滚');
    expect(retryAction(migration({ state: 'done', finishPending: ['源对话文件归档'] }))).toBe('重试收尾');
    expect(retryAction(migration({ state: 'done' }))).toBeNull();
    expect(retryAction(migration({ state: 'rolled_back' }))).toBeNull();
  });

  test('出错步骤：状态名翻译，daemon 的细分步骤原样', () => {
    expect(errorStepLabel('copying')).toBe('传输');
    expect(errorStepLabel('git_worktree_add')).toBe('git_worktree_add');
    expect(errorStepLabel(undefined)).toBe('');
  });
});

describe('会话', () => {
  const sess = (over = {}) => ({ machineId: 'workbox', sessionId: 'rover', agent: 'claude', conversationId: CONV, phase: 'idle', ...over });

  test('canMigrate：三家 agent + 有对话 ID + 自己的', () => {
    expect(canMigrate(sess())).toBe(true);
    expect(canMigrate(sess({ agent: 'codex' }))).toBe(true);
    expect(canMigrate(sess({ agent: 'opencode', conversationId: 'ses_3f2a9c0d1e7bXYZabc' }))).toBe(true);
    expect(canMigrate(sess({ agent: 'shell' }))).toBe(false);
    expect(canMigrate(sess({ agent: 'unknown' }))).toBe(false);
    expect(canMigrate(sess({ conversationId: undefined }))).toBe(false);
    expect(canMigrate(sess({ sharedBy: 'bob' }))).toBe(false);
    expect(canMigrate(null)).toBe(false);
  });

  test('按会话找：没结束的优先，其次最近的；新的在前', () => {
    const old = migration({ id: 'mg-old', state: 'rolled_back', updatedAt: T0 + 100 });
    const open = migration({ id: 'mg-open', state: 'copying', updatedAt: T0 + 50 });
    const other = migration({ id: 'mg-x', source: { machineId: 'workbox', sessionId: 'api' }, updatedAt: T0 + 200 });
    expect(sortMigrations([open, old, other]).map(m => m.id)).toEqual(['mg-x', 'mg-old', 'mg-open']);
    expect(migrationForSession([old, open, other], 'workbox', 'rover').id).toBe('mg-open');
    expect(migrationForSession([old, other], 'workbox', 'rover').id).toBe('mg-old');
    expect(migrationForSession([other], 'GpuRig', 'rover')).toBeNull();
  });

  test('会话行标记：待迁移 / 迁移中 / 迁入中 / 失败 / 刚完成 / 收尾未完', () => {
    const now = T0 + 1000;
    const planned = migration({ id: 'mg-a', state: 'planned', plan: plan(), source: { machineId: 'workbox', sessionId: 'a' }, updatedAt: T0 });
    const copying = migration({
      id: 'mg-b', state: 'starting', source: { machineId: 'workbox', sessionId: 'b' }, target: { machineId: 'GpuRig.tail.ts.net', sessionId: 'b' }, updatedAt: T0,
    });
    const failed = migration({ id: 'mg-c', state: 'failed', source: { machineId: 'workbox', sessionId: 'c' }, error: { step: 'starting', message: '源机离线' }, updatedAt: T0 });
    const done = migration({ id: 'mg-d', state: 'done', source: { machineId: 'workbox', sessionId: 'd' }, target: { machineId: 'GpuRig', sessionId: 'd-m' }, finishPending: ['关掉源 tmux 会话'], updatedAt: T0 });
    const badges = sessionMigrationBadges([planned, copying, failed, done], now);
    expect(badges.get('workbox::a')).toMatchObject({ migrationId: 'mg-a', tone: 'muted', text: '待迁移 → GpuRig' });
    expect(badges.get('workbox::b')).toMatchObject({ tone: 'accent', text: '迁移中 → GpuRig' });
    expect(badges.get('GpuRig.tail.ts.net::b')).toMatchObject({ tone: 'accent', text: '迁入中 ← workbox' });
    expect(badges.get('workbox::c')).toMatchObject({ tone: 'danger', text: '迁移失败' });
    expect(badges.get('workbox::d')).toMatchObject({ tone: 'muted', text: '已迁到 GpuRig' });
    expect(badges.get('GpuRig::d-m')).toMatchObject({ tone: 'warning', text: '收尾未完' });   // 收尾未完比「迁自」更要紧

    // 过了 10 分钟：「已迁到」消失，「收尾未完」还在；回滚完了的不标
    const later = sessionMigrationBadges([done, migration({ id: 'mg-e', state: 'rolled_back', updatedAt: T0 })], T0 + RECENT_DONE_MS + 1);
    expect(later.has('workbox::d')).toBe(false);
    expect(later.get('GpuRig::d-m').text).toBe('收尾未完');
    expect(later.has('workbox::rover')).toBe(false);
  });

  test('同一会话几条迁移：新的优先', () => {
    const a = migration({ id: 'mg-1', state: 'failed', updatedAt: T0 });
    const b = migration({ id: 'mg-2', state: 'copying', updatedAt: T0 + 1 });
    expect(sessionMigrationBadges([a, b], T0).get('workbox::rover').migrationId).toBe('mg-2');
  });
});

describe('显示', () => {
  test('字节格式化', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(1023)).toBe('1023 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(3_670_016)).toBe('3.5 MB');
    expect(formatBytes(150 * 1024 * 1024)).toBe('150 MB');
    expect(formatBytes(5 * 1024 ** 3)).toBe('5 GB');
    expect(formatBytes(undefined)).toBe('—');
  });

  test('代码同步方式', () => {
    expect(gitModeText(plan().git)).toBe('目标仓库里开新 worktree（分支 hare/migrate/3f9a1c2e）');
    expect(gitModeText({ ...plan().git, mode: 'reuse', branch: 'main' })).toContain('直接用目标机上的仓库');
    expect(gitModeText({ ...plan().git, mode: 'clone' })).toContain('clone');
    expect(gitModeText(null)).toBe('不同步代码');
  });

  test('位置、错误、候选', () => {
    expect(migrationRefLabel({ machineId: 'GpuRig.tail.ts.net', sessionId: 'rover-m' })).toBe('GpuRig/rover-m');
    expect(migrationRefLabel({ machineId: 'GpuRig', sessionId: null })).toBe('GpuRig');
    expect(migrationErrorText({ code: 'busy', message: '会话在跑（running）' })).toBe('会话正忙（只有空闲的会话能迁移）（会话在跑（running））');
    expect(migrationErrorText({ code: 'weird', message: '目标机磁盘满' })).toBe('目标机磁盘满');
    expect(migrationErrorText(null)).toBe('未知错误');
    const cands = [
      { machineId: 'edgebox', score: 90, reasons: [], blockers: ['没登录 claude'] },
      { machineId: 'GpuRig', score: 80, reasons: ['同一 origin 的仓库已在'], blockers: [] },
      { machineId: 'node01', score: 60, reasons: [], blockers: [] },
    ];
    expect(recommendedCandidate(cands).machineId).toBe('GpuRig');
    expect(orderMigrationCandidates(cands).map(c => c.machineId)).toEqual(['GpuRig', 'node01', 'edgebox']);
    expect(recommendedCandidate([cands[0]])).toBeNull();
  });

  test('迁移请求类型都登记了（pty_error 的防误关 tab 靠它）', () => {
    expect([...MIGRATION_REQUEST_TYPES].sort()).toEqual([
      'list_migrations', 'migrate_cancel', 'migrate_candidates', 'migrate_confirm', 'migrate_plan', 'migrate_retry',
    ]);
  });
});
