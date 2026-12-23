// 手机版任务看板 + 机器负载（docs/agent-tasks.md 6.2）的端到端接线：useRelay → MobileShell 顶栏「看板」→
// 懒加载的底部面板（按状态分组的列表 → 详情：正文、时间线、编辑、指派 / 交接 / 自动派、移到、通过 / 打回 / 取消 / 重开；
// 新建任务；会话 ⋯ 的「派任务给它… / 接活」）；负载面板。每个写操作都断言发出去的 WS 消息原样，
// 以及 relay 回 task / task_result / task_error 之后界面怎么变。
// useRelay / MobileShell / MobileSessionList / MobileTasks 全是真组件；替身只有宿主 API（tests/support/dashboard-harness.js）。
// 任务对象、stats 照三方契约写全字段。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { FakeWebSocket, confirmDialogButton, installDashboardHost } from './support/dashboard-harness.js';
import { MOBILE_OPEN_KEY } from '../src/machine-prefs.js';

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
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const sent = (type) => ws().sent.filter(m => m.type === type);
const entry = () => host.querySelector('button[aria-label="看板"]');
const byText = (text, scope = host) => Array.from(scope.querySelectorAll('button')).find(b => b.textContent.trim() === text);
const list = () => host.querySelector('[role="region"][aria-label="任务列表"]');
const detail = (id) => host.querySelector(`[role="dialog"][aria-label="任务 ${id}"]`);
const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
/** 受控输入框写值：走原型上的 setter，React 才认这次变化。 */
const typeInto = async (el, value) => {
  await act(async () => {
    const proto = Object.getPrototypeOf(el);
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
};
const submitForm = async (form) => {
  await act(async () => { form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })); });
};
const createForm = () => host.querySelector('[role="dialog"][aria-label="新建任务"]');
const editForm = (id) => host.querySelector(`[role="dialog"][aria-label="编辑任务 ${id}"]`);
const sessionRow = (cwd) => Array.from(host.querySelectorAll('div')).find(d => d.style.borderLeft && d.textContent.includes(cwd) && d.querySelector('button[aria-label="会话操作"]'));
const sheetItem = (label) => Array.from(host.querySelectorAll('button')).find(b => b.textContent.startsWith(label));
/** iOS Safari 对 16px 以下的输入框一聚焦就整页放大：表单里每个输入框都得 ≥ 16px。 */
const fontsOk = (scope) => Array.from(scope.querySelectorAll('input:not([type="radio"]):not([type="checkbox"]), textarea, select'))
  .every(el => parseFloat(el.style.fontSize) >= 16);
async function openBoard() {
  await click(entry());
  await waitFor(() => list(), '任务列表');
}
async function openDetail(id) {
  await click(list().querySelector(`[data-task-id="${id}"]`));
  return detail(id);
}
async function waitFor(pred, what) {
  for (let i = 0; i < 100 && !pred(); i++) await act(async () => { await sleep(10); });
  if (!pred()) throw new Error(`等不到：${what}`);
}

function stats() {
  return {
    at: NOW, os: { platform: 'darwin', arch: 'arm64', release: '25.2.0' },
    cpu: { cores: 10, load1: 2.1, util: 0.31 }, mem: { totalMB: 32768, availMB: 16384 },
    gpus: [], gpuError: null, disk: [{ path: '/Users/alice', freeGB: 120 }], agents: { claude: '2.1.329' },
  };
}
const ev = (kind, actor, text, at = NOW - 60_000) => (text ? { at, actor, kind, text } : { at, actor, kind });
function task(over = {}) {
  return {
    id: 'T-1', owner: 'alice', title: '修登录页', body: '登录页在 Safari 上白屏', status: 'todo', priority: 'P2',
    createdBy: { user: 'alice' }, assignee: null, reviewer: 'human', requirements: {}, auto: false,
    dispatch: null, result: null, version: 1, createdAt: NOW - 3_600_000, updatedAt: NOW - 3_600_000,
    claimedAt: null, doneAt: null, statusSince: NOW - 3_600_000, lastEvent: ev('created', 'alice'),
    ...over,
  };
}
const asg = (sessionId) => ({ machineId: 'workbox', sessionId, agent: 'claude', conversationId: `conv-${sessionId}` });
const fixtures = () => [
  task({ id: 'T-1', title: '待办的' }),
  task({ id: 'T-2', title: '在做的', status: 'in_progress', assignee: asg('cc-one'), version: 2, statusSince: NOW - 20 * 60_000 }),
  task({
    id: 'T-3', title: '等我审的', status: 'in_review', assignee: asg('cc-two'), version: 4, statusSince: NOW - 3 * 60_000,
    dispatch: { messageId: 'm_9', kind: 'review', at: NOW - 200_000, delivered: true },
    lastEvent: ev('review_requested', 'alice@workbox/cc-two', '请看'),
  }),
  task({ id: 'T-4', title: '做完的', status: 'done', version: 6, result: '合并了' }),
];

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
          { machineId: 'workbox', defaultWorkDir: '/work', stats: stats(), load: { agentSessions: 2, running: 1, idle: 1, waiting: 0 }, capabilities: ['tasks/1', 'stats/1'] },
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
    if (newRelay) ws().emit({ type: 'tasks', tasks: fixtures(), workers: [] });
  });
}

test('旧 relay：顶栏没有「看板」，没有负载面板入口', async () => {
  await boot({ newRelay: false });
  expect(entry()).toBeNull();
  expect(host.querySelector('[aria-label="开发机负载"]')).toBeNull();
});

describe('新 relay', () => {
  test('orchestration shows dependent children, routes to child review, and submits a revision', async () => {
    await boot();
    const parent = task({ id: 'T-20', title: 'Release', progress: { done: 0, total: 1 } });
    const child = task({ id: 'T-21', title: 'Package', parentId: parent.id, blockedBy: [], status: 'in_review', latestReport: 'Ready' });
    await act(async () => ws().emit({ type: 'tasks', tasks: [parent, child], workers: [] }));
    await click(entry());
    await waitFor(() => host.querySelector('[aria-label="任务树"]'), 'task tree');
    await click(byText('查看编排'));
    const tree = host.querySelector('[aria-label="编排详情"]');
    expect(tree.textContent).toContain('Ready');
    await click(tree.querySelector('[data-tree-task="T-21"] [data-open-task]'));
    await click(byText('打回', detail('T-21')));
    await click(byText('确认打回', detail('T-21')));
    expect(sent('review_task').at(-1)).toMatchObject({ taskId: 'T-21', verdict: 'changes' });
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

  test('看板：按状态分组（待审在最前）→ 详情 → 通过 / 打回 / 取消', async () => {
    await boot();
    await click(entry());
    await waitFor(() => list(), '任务列表');
    // 外层是 position: fixed 的壳（懒加载的「加载中…」不进页面布局）
    expect(list().closest('[style*="position: fixed"]')).toBeTruthy();
    expect(Array.from(list().querySelectorAll('section')).map(s => s.dataset.status)).toEqual(['in_review', 'in_progress', 'todo', 'done']);
    expect(list().querySelector('[data-task-id="T-3"]').textContent).toContain('workbox/beta');

    await click(list().querySelector('[data-task-id="T-3"]'));
    expect(sent('get_task')).toEqual([{ type: 'get_task', taskId: 'T-3' }]);
    await act(async () => {
      ws().emit({ type: 'task', task: { ...fixtures()[2], events: [ev('created', 'alice', undefined, NOW - 900_000), ev('report', 'alice@workbox/cc-two', '改完了', NOW - 300_000), ev('review_requested', 'alice@workbox/cc-two', '请看', NOW - 200_000)] } });
    });
    const d = detail('T-3');
    expect(d.querySelector('.task-body').textContent).toBe('登录页在 Safari 上白屏');
    expect(Array.from(d.querySelectorAll('[data-event-kind]')).map(li => li.dataset.eventKind)).toEqual(['created', 'report', 'review_requested']);
    // relay 之后只推摘要：时间线留着，详情自己再取一次
    await act(async () => { ws().emit({ type: 'task', task: { ...fixtures()[2], lastEvent: ev('review_requested', 'alice@workbox/cc-two', '请看', NOW - 200_000), version: fixtures()[2].version + 1 } }); });
    expect(d.querySelectorAll('[data-event-kind]')).toHaveLength(3);
    expect(sent('get_task')).toHaveLength(2);
    // 待审的任务：没有「移到」（通过 / 打回就是那两个迁移），有交接入口（与桌面抽屉一致）
    expect(d.querySelector('[aria-label="移到"]')).toBeNull();
    expect(byText('交接给…', d)).toBeTruthy();

    await click(byText('通过', d));
    expect(sent('review_task')).toEqual([{ type: 'review_task', requestId: expect.any(String), taskId: 'T-3', verdict: 'approve' }]);
    await click(byText('打回', d));
    await click(byText('确认打回', d));
    expect(sent('review_task')[1]).toEqual({ type: 'review_task', requestId: expect.any(String), taskId: 'T-3', verdict: 'changes' });
    await click(byText('取消任务', d));
    await click(confirmDialogButton('confirm'));
    expect(sent('update_task')).toEqual([{ type: 'update_task', requestId: expect.any(String), taskId: 'T-3', ifVersion: 5, status: 'canceled' }]);

    // relay 推来通过后的新状态：详情跟着变，按钮只剩合适的
    await act(async () => { ws().emit({ type: 'task', task: { ...fixtures()[2], status: 'done', version: 5, events: [] } }); });
    expect(byText('通过', detail('T-3'))).toBeUndefined();
    expect(byText('取消任务', detail('T-3'))).toBeUndefined();

    // 失败走行内提示，不关任何终端
    await act(async () => { ws().emit({ type: 'task_error', requestId: sent('update_task')[0].requestId, taskId: 'T-3', error: { code: 'bad_transition', message: 'done 不能取消' } }); });
    expect(host.textContent).toContain('取消任务失败：当前状态不能这样改（done 不能取消）');
    await click(byText('‹', detail('T-3')));
    expect(list()).toBeTruthy();
  });

  test('新建：同桌面的字段，发出的 create_task 原样；被拒时表单留着、内容不丢；task_result 才关', async () => {
    await boot();
    await openBoard();
    await click(byText('新建任务'));
    const form = createForm();
    expect(form.closest('[style*="position: fixed"]')).toBeTruthy();   // 在底部面板里，不进页面布局
    expect(fontsOk(form)).toBe(true);
    expect(form.querySelector('input[aria-label="需要我审"]').checked).toBe(true);   // 默认勾
    expect(form.querySelector('button[type="submit"]').disabled).toBe(true);          // 没标题不能交
    await typeInto(form.querySelector('#task-title'), '给 api 加限流');
    await typeInto(form.querySelector('#task-body'), '每个 token 每分钟 60 次');
    await typeInto(form.querySelector('select[aria-label="优先级"]'), 'P1');
    await click(form.querySelector('input[name="task-dispatch"][value="assign"]'));
    const target = form.querySelector('select[aria-label="指派给会话"]');
    expect(Array.from(target.options).map(o => o.value)).toEqual(['', 'workbox::cc-one', 'workbox::cc-two']);
    await typeInto(target, 'workbox::cc-two');
    await typeInto(form.querySelector('#task-cwd'), '/work/beta');
    await typeInto(form.querySelector('#task-agent'), 'claude');
    await submitForm(form);
    expect(sent('create_task')).toEqual([{
      type: 'create_task', requestId: expect.any(String), title: '给 api 加限流', body: '每个 token 每分钟 60 次', priority: 'P1',
      reviewer: 'human', assign: { machineId: 'workbox', sessionId: 'cc-two' }, requirements: { cwd: '/work/beta', agent: 'claude' },
    }]);
    expect(byText('提交中…', form)).toBeTruthy();

    // relay 拒绝：表单留着，内容还在，可以再交
    await act(async () => { ws().emit({ type: 'task_error', requestId: sent('create_task')[0].requestId, error: { code: 'rate_limited', message: '每小时最多 30 个' } }); });
    expect(createForm().querySelector('#task-title').value).toBe('给 api 加限流');
    expect(host.textContent).toContain('新建任务失败：操作太频繁，稍后再试（每小时最多 30 个）');

    // 改成不审 + 自动派再交；task_result 到了才关，回到列表，新任务按推送出现在「进行中」
    await click(createForm().querySelector('input[aria-label="需要我审"]'));
    await click(createForm().querySelector('input[name="task-dispatch"][value="auto"]'));
    await submitForm(createForm());
    expect(sent('create_task')[1]).toEqual({
      type: 'create_task', requestId: expect.any(String), title: '给 api 加限流', body: '每个 token 每分钟 60 次', priority: 'P1',
      reviewer: null, assign: 'auto', requirements: { cwd: '/work/beta', agent: 'claude' },
    });
    expect(createForm()).toBeTruthy();
    const created = task({ id: 'T-9', title: '给 api 加限流', status: 'in_progress', assignee: asg('cc-two'), auto: true, reviewer: null, version: 2 });
    await act(async () => {
      ws().emit({ type: 'task', task: created });
      ws().emit({ type: 'task_result', requestId: sent('create_task')[1].requestId, task: created });
    });
    expect(createForm()).toBeNull();
    expect(list().querySelector('section[data-status="in_progress"] [data-task-id="T-9"]')).toBeTruthy();

    // ✕ 关掉表单回列表，不发任何东西
    await click(byText('新建任务'));
    await click(createForm().querySelector('button[aria-label="关闭新建任务"]'));
    expect(createForm()).toBeNull();
    expect(sent('create_task')).toHaveLength(2);
  });

  test.each(['create', 'edit'])('未确认的 %s 在重连后保留草稿并恢复提交', async kind => {
    await boot();
    await openBoard();
    if (kind === 'create') await click(byText('新建任务'));
    else await click(byText('编辑', await openDetail('T-1')));
    const form = kind === 'create' ? createForm() : editForm('T-1');
    const input = form.querySelector(kind === 'create' ? '#task-title' : 'input[aria-label="标题"]');
    await typeInto(input, '重连后核对');
    await submitForm(form);
    expect(form.querySelector('[type="submit"]').disabled).toBe(true);
    await act(async () => ws().close());
    await act(async () => sleep(1100));
    await act(async () => ws().open());
    await act(async () => ws().emit({ type: 'tasks', tasks: fixtures(), workers: [] }));
    expect(input.value).toBe('重连后核对');
    expect(form.querySelector('[type="submit"]').disabled).toBe(false);
    expect(host.textContent).toContain('未确认');
  });

  test('编辑：只带改了的字段 + 备注，ifVersion 是打开时的版本；冲突时表单留着，再存以最新版本为准', async () => {
    await boot();
    await openBoard();
    const d = await openDetail('T-1');
    await click(byText('编辑', d));
    const form = editForm('T-1');
    expect(fontsOk(form)).toBe(true);
    expect(form.querySelector('input[aria-label="标题"]').value).toBe('待办的');
    expect(form.querySelector('textarea[aria-label="正文"]').value).toBe('登录页在 Safari 上白屏');
    expect(form.querySelector('input[value="human"]').checked).toBe(true);
    const save = () => byText('保存', editForm('T-1')) || byText('保存中…', editForm('T-1'));
    expect(save().disabled).toBe(true);   // 什么都没改

    // 只改优先级 + 写备注
    await typeInto(form.querySelector('select[aria-label="优先级"]'), 'P0');
    await typeInto(form.querySelector('textarea[aria-label="备注"]'), '  客户催了  ');
    await submitForm(form);
    expect(sent('update_task')).toEqual([{ type: 'update_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 1, priority: 'P0', note: '客户催了' }]);
    expect(save().textContent).toBe('保存中…');

    // 编辑期间别处改过：conflict 带最新任务 → 表单留着并提示；详情背后已是最新
    const newer = task({ id: 'T-1', title: '待办的（agent 改过）', version: 3 });
    await act(async () => { ws().emit({ type: 'task_error', requestId: sent('update_task')[0].requestId, taskId: 'T-1', error: { code: 'conflict', message: 'version 不对' }, task: newer }); });
    expect(editForm('T-1').querySelector('[role="alert"]').textContent).toContain('任务刚被别处改过');
    expect(host.textContent).toContain('任务 T-1 已被改过');
    // 再改标题、正文、审核人并保存：基于打开时的快照算差异（标题按我改的发），ifVersion 用最新的 3
    await typeInto(editForm('T-1').querySelector('input[aria-label="标题"]'), ' 修登录页白屏 ');
    await typeInto(editForm('T-1').querySelector('textarea[aria-label="正文"]'), '先在 Safari 17 复现');
    await click(editForm('T-1').querySelector('input[value="none"]'));
    await submitForm(editForm('T-1'));
    expect(sent('update_task')[1]).toEqual({
      type: 'update_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 3,
      title: '修登录页白屏', body: '先在 Safari 17 复现', priority: 'P0', reviewer: null, note: '客户催了',
    });

    // task_result 到了回详情，详情按推来的新内容画
    const saved = task({ id: 'T-1', title: '修登录页白屏', body: '先在 Safari 17 复现', priority: 'P0', reviewer: null, version: 4 });
    await act(async () => { ws().emit({ type: 'task_result', requestId: sent('update_task')[1].requestId, task: saved }); });
    expect(editForm('T-1')).toBeNull();
    expect(detail('T-1').textContent).toContain('修登录页白屏');
    expect(detail('T-1').querySelector('.task-body').textContent).toBe('先在 Safari 17 复现');
    expect(detail('T-1').textContent).toContain('审核：不需要');
    expect(detail('T-1').querySelector('.task-priority').textContent).toBe('P0');

    // 会话审核人（agent 设的）：多一个保持原样的选项，不动它就不发 reviewer
    await act(async () => { ws().emit({ type: 'task', task: { ...saved, reviewer: { machineId: 'workbox', sessionId: 'cc-one' }, version: 5 } }); });
    await click(byText('编辑', detail('T-1')));
    expect(editForm('T-1').querySelector('input[value="session"]').checked).toBe(true);
    expect(editForm('T-1').textContent).toContain('workbox/alpha 审');
    await typeInto(editForm('T-1').querySelector('input[aria-label="标题"]'), '修登录页白屏 v2');
    await submitForm(editForm('T-1'));
    expect(sent('update_task')[2]).toEqual({ type: 'update_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 5, title: '修登录页白屏 v2' });
    // 返回不保存
    await click(editForm('T-1').querySelector('button[aria-label="返回任务详情"]'));
    expect(editForm('T-1')).toBeNull();
    expect(detail('T-1')).toBeTruthy();
  });

  test('指派：推荐（suggest_task 的排序与理由，blockers 灰显）、按会话指派、自动派；有认领者时是交接', async () => {
    await boot();
    await openBoard();
    const d = await openDetail('T-1');
    await click(byText('指派…', d));
    const menu = d.querySelector('[role="listbox"][aria-label="指派给"]');
    // 能接活的会话：两个 claude 会话，按钮够大
    const sessionBtns = Array.from(menu.querySelectorAll('button[data-session]'));
    expect(sessionBtns.map(b => b.dataset.session)).toEqual(['workbox/cc-one', 'workbox/cc-two']);
    expect(sessionBtns.every(b => parseFloat(b.style.minHeight) >= 44)).toBe(true);

    await click(byText('推荐', menu));
    expect(sent('suggest_task')).toEqual([{ type: 'suggest_task', requestId: expect.any(String), taskId: 'T-1' }]);
    expect(menu.textContent).toContain('正在计算…');
    await act(async () => {
      ws().emit({
        type: 'task_suggestions', requestId: sent('suggest_task')[0].requestId, taskId: 'T-1',
        sessions: [
          { machineId: 'workbox', sessionId: 'cc-one', score: 40, reasons: ['在跑'], blockers: ['正在做 T-2'] },
          { machineId: 'workbox', sessionId: 'cc-two', score: 87.4, reasons: ['idle 12 分钟', 'cwd 相同'], blockers: [] },
        ],
        machines: [{ machineId: 'gpu', score: 50, reasons: ['GPU 空闲'], blockers: [] }],
      });
    });
    const rows = Array.from(d.querySelectorAll('.task-candidate'));
    expect(rows.map(r => r.dataset.candidate)).toEqual(['workbox/cc-two', 'workbox/cc-one', 'gpu']);
    expect(rows[0].querySelector('.task-candidate-reasons').textContent).toBe('idle 12 分钟 · cwd 相同');
    expect(rows[1].disabled).toBe(true);
    expect(rows[2].disabled).toBe(true);   // 开发机只是提示：先去那里开会话
    await click(rows[0]);
    expect(sent('assign_task')).toEqual([{ type: 'assign_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 1, machineId: 'workbox', sessionId: 'cc-two' }]);
    expect(d.querySelector('[role="listbox"]')).toBeNull();   // 选了就收起

    await click(byText('指派…', d));
    await click(d.querySelector('button[data-session="workbox/cc-one"]'));
    expect(sent('assign_task')[1]).toEqual({ type: 'assign_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 1, machineId: 'workbox', sessionId: 'cc-one' });

    await click(byText('自动派', d));
    expect(sent('assign_task')[2]).toEqual({ type: 'assign_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 1, auto: true });
    await act(async () => { ws().emit({ type: 'task_error', requestId: sent('assign_task')[2].requestId, taskId: 'T-1', error: { code: 'unsupported_daemon', message: 'gpu 没有 tasks/1' } }); });
    expect(host.textContent).toContain('自动派失败：那台开发机上的 Hare 版本太旧，不支持任务（gpu 没有 tasks/1）');

    // relay 推来派出去之后的状态：认领者变了，按钮变成「交接给…」
    await act(async () => { ws().emit({ type: 'task', task: task({ id: 'T-1', title: '待办的', status: 'in_progress', assignee: asg('cc-one'), version: 2 }) }); });
    expect(detail('T-1').textContent).toContain('认领者：workbox/alpha');
    expect(byText('指派…', detail('T-1'))).toBeUndefined();
    await click(byText('交接给…', detail('T-1')));
    await click(detail('T-1').querySelector('button[data-session="workbox/cc-two"]'));
    expect(sent('assign_task')[3]).toEqual({ type: 'assign_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 2, machineId: 'workbox', sessionId: 'cc-two' });
  });

  test('移到（拖列的替代）：只列人能做、别的按钮没覆盖的迁移；乐观更新，冲突时弹回；已结束的能重开', async () => {
    await boot();
    await openBoard();
    const d = await openDetail('T-2');
    const moves = () => Array.from(detail('T-2').querySelectorAll('[aria-label="移到"] button')).map(b => b.dataset.move);
    expect(moves()).toEqual(['todo', 'done']);
    expect(Array.from(d.querySelectorAll('[aria-label="移到"] button')).every(b => parseFloat(b.style.minHeight) >= 44)).toBe(true);
    await click(byText('移到完成', d));
    expect(sent('update_task')).toEqual([{ type: 'update_task', requestId: expect.any(String), taskId: 'T-2', ifVersion: 2, status: 'done' }]);
    // 乐观：详情立刻按「完成」画（只剩重开），列表里它挪到「完成」组并标着 pending
    expect(detail('T-2').querySelector('.task-status').textContent).toBe('完成');
    expect(byText('重开', detail('T-2'))).toBeTruthy();
    await click(byText('‹', detail('T-2')));
    expect(list().querySelector('section[data-status="done"] [data-task-id="T-2"]').dataset.pending).toBe('true');

    // relay 回 conflict 带最新任务：弹回「进行中」，按最新状态画
    await act(async () => {
      ws().emit({
        type: 'task_error', requestId: sent('update_task')[0].requestId, taskId: 'T-2', error: { code: 'conflict', message: 'version 不对' },
        task: { ...fixtures()[1], version: 3, title: '在做的（agent 改了）' },
      });
    });
    const row = list().querySelector('section[data-status="in_progress"] [data-task-id="T-2"]');
    expect(row.dataset.pending).toBeUndefined();
    expect(row.textContent).toContain('在做的（agent 改了）');
    expect(host.textContent).toContain('任务 T-2 已被改过（现在是「进行中」）');

    // 退回待办：带最新 ifVersion
    await openDetail('T-2');
    await click(byText('移到待办', detail('T-2')));
    expect(sent('update_task')[1]).toEqual({ type: 'update_task', requestId: expect.any(String), taskId: 'T-2', ifVersion: 3, status: 'todo' });

    // 待办的：只能取消（取消有自己的按钮），没有「移到」
    await click(byText('‹', detail('T-2')));
    await openDetail('T-1');
    expect(detail('T-1').querySelector('[aria-label="移到"]')).toBeNull();
    // 完成的：重开 = update_task status todo；不能再指派
    await click(byText('‹', detail('T-1')));
    await openDetail('T-4');
    expect(byText('指派…', detail('T-4'))).toBeUndefined();
    expect(byText('自动派', detail('T-4'))).toBeUndefined();
    await click(byText('重开', detail('T-4')));
    expect(sent('update_task')[2]).toEqual({ type: 'update_task', requestId: expect.any(String), taskId: 'T-4', ifVersion: 6, status: 'todo' });
  });

  test('详情里点认领者 = 关掉看板、打开那个会话的终端', async () => {
    await boot();
    await openBoard();
    await openDetail('T-2');
    await click(detail('T-2').querySelector('.task-session'));
    expect(list()).toBeNull();
    expect(detail('T-2')).toBeNull();
    expect(JSON.parse(localStorage.getItem(MOBILE_OPEN_KEY)))
      .toEqual([expect.objectContaining({ machineId: 'workbox', sessionId: 'cc-one' })]);
  });

  test('会话 ⋯「接活」切换 set_task_worker，勾选以 relay 回推为准；「派任务给它…」挑待办派过去或新建派给它', async () => {
    await boot();
    await click(sessionRow('/work/beta').querySelector('button[aria-label="会话操作"]'));
    const worker = sheetItem('接活');
    expect(worker.querySelector('[data-icon="check"]')).toBeNull();
    await click(worker);
    expect(sent('set_task_worker')).toEqual([{ type: 'set_task_worker', requestId: expect.any(String), machineId: 'workbox', sessionId: 'cc-two', on: true }]);
    await act(async () => { ws().emit({ type: 'task_workers', workers: [{ machineId: 'workbox', sessionId: 'cc-two', at: NOW }] }); });
    await click(sessionRow('/work/beta').querySelector('button[aria-label="会话操作"]'));
    expect(sheetItem('接活').querySelector('[data-icon="check"]')).toBeTruthy();
    await click(sheetItem('接活'));
    expect(sent('set_task_worker')[1]).toEqual({ type: 'set_task_worker', requestId: expect.any(String), machineId: 'workbox', sessionId: 'cc-two', on: false });

    // 派任务给它：看板面板直接打开在「派任务给会话」，列出待办任务
    await click(sessionRow('/work/beta').querySelector('button[aria-label="会话操作"]'));
    await click(sheetItem('派任务给它…'));
    await waitFor(() => host.querySelector('[role="dialog"][aria-label="派任务给会话"]'), '派任务面板');
    const dlg = host.querySelector('[role="dialog"][aria-label="派任务给会话"]');
    expect(dlg.textContent).toContain('派任务给 workbox/beta');
    expect(Array.from(dlg.querySelectorAll('button[data-task-id]')).map(b => b.dataset.taskId)).toEqual(['T-1']);
    await click(dlg.querySelector('button[data-task-id="T-1"]'));
    expect(sent('assign_task')).toEqual([{ type: 'assign_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 1, machineId: 'workbox', sessionId: 'cc-two' }]);
    expect(host.querySelector('[aria-label="派任务给会话"]')).toBeNull();
    expect(list()).toBeTruthy();   // 派完回到看板列表

    // 点遮罩关掉看板；再从 ⋯ 进来「新建任务派给它」：表单预选了这个会话
    await click(list().closest('.hare-fade'));
    expect(list()).toBeNull();
    await click(sessionRow('/work/beta').querySelector('button[aria-label="会话操作"]'));
    await click(sheetItem('派任务给它…'));
    await waitFor(() => host.querySelector('[role="dialog"][aria-label="派任务给会话"]'), '派任务面板');
    await click(byText('新建任务派给它'));
    const form = createForm();
    expect(form.querySelector('input[name="task-dispatch"][value="assign"]').checked).toBe(true);
    expect(form.querySelector('select[aria-label="指派给会话"]').value).toBe('workbox::cc-two');
    await typeInto(form.querySelector('#task-title'), '看一下 beta 的报错');
    await submitForm(form);
    expect(sent('create_task')).toEqual([{
      type: 'create_task', requestId: expect.any(String), title: '看一下 beta 的报错', priority: 'P2',
      reviewer: 'human', assign: { machineId: 'workbox', sessionId: 'cc-two' },
    }]);
    // 取消新建：回到看板列表（「派任务给它」那一步已经用掉了）
    await click(byText('取消', createForm()));
    expect(createForm()).toBeNull();
    expect(list()).toBeTruthy();
  });
});
