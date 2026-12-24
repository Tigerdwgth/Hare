// 任务看板与跨机迁移的英文界面（docs/i18n.md）：真渲染 TaskBoard / TaskDrawer / TaskCreateForm / MigrateDialog /
// MigrationBadge，数据走真的 useTasks / useMigrations（relay 消息经 handleMessage 进去，send 只记录发出的请求）。
// 断言英文文案、单复数、时长、错误码只显示英文说法；渲染结果里没有汉字（测试数据全用英文）；切换语言同一棵树立即变。
import { act, useEffect, useState } from 'react';
import type { ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { describe, beforeEach, afterEach, test, expect } from 'vitest';
import { chooseLocale } from '../src/i18n';
import useTasks from '../src/useTasks.js';
import useMigrations from '../src/useMigrations.js';
import TaskBoardJs from '../src/TaskBoard.jsx';
import MigrateDialogJs from '../src/MigrateDialog.jsx';
import MigrationBadge from '../src/MigrationBadge.jsx';
import { sessionKey } from '../src/session-key.js';
import { $, $$, must } from './support/dom';
import { requireServer } from './support/server-source.js';
import { ConfirmHost } from './support/confirm-host';
import { confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 这两个组件还是 JS：TS 从解构参数推断 props 时没写默认值的都算必填，这里放宽成宽松的 props。
type LooseProps = Record<string, unknown>;
const TaskBoard = TaskBoardJs as unknown as ComponentType<LooseProps>;
const MigrateDialog = MigrateDialogJs as unknown as ComponentType<LooseProps>;

const CJK = /[一-鿿]/;
const NOW = Date.now();

type Msg = Record<string, unknown>;
let host: HTMLDivElement;
let root: Root;
let sent: Msg[];
let notices: string[];
let feed: (msg: Msg) => void;

beforeEach(() => {
  chooseLocale('en');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  sent = [];
  notices = [];
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  chooseLocale('zh-CN');
});

const send = (payload: object) => { sent.push({ ...payload }); return true; };
const click = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); });
const button = (text: string, scope: ParentNode = host) => must($$(scope, 'button').find(b => b.textContent?.trim() === text), `button ${text}`);
const deliver = (msg: Msg) => act(() => { feed(msg); });

// ── 任务看板 ──

const SESSIONS = [
  { machineId: 'gpubox1', sessionId: 'api', cwd: '/w/api', tool: 'claude', agent: 'claude', isRunning: true, phase: 'running' },
  { machineId: 'gpubox1', sessionId: 'train', cwd: '/w/train', tool: 'codex', agent: 'codex', isRunning: false, phase: 'idle' },
];
const ev = (kind: string, actor = 'alice', text?: string) => (text ? { at: NOW - 60_000, actor, kind, text } : { at: NOW - 60_000, actor, kind });
function task(over: Msg = {}): Msg {
  return {
    id: 'T-1', owner: 'alice', title: 'Fix the login page', body: 'Blank page on Safari', status: 'todo', priority: 'P2',
    createdBy: { user: 'alice' }, assignee: null, reviewer: 'human', requirements: {}, auto: false,
    dispatch: null, result: null, version: 1, createdAt: NOW - 3_600_000, updatedAt: NOW - 3_600_000,
    claimedAt: null, doneAt: null, statusSince: NOW - 3 * 3_600_000, lastEvent: ev('created'),
    ...over,
  };
}
const TASKS = [
  task({ id: 'T-1', title: 'Auto task', auto: true, priority: 'P1' }),
  task({
    id: 'T-2', title: 'Resume training', status: 'in_progress', version: 3,
    assignee: { machineId: 'gpubox1', sessionId: 'api', agent: 'claude', conversationId: 'conv-api' },
    requirements: { machine: 'gpubox1', agent: 'claude', gpu: { minFreeMB: 20480 } },
    statusSince: NOW - 12 * 60_000, lastEvent: ev('note', 'alice@gpubox1/api', 'fixing the dataloader'),
  }),
  task({ id: 'T-3', title: 'Dropped', status: 'canceled', statusSince: NOW - 50_000, lastEvent: ev('canceled') }),
];

function BoardHarness() {
  const tasks = useTasks(send, true, SESSIONS, { onNotice: (text: string) => notices.push(text) });
  const [openId, setOpenId] = useState<string | null>(null);
  useEffect(() => { feed = tasks.handleMessage; });
  return (
    <TaskBoard
      tasks={tasks} username="alice" activeSessions={SESSIONS} onOpenSession={() => {}}
      openTaskId={openId} onOpenTask={setOpenId} assignTarget={null} onAssignTargetDone={() => {}}
    />
  );
}

async function bootBoard() {
  act(() => root.render(<ConfirmHost><BoardHarness /></ConfirmHost>));
  deliver({ type: 'tasks', tasks: TASKS, workers: [] });
}

describe('task board in English', () => {
  test('board, cards, columns: English labels, durations and event summaries, no Chinese', async () => {
    await bootBoard();
    expect($(host, '[role="region"]').getAttribute('aria-label')).toBe('Task board');
    expect(button('New task')).toBeTruthy();
    const auto = $(host, '.task-card[data-task-id="T-1"]');
    expect(auto.querySelector('.task-waiting')?.textContent).toBe('Waiting for an idle worker');
    expect(auto.querySelector('.task-reviewer')?.textContent).toBe('Review: Me');
    expect(auto.querySelector('.task-since')?.textContent).toBe('3 hr');
    expect(auto.querySelector('.task-last-event')?.textContent).toBe('alice created');
    const working = $(host, '.task-card[data-task-id="T-2"]');
    expect(working.querySelector('.task-since')?.textContent).toBe('12 min');
    expect(working.querySelector('.task-last-event')?.textContent).toBe('gpubox1/api added a note: fixing the dataloader');
    expect($(host, '[data-column="done"]').textContent).toContain('Canceled 1');
    expect(host.querySelector('select[aria-label="Filter by dev machine"]')?.textContent).toContain('All dev machines');
    expect(host.querySelector('select[aria-label="Filter by agent"]')?.textContent).toContain('All agents');
    expect(host.textContent).not.toMatch(CJK);
  });

  test('drawer: meta rows, requirements, status actions; an error code shows only the English text', async () => {
    await bootBoard();
    await click($(host, '.task-card[data-task-id="T-2"]'));
    const drawer = $(host, '[role="dialog"][aria-label="Task T-2"]');
    expect(drawer.querySelector('.task-status')?.textContent).toBe('In progress');
    expect(drawer.textContent).toContain('Assignee');
    expect(drawer.textContent).toContain('ReviewerMe');
    expect(drawer.textContent).toContain('Requiresmachine gpubox1 · claude · GPU free ≥ 20 GB');
    expect(drawer.textContent).toContain('Timeline');
    expect(drawer.textContent).not.toMatch(CJK);

    await click(button('Hand over to…', drawer));
    expect($(drawer, '[role="listbox"]').getAttribute('aria-label')).toBe('Assign to');
    expect(button('Recommended', drawer)).toBeTruthy();

    await click(button('Cancel task', drawer));
    expect(must(confirmDialog(), 'confirmation').textContent).toContain('Cancel task T-2 "Resume training"?');
    await click(must(confirmDialogButton('confirm'), 'Cancel task'));
    const update = must(sent.find(m => m.type === 'update_task'), 'update_task');
    // relay 的说明是中文原文：英文界面只显示错误码对应的英文说法
    deliver({ type: 'task_error', requestId: update.requestId, error: { code: 'bad_transition', message: '当前状态不能取消' } });
    expect(notices.at(-1)).toBe('Could not cancel the task: The task cannot move to that state from here');
    // 不认识的码：照旧显示原文
    deliver({ type: 'task_error', error: { code: 'brand_new', message: 'quota exceeded' } });
    expect(notices.at(-1)).toBe('Task board action failed: quota exceeded');
  });

  test('new task form in English', async () => {
    await bootBoard();
    await click(button('New task'));
    const form = $(host, 'form[role="dialog"]');
    expect(form.getAttribute('aria-label')).toBe('New task');
    for (const text of ['Title', 'Priority', 'Needs my review', 'Assign to', 'Not yet', 'A session', 'Auto-assign', 'Working directory (optional)', 'Create']) {
      expect(form.textContent).toContain(text);
    }
    const auto = must($$(form, 'input[type="radio"]').find(r => (r as HTMLInputElement).value === 'auto'), 'auto radio');
    await click(auto);
    expect(form.textContent).toContain('Uses an idle worker');
    expect(form.textContent).toContain('start a session within your worker limit');
    expect(form.textContent).not.toMatch(CJK);
  });

  test('switching language re-renders the same board at once', async () => {
    chooseLocale('zh-CN');
    await bootBoard();
    expect($(host, '[role="region"]').getAttribute('aria-label')).toBe('任务看板');
    expect($(host, '.task-card[data-task-id="T-2"] .task-since').textContent).toBe('12 分钟');
    act(() => chooseLocale('en'));
    expect($(host, '[role="region"]').getAttribute('aria-label')).toBe('Task board');
    expect($(host, '.task-card[data-task-id="T-2"] .task-since').textContent).toBe('12 min');
    expect(host.textContent).not.toMatch(CJK);
  });
});

// ── 跨机迁移 ──

const SOURCE = { machineId: 'workbox', sessionId: 'rover', title: 'rover', agent: 'claude', conversationId: '3f9a1c2e-5b7d-4e21-9c0a-6d1f2b3c4d5e' };
function migration(over: Msg = {}): Msg {
  return {
    id: 'mg-1', owner: 'alice', conversationId: SOURCE.conversationId, agent: 'claude',
    source: { machineId: 'workbox', sessionId: 'rover' }, target: { machineId: 'gpubox1', sessionId: null },
    state: 'planning', plan: null, progress: null, error: null, rollback: null, finishPending: [],
    createdAt: NOW, updatedAt: NOW, events: [{ at: NOW, kind: 'created', text: 'alice started: workbox/rover → gpubox1' }],
    ...over,
  };
}
const PLAN = {
  sourceCwd: '/home/alice/rover', targetCwd: '/data/rover.hare-1', totalBytes: 3_670_016,
  files: [
    { kind: 'conversation', path: '/home/alice/.claude/projects/rover/3f9a1c2e.jsonl', size: 2_097_152 },
    { kind: 'bundle', path: 'unpushed.bundle', size: 1_048_576 },
    { kind: 'patch', path: 'worktree.patch', size: 4096 },
    { kind: 'untracked', path: 'untracked.tar', size: 520_192 },
  ],
  git: {
    mode: 'worktree', repoRoot: '/home/alice/rover', targetRepo: '/data/rover', branch: 'hare/migrate/1',
    unpushed: 2, dirty: 1, untracked: 4, skipped: [{ path: '.env.local', reason: 'looks like a secret' }],
  },
  resumeCommand: 'claude --resume 3f9a1c2e', warnings: ['claude major version differs (2.1 → 2.2)'], blockers: [],
};

function MigrationHarness({ migrationId }: { migrationId: string }) {
  const migrations = useMigrations(send, true, { onNotice: (text: string) => notices.push(text) });
  useEffect(() => { feed = migrations.handleMessage; });
  const badge = migrations.sessionBadges.get(sessionKey('workbox', 'rover'));
  return (
    <>
      <div className="badge-host"><MigrationBadge badge={badge} /></div>
      <MigrateDialog session={SOURCE} migrations={migrations} migrationId={migrationId} onOpenSession={() => {}} onClose={() => {}} />
    </>
  );
}

describe('migration in English', () => {
  test('plan view: plurals, file kinds, git mode, actions; no Chinese', () => {
    act(() => root.render(<MigrationHarness migrationId="mg-1" />));
    deliver({ type: 'migrations', migrations: [migration({ state: 'planned', plan: PLAN })] });
    const dialog = $(host, '[role="dialog"]');
    expect(dialog.getAttribute('aria-label')).toBe('Migrate session');
    expect($(dialog, '.migrate-state').textContent).toBe('Awaiting confirmation');
    expect($(dialog, '.migrate-git-state').textContent).toBe('2 unpushed commits · 1 uncommitted change · 4 untracked files');
    expect(dialog.textContent).toContain('Skipped 1 file that looks like a credential:');
    expect(dialog.textContent).toContain('Files to move (4 files, 3.5 MB total)');
    expect(dialog.textContent).toContain('New worktree in the target repository (branch hare/migrate/1)');
    expect(dialog.textContent).toContain('Uncommitted changes (patch)');
    expect(button('Migrate', dialog)).toBeTruthy();
    expect(button('Cancel migration', dialog)).toBeTruthy();
    expect($(host, '.sess-migration-badge').textContent).toBe('Pending → gpubox1');
    expect(host.textContent).not.toMatch(CJK);
  });

  // 候选直接用 relay 的打分模块算：理由和不能选的原因是中文句子加 code，英文界面只显示英文；旧 relay 没有 code，照旧显示原句。
  test('the reasons for each target machine are in English; an older relay without codes still shows its text', () => {
    const machine = { online: true, capabilities: ['migrate/2'], running: 2, mine: true, hasRepo: true };
    const stats = { cpu: { cores: 10, util: 0.2 }, mem: { totalMB: 1000, availMB: 600 }, agents: { claude: '2.1.0' }, gpus: [{ index: 3, name: 'L20', memTotalMB: 46080, memUsedMB: 1024 }] };
    const machines: Msg[] = requireServer('placement.js').rankMachines({
      purpose: 'migrate', requirements: { agent: 'claude' }, source: { agentVersion: '2.1.0' },
      machines: [{ ...machine, machineId: 'gpubox1', stats }, { ...machine, machineId: 'laptop-a', stats: { ...stats, agents: {} } }],
    });
    act(() => root.render(<MigrationHarness migrationId="" />));
    const reply = (list: Msg[]) => deliver({
      type: 'migration_candidates', requestId: must(sent.findLast(m => m.type === 'migrate_candidates'), 'request').requestId,
      machineId: 'workbox', sessionId: 'rover', agent: 'claude', conversationId: 'conv-1', machines: list,
    });
    reply(machines);
    const reasons = must($(host, '[data-machine="gpubox1"] .migrate-candidate-reasons').textContent, 'reasons');
    expect(reasons).toContain('CPU 80% free · Memory 60% free');
    expect(reasons).toContain('2 agent sessions running');
    expect($(host, '[data-machine="laptop-a"] .migrate-candidate-blockers').textContent).toBe('claude is not installed');
    expect($(host, '[data-machine="laptop-a"]').title).toContain('claude is not installed');
    expect(host.textContent).not.toMatch(CJK);

    reply(machines.map(c => ({ ...c, reasonCodes: undefined, blockerCodes: undefined })));
    expect($(host, '[data-machine="laptop-a"] .migrate-candidate-blockers').textContent).toBe('没装 claude');
  });

  test('a plan refused when it is confirmed says why in English', () => {
    act(() => root.render(<MigrationHarness migrationId="mg-1" />));
    deliver({ type: 'migrations', migrations: [migration({ state: 'blocked', plan: { ...PLAN,
      blockers: ['共用账号机器（上面有多个人的会话），不能当迁移目标', '会话不存在', 'disk check failed'],
      blockerCodes: [{ code: 'place_machine_shared' }, { code: 'not_found' }, {}] } })] });
    const items = $$(host, '.migrate-blockers li').map(li => li.textContent);
    expect(items[0]).toContain('Several people share one account');
    expect(items[1]).not.toMatch(CJK);
    expect(items[2]).toBe('disk check failed');
    expect(host.textContent).not.toMatch(CJK);
  });

  test('failure view: step names and rollback rows', () => {
    act(() => root.render(<MigrationHarness migrationId="mg-1" />));
    deliver({
      type: 'migrations', migrations: [migration({
        state: 'failed', plan: PLAN, error: { step: 'copying', message: 'disk full on target' },
        rollback: { sourceRelaunched: true, targetCleaned: false, manual: 'rm -rf /data/rover.hare-1' },
      })],
    });
    const dialog = $(host, '[role="dialog"]');
    expect(dialog.textContent).toContain('Migration failed, and the rollback did not finish either');
    expect($(dialog, '.migrate-error').textContent).toBe('"Transferring": disk full on target');
    expect(dialog.textContent).toContain('Restored in its original pane');
    expect(dialog.textContent).toContain('Not cleaned up');
    expect(button('Retry rollback', dialog)).toBeTruthy();
    expect($$(dialog, '.migrate-step-label').map(s => s.textContent)).toEqual(['Freezing', 'Transferring', 'Starting', 'Verifying', 'Wrapping up']);
    expect(button('Log (1)', dialog)).toBeTruthy();
    expect($(host, '.sess-migration-badge').textContent).toBe('Migration failed');
    expect(host.textContent).not.toMatch(CJK);
  });

  test('switching language re-renders the dialog and the session badge at once', () => {
    chooseLocale('zh-CN');
    act(() => root.render(<MigrationHarness migrationId="mg-1" />));
    deliver({ type: 'migrations', migrations: [migration({ state: 'done', target: { machineId: 'gpubox1', sessionId: 'rover-2' }, plan: PLAN, updatedAt: Date.now() })] });
    expect($(host, '.sess-migration-badge').textContent).toBe('已迁到 gpubox1');
    expect($(host, '.migrate-done').textContent).toContain('已迁到 gpubox1/rover-2');
    act(() => chooseLocale('en'));
    expect($(host, '.sess-migration-badge').textContent).toBe('Moved to gpubox1');
    expect($(host, '.migrate-done').textContent).toContain('Migrated to gpubox1/rover-2');
    expect(button('Open the new session')).toBeTruthy();
    expect(host.textContent).not.toMatch(CJK);
  });

  test('a migration error with a known code shows only the English text', () => {
    act(() => root.render(<MigrationHarness migrationId="mg-1" />));
    deliver({ type: 'migrations', migrations: [migration({ state: 'planned', plan: PLAN })] });
    deliver({ type: 'migration_error', migrationId: 'mg-1', error: { code: 'busy', message: '会话在跑' } });
    expect($(host, '.migrate-inline-error').textContent).toBe('The session is busy (only idle sessions can be migrated)');
    deliver({ type: 'migration_error', error: { code: 'offline' } });
    expect(notices.at(-1)).toBe('Migration action failed: The dev machine is offline');
  });
});
