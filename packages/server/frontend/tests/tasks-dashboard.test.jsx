// 桌面版任务看板 + 负载感知（docs/agent-tasks.md 6.1）的端到端接线：relay 推来的 tasks / task / task_workers /
// task_result / task_error / *_suggestions / machine_list(stats) / machine_stats → 「看板」标签、四列卡片、拖列、
// 抽屉、推荐、会话行任务号、右键「派任务给它… / 接活」、机器负载条、新建会话的推荐机器。
// App → Dashboard → SessionTabs / TaskBoard / TaskDrawer 全是真组件，事件真派发；
// 替身只有宿主 API（见 tests/support/dashboard-harness.js）。消息形状照三方契约（任务对象全字段、候选、stats）。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, confirmDialogButton, installDashboardHost } from './support/dashboard-harness.js';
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
const boardTab = () => host.querySelector('[aria-label="视图切换"] button[aria-label="看板"]') ?? undefined;
const item = (name) => Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes(name));
const board = () => host.querySelector('[role="region"][aria-label="任务看板"]');
const column = (status) => host.querySelector(`[data-column="${status}"]`);
const card = (id) => host.querySelector(`.task-card[data-task-id="${id}"]`);
const columnIds = (status) => Array.from(column(status).querySelectorAll('.task-card')).map(c => c.dataset.taskId);
const drawer = (id) => host.querySelector(`[role="dialog"][aria-label="任务 ${id}"]`);
const menuItem = (label) => Array.from(document.querySelectorAll('.hare-pop > div')).find(d => d.textContent === label);
const openTerminals = () => JSON.parse(localStorage.getItem('openTerminals') || '[]');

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
/** 原生 HTML5 拖放（jsdom 没有 DragEvent 构造器，用普通 Event；看板不依赖 dataTransfer）。 */
const drag = async (el, type) => {
  let ev;
  await act(async () => {
    ev = new window.Event(type, { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
  });
  return ev;
};
/** 受控输入框写值：走原型上的 setter，React 才认这次变化。 */
const typeInto = async (el, value) => {
  await act(async () => {
    const proto = Object.getPrototypeOf(el);
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  });
};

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
  { machineId: 'mA', defaultWorkDir: '/w', stats: stats(), load: LOAD_A, capabilities: ['messaging/1', 'tasks/1', 'stats/1'] },
  { machineId: 'mB', defaultWorkDir: '/w', stats: null, load: { agentSessions: 0, running: 0, idle: 0, waiting: 0 }, capabilities: ['messaging/1'] },
];
const machinesOld = () => [{ machineId: 'mA', defaultWorkDir: '/w' }, { machineId: 'mB', defaultWorkDir: '/w' }];

const sessionsA = () => [
  { sessionId: 'api', cwd: '/w/api', tool: 'claude', isRunning: true, phase: 'running', agent: 'claude' },
  { sessionId: 'train', cwd: '/w/train', tool: 'codex', isRunning: false, phase: 'idle', agent: 'codex' },
  { sessionId: 'sh', cwd: '/w', tool: 'bash', isRunning: false, phase: 'unknown', agent: 'shell' },
];

const ev = (kind, actor = 'alice', text, at = NOW - 60_000) => (text ? { at, actor, kind, text } : { at, actor, kind });
function task(over = {}) {
  return {
    id: 'T-1', owner: 'alice', title: '修登录页', body: '登录页在 Safari 上白屏，先复现再修', status: 'todo', priority: 'P2',
    createdBy: { user: 'alice' }, assignee: null, reviewer: 'human', requirements: {}, auto: false,
    dispatch: null, result: null, version: 1, createdAt: NOW - 3_600_000, updatedAt: NOW - 3_600_000,
    claimedAt: null, doneAt: null, statusSince: NOW - 3_600_000, lastEvent: ev('created'),
    ...over,
  };
}
const asg = (sessionId, agent = 'claude') => ({ machineId: 'mA', sessionId, agent, conversationId: `conv-${sessionId}` });
const dispatchOf = (kind) => ({ messageId: 'm_1', kind, at: NOW - 600_000, delivered: true });
const fixtures = () => [
  task({ id: 'T-1', title: '自动派的活', auto: true, priority: 'P1' }),
  task({
    id: 'T-2', title: '训练脚本加断点续训', status: 'in_progress', assignee: asg('api'), version: 3, dispatch: dispatchOf('assign'),
    claimedAt: NOW - 1_200_000, statusSince: NOW - 12 * 60_000, updatedAt: NOW - 60_000,
    lastEvent: ev('note', 'alice@mA/api', '在改 dataloader'),
  }),
  task({
    id: 'T-3', title: '审一下 PR', status: 'in_review', assignee: asg('train', 'codex'), version: 5, dispatch: dispatchOf('review'),
    claimedAt: NOW - 7_200_000, statusSince: NOW - 5 * 60_000, lastEvent: ev('review_requested', 'alice@mA/train', '请看 diff'),
  }),
  task({ id: 'T-4', title: '已完成的', status: 'done', version: 7, doneAt: NOW - 100_000, statusSince: NOW - 100_000, result: '合并了', lastEvent: ev('approved') }),
  task({ id: 'T-5', title: '不做了', status: 'canceled', version: 2, statusSince: NOW - 50_000, lastEvent: ev('canceled') }),
];

async function boot({ machines = machinesNew(), withTasks = true, tasks = fixtures(), workers = [] } = {}) {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'whoami', role: 'user', username: 'alice' });
    ws().emit({ type: 'machine_list', machines });
    ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: sessionsA() });
    if (withTasks) ws().emit({ type: 'tasks', tasks, workers });
  });
}
async function openBoard() {
  await click(boardTab());
  await waitFor(() => board(), '看板');
}

test('fan-out form preserves child references and per-child dispatch choices in one request', async () => {
  await boot();
  await openBoard();
  await click(byText('拆分并派发'));
  const form = host.querySelector('form[aria-label="拆分并派发"]');
  await typeInto(form.querySelector('label input'), 'Release');
  await click(byText('添加子任务', form));
  const [first, second] = form.querySelectorAll('fieldset');
  await typeInto(first.querySelector('input'), 'Prepare');
  await typeInto(first.querySelector('textarea'), 'Prepare the release');
  await typeInto(first.querySelector('select'), 'mA::api');
  await typeInto(second.querySelector('input'), 'Publish');
  await typeInto(second.querySelector('select[multiple]'), 'child-1');
  await act(async () => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  const request = sent('fanout_tasks').at(-1);
  expect(request).toMatchObject({ title: 'Release', children: [
    { key: 'child-1', title: 'Prepare', body: 'Prepare the release', assignTo: { machineId: 'mA', sessionId: 'api' } },
    { key: 'child-2', title: 'Publish', assignTo: 'auto', blockedBy: ['child-1'] },
  ] });
  await act(async () => ws().emit({ type: 'task_error', requestId: request.requestId, error: { code: 'dependency_cycle' } }));
  expect(form.querySelector('label input').value).toBe('Release');
});

test('task tree expands across columns and opens a focused orchestration with results and blockers', async () => {
  const assignee = { machineId: 'mA', sessionId: 'api' };
  await boot({ tasks: [
    task({ id: 'T-1', title: 'Release', assignee, progress: { done: 0, total: 2 } }),
    task({ id: 'T-2', title: 'Package', parentId: 'T-1', status: 'in_review', assignee, latestReport: 'Package ready' }),
    task({ id: 'T-3', title: 'Publish', parentId: 'T-1', blockedBy: ['T-2'] }),
  ] });
  await openBoard();
  const tree = host.querySelector('[aria-label="任务树"]');
  expect(tree.textContent).toContain('Package ready');
  expect(tree.textContent).toContain('等待 T-2');
  // 还没开始的只说什么时候建的，不算耗时
  expect(host.querySelector('[data-tree-task="T-3"]').textContent).toMatch(/创建/);
  expect(host.querySelector('[data-tree-task="T-3"]').textContent).not.toContain('耗时');
  expect(host.querySelector('[data-tree-task="T-2"]').textContent).toContain('耗时');
  await click(byText('查看编排', tree));
  expect(host.querySelector('[aria-label="编排详情"]').textContent).toContain('协调者');
  await click(host.querySelector('[data-tree-task="T-2"] button[data-open-task]'));
  expect(drawer('T-2')).toBeTruthy();
});

test('reparent a task and repair a canceled prerequisite without losing a rejected edit', async () => {
  const parent = task({ id: 'T-10', title: 'Batch', progress: { done: 0, total: 1 } });
  const canceled = task({ id: 'T-11', title: 'Retired', status: 'canceled' });
  const child = task({ id: 'T-12', title: 'Publish', version: 3, parentId: parent.id, blockedBy: [canceled.id] });
  await boot({ tasks: [parent, canceled, child] });
  await openBoard();
  await click(host.querySelector('[data-tree-task="T-12"] [data-open-task]'));
  const panel = drawer('T-12');
  await click(byText('编辑任务关系', panel));
  const [parentSelect, dependencySelect] = panel.querySelectorAll('select');
  await typeInto(parentSelect, '');
  await typeInto(dependencySelect, '');
  await click(byText('保存', panel));
  const req = sent('update_task').at(-1);
  expect(req).toMatchObject({ taskId: child.id, parentId: null, blockedBy: [], ifVersion: 3 });
  await act(async () => ws().emit({ type: 'task_error', requestId: req.requestId, error: { code: 'conflict' }, task: { ...child, version: 4 } }));
  expect(parentSelect.value).toBe('');
  expect(dependencySelect.selectedOptions.length).toBe(0);
  await click(byText('保存', panel));
  expect(sent('update_task').at(-1)).toMatchObject({ taskId: child.id, parentId: null, blockedBy: [], ifVersion: 4 });
});

describe('旧 relay（不推 tasks、machine_list 没有 stats）', () => {
  test('rebalance opens the suggested migration without requesting a plan until clicked', async () => {
    await boot();
    await act(async () => {
      ws().emit({ type: 'migrations', migrations: [] });
      ws().emit({ type: 'machine_list', machines: machinesNew(), rebalanceSuggestions: [{ machineId: 'mA', sessionId: 'api', to: 'mB' }] });
    });
    await openBoard();
    await click(board().querySelector('[aria-label="再均衡建议"] button'));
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
    await openLazy(machines.querySelector('[aria-label="再均衡建议"] button'));
    const layer = el => Number(el.closest('[style*="z-index"]').style.zIndex);
    expect(layer(host.querySelector('.migrate-overlay'))).toBeGreaterThan(layer(machines));
  });
  test('没有看板标签、会话行没有任务号、右键没有任务项、没有负载行；打开目录页签不请求推荐机器', async () => {
    await boot({ machines: machinesOld(), withTasks: false });
    expect(boardTab()).toBeUndefined();
    expect(host.querySelector('.sess-task-badge')).toBeNull();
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
    expect(menuItem('派任务给它…')).toBeUndefined();
    expect(menuItem('接活')).toBeUndefined();
    await fire(document.body, 'mousedown');
    await openLazy(byText('目录'));
    expect(sent('suggest_machines')).toHaveLength(0);
    expect(host.querySelector('.machine-suggestion')).toBeNull();
  });
});

describe('看板', () => {
  test('收到 tasks 才出现「看板」；四列、卡片内容、已取消折叠在 Done 下', async () => {
    await boot({ withTasks: false });
    expect(boardTab()).toBeUndefined();
    await act(async () => { ws().emit({ type: 'tasks', tasks: fixtures(), workers: [] }); });
    await openBoard();
    // 外壳绝对定位铺满内容区，不进终端那一行 flex
    expect(board().parentElement.style.position).toBe('absolute');

    expect(columnIds('todo')).toEqual(['T-1']);
    expect(['todo', 'in_progress', 'in_review', 'done'].map(status => column(status).getAttribute('aria-label'))).toEqual(['待办', '进行中', '待审', '完成']);
    expect(columnIds('in_progress')).toEqual(['T-2']);
    expect(columnIds('in_review')).toEqual(['T-3']);
    expect(columnIds('done')).toEqual(['T-4']);
    expect(card('T-1').querySelector('.task-waiting').textContent).toBe('等空闲 worker');
    expect(card('T-1').querySelector('.task-priority').textContent).toBe('P1');
    expect(card('T-2').querySelector('.task-session').textContent).toBe('mA/api');
    expect(card('T-2').querySelector('.task-since').textContent).toBe('12 分钟');
    expect(card('T-2').querySelector('.task-last-event').textContent).toBe('mA/api 备注：在改 dataloader');
    expect(card('T-3').querySelector('.task-reviewer').textContent).toBe('审：我');
    expect(card('T-5')).toBeNull();
    await click(byText('已取消 1'));
    expect(card('T-5')).toBeTruthy();

    // 单条推送：新任务进来、删除标记摘掉
    await act(async () => {
      ws().emit({ type: 'task', task: { ...task({ id: 'T-6', title: '新来的', version: 1 }), events: [ev('created')] } });
      ws().emit({ type: 'task', taskId: 'T-4', deleted: true });
    });
    expect(columnIds('todo')).toEqual(['T-1', 'T-6']);
    expect(columnIds('done')).toEqual(['T-5']);   // 只剩展开着的「已取消」里那张
  });

  test('点卡片上的认领者打开那个会话的终端', async () => {
    await boot();
    await openBoard();
    await click(card('T-2').querySelector('.task-session'));
    expect(openTerminals()).toEqual([expect.objectContaining({ machineId: 'mA', sessionId: 'api', cwd: '/w/api' })]);
    expect(board()).toBeNull();   // 切回终端视图
  });

  test('新建任务：发出的 create_task 形状；等 task_result 才关表单', async () => {
    await boot();
    await openBoard();
    await click(byText('新建任务'));
    const form = host.querySelector('[role="dialog"][aria-label="新建任务"]');
    expect(form.querySelector('input[aria-label="需要我审"]').checked).toBe(true);   // 默认勾
    await typeInto(form.querySelector('#task-title'), '给 api 加限流');
    await typeInto(form.querySelector('#task-body'), '每个 token 每分钟 60 次');
    await typeInto(form.querySelector('select[aria-label="优先级"]'), 'P1');
    await click(form.querySelector('input[type="radio"][value="assign"]'));
    const target = form.querySelector('select[aria-label="指派给会话"]');
    // 能派的只有 agent 会话：shell 会话不在里面
    expect(Array.from(target.options).map(o => o.value)).toEqual(['', 'mA::api', 'mA::train']);
    await typeInto(target, 'mA::api');
    await typeInto(form.querySelector('#task-cwd'), '/w/api');
    await typeInto(form.querySelector('#task-agent'), 'codex');
    await click(byText('创建', form));

    const [req] = sent('create_task');
    expect(req).toEqual({
      type: 'create_task', requestId: expect.any(String), title: '给 api 加限流', body: '每个 token 每分钟 60 次',
      priority: 'P1', reviewer: 'human', assign: { machineId: 'mA', sessionId: 'api' },
      requirements: { cwd: '/w/api', agent: 'codex' },
    });
    expect(byText('提交中…', form)).toBeTruthy();
    const created = task({ id: 'T-7', title: '给 api 加限流', priority: 'P1', requirements: { cwd: '/w/api', agent: 'codex' } });
    await act(async () => { ws().emit({ type: 'task_result', requestId: req.requestId, task: created }); });
    expect(host.querySelector('[aria-label="新建任务"]')).toBeNull();
    expect(columnIds('todo')).toContain('T-7');

    // 不勾「需要我审」+ 自动派
    await click(byText('新建任务'));
    const form2 = host.querySelector('[aria-label="新建任务"]');
    await typeInto(form2.querySelector('#task-title'), '扫一遍 TODO');
    await click(form2.querySelector('input[aria-label="需要我审"]'));
    await click(form2.querySelector('input[type="radio"][value="auto"]'));
    await click(byText('创建', form2));
    expect(sent('create_task')[1]).toEqual({ type: 'create_task', requestId: expect.any(String), title: '扫一遍 TODO', priority: 'P2', reviewer: null, assign: 'auto' });
    // 被拒：表单留着，内容不丢，提示人话
    await act(async () => { ws().emit({ type: 'task_error', requestId: sent('create_task')[1].requestId, error: { code: 'rate_limited', message: '每小时最多 30 个' } }); });
    expect(form2.querySelector('#task-title').value).toBe('扫一遍 TODO');
    expect(host.textContent).toContain('新建任务失败：操作太频繁，稍后再试（每小时最多 30 个）');
  });

  test('拖列：只放得进人能做的迁移；带 ifVersion；conflict 时卡片弹回并按附带的最新 task 重画', async () => {
    await boot();
    await openBoard();
    // Todo 的卡拖不进 In review（不是人能做的迁移）：dragover 不放行、drop 不发请求
    await drag(card('T-1'), 'dragstart');
    expect((await drag(column('in_review'), 'dragover')).defaultPrevented).toBe(false);
    await drag(column('in_review'), 'drop');
    await drag(card('T-1'), 'dragend');
    expect(sent('update_task')).toHaveLength(0);

    await drag(card('T-2'), 'dragstart');
    expect((await drag(column('done'), 'dragover')).defaultPrevented).toBe(true);
    await drag(column('done'), 'drop');
    const [req] = sent('update_task');
    expect(req).toEqual({ type: 'update_task', requestId: expect.any(String), taskId: 'T-2', ifVersion: 3, status: 'done' });
    expect(columnIds('done')).toContain('T-2');                  // 乐观：先画到新列
    expect(card('T-2').dataset.pending).toBe('true');

    // 同时 agent 已经提交了审核：relay 回 conflict + 最新 task
    const latest = task({ ...fixtures()[1], status: 'in_review', version: 4, statusSince: NOW - 1000, lastEvent: ev('review_requested', 'alice@mA/api') });
    await act(async () => {
      ws().emit({ type: 'task_error', requestId: req.requestId, taskId: 'T-2', error: { code: 'conflict', message: 'version mismatch', status: 'in_review', assignee: asg('api'), version: 4 }, task: latest });
    });
    expect(columnIds('done')).not.toContain('T-2');
    expect(columnIds('in_review')).toContain('T-2');
    expect(card('T-2').dataset.pending).toBeUndefined();
    expect(host.textContent).toContain('任务 T-2 已被改过（现在是「待审」），已按最新状态刷新');

    // 再拖一次成功：task_result 落定
    await drag(card('T-2'), 'dragstart');
    await drag(column('in_progress'), 'drop');
    const req2 = sent('update_task')[1];
    expect(req2).toMatchObject({ taskId: 'T-2', ifVersion: 4, status: 'in_progress' });
    await act(async () => { ws().emit({ type: 'task_result', requestId: req2.requestId, task: { ...latest, status: 'in_progress', version: 5 } }); });
    expect(columnIds('in_progress')).toEqual(['T-2']);
    expect(card('T-2').dataset.pending).toBeUndefined();
  });

  test('抽屉：get_task 拿全部事件；report 可展开；通过 / 退回 / 取消 / 重开', async () => {
    await boot();
    await openBoard();
    await click(card('T-3'));
    expect(sent('get_task')).toEqual([{ type: 'get_task', taskId: 'T-3' }]);
    const longReport = `改完了，三处：\n1. 登录态改用 httpOnly cookie\n2. 补了单测\n${'细节'.repeat(100)}`;
    const full = {
      ...fixtures()[2],
      events: [
        ev('created', 'alice', undefined, NOW - 7_300_000),
        ev('assigned', 'alice', undefined, NOW - 7_250_000),
        ev('claimed', 'alice@mA/train', undefined, NOW - 7_200_000),
        ev('report', 'alice@mA/train', longReport, NOW - 400_000),
        ev('review_requested', 'alice@mA/train', '请看 diff', NOW - 300_000),
      ],
    };
    await act(async () => { ws().emit({ type: 'task', task: full }); });
    const d = drawer('T-3');
    expect(d.querySelector('.task-body').textContent).toBe('登录页在 Safari 上白屏，先复现再修');
    expect(Array.from(d.querySelectorAll('[data-event-kind]')).map(li => li.dataset.eventKind))
      .toEqual(['created', 'assigned', 'claimed', 'report', 'review_requested']);
    const report = d.querySelector('[data-event-kind="report"] .task-event-text');
    expect(report.textContent).not.toContain('补了单测');
    await click(byText('展开', report));
    expect(report.textContent).toContain('2. 补了单测');

    await click(byText('通过', d));
    expect(sent('review_task')).toEqual([{ type: 'review_task', requestId: expect.any(String), taskId: 'T-3', verdict: 'approve' }]);
    await click(byText('退回', d));
    await typeInto(d.querySelector('textarea[aria-label="退回说明"]'), 'cookie 要加 SameSite');
    await click(byText('确认退回', d));
    expect(sent('review_task')[1]).toEqual({ type: 'review_task', requestId: expect.any(String), taskId: 'T-3', verdict: 'changes', note: 'cookie 要加 SameSite' });
    await click(byText('取消任务', d));
    await click(confirmDialogButton('confirm'));
    expect(sent('update_task')).toEqual([{ type: 'update_task', requestId: expect.any(String), taskId: 'T-3', ifVersion: 5, status: 'canceled' }]);
    // 已完成的任务：没有通过 / 退回 / 取消，只有重开
    await click(card('T-4'));
    const d4 = drawer('T-4');
    expect(byText('通过', d4)).toBeUndefined();
    expect(byText('取消任务', d4)).toBeUndefined();
    expect(byText('指派…', d4)).toBeUndefined();
    await click(byText('重开', d4));
    expect(sent('update_task')[1]).toEqual({ type: 'update_task', requestId: expect.any(String), taskId: 'T-4', ifVersion: 7, status: 'todo' });

    // 抽屉里点认领者 = 打开终端
    await click(card('T-3'));
    await click(drawer('T-3').querySelector('.task-session'));
    expect(openTerminals()).toEqual([expect.objectContaining({ machineId: 'mA', sessionId: 'train' })]);
  });

  test('重连后的全量列表立即替代旧连接上未确认的拖列', async () => {
    await boot();
    await openBoard();
    await drag(card('T-2'), 'dragstart');
    await drag(column('done'), 'drop');
    expect(columnIds('done')).toContain('T-2');
    await act(async () => ws().close());
    await act(async () => sleep(1100));
    await act(async () => ws().open());
    await act(async () => ws().emit({ type: 'tasks', tasks: fixtures(), workers: [] }));
    expect(columnIds('in_progress')).toContain('T-2');
    expect(card('T-2').dataset.pending).toBeUndefined();
  });

  test('指派：第一项「推荐」展开 suggest_task 的排序与理由，blockers 灰显不可点；选中发 assign_task；自动派', async () => {
    await boot();
    await openBoard();
    await click(card('T-1'));
    const d = drawer('T-1');
    await click(byText('指派…', d));
    await click(byText('推荐', d));
    const [sreq] = sent('suggest_task');
    expect(sreq).toEqual({ type: 'suggest_task', requestId: expect.any(String), taskId: 'T-1' });
    expect(d.textContent).toContain('正在计算…');
    await act(async () => {
      ws().emit({
        type: 'task_suggestions', requestId: sreq.requestId, taskId: 'T-1',
        sessions: [
          { machineId: 'mA', sessionId: 'train', score: 72, reasons: ['idle 12 分钟', 'cwd 相同', 'mA CPU 19%'], blockers: [] },
          { machineId: 'mA', sessionId: 'api', score: 40, reasons: ['cwd 相同'], blockers: ['正在做 T-2'] },
        ],
        machines: [{ machineId: 'mA', score: 81, reasons: ['CPU 空闲 81%', 'L20 空闲显存 45GB'], blockers: [] }],
      });
    });
    const rows = Array.from(d.querySelectorAll('.task-candidate'));
    expect(rows.map(r => r.dataset.candidate)).toEqual(['mA/train', 'mA/api', 'mA']);
    expect(rows[0].querySelector('.task-candidate-reasons').textContent).toBe('idle 12 分钟 · cwd 相同 · mA CPU 19%');
    expect(rows[1].disabled).toBe(true);
    expect(rows[1].querySelector('.task-candidate-blockers').textContent).toBe('正在做 T-2');
    expect(rows[2].disabled).toBe(true);   // 开发机候选只是参考，不能直接派
    await click(rows[0]);
    expect(sent('assign_task')).toEqual([{ type: 'assign_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 1, machineId: 'mA', sessionId: 'train' }]);
    expect(d.querySelector('[role="listbox"]')).toBeNull();

    await click(byText('自动派', d));
    expect(sent('assign_task')[1]).toEqual({ type: 'assign_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 1, auto: true });
    // 被拒的人话（不是终端错误）
    await act(async () => { ws().emit({ type: 'task_error', requestId: sent('assign_task')[1].requestId, taskId: 'T-1', error: { code: 'unsupported_daemon', message: 'mB 没有 tasks/1' } }); });
    expect(host.textContent).toContain('自动派失败：那台开发机上的 Hare 版本太旧，不支持任务（mB 没有 tasks/1）');
  });
});

describe('打开着的详情', () => {
  test('relay 只推摘要时保留时间线并重取事件；断线重连后补取；全量推送（旧 relay）不多取', async () => {
    await boot();
    expect(ws().url).toContain('capability=task-summary%2F1');
    await openBoard();
    await click(card('T-3'));
    const kinds = () => Array.from(drawer('T-3').querySelectorAll('[data-event-kind]')).map(li => li.dataset.eventKind);
    const base = fixtures()[2];
    const created = ev('created', 'alice', undefined, NOW - 7_300_000);
    const note = ev('note', 'alice', '进展', NOW - 1000);
    await act(async () => { ws().emit({ type: 'task', task: { ...base, events: [created] } }); });
    expect(sent('get_task')).toHaveLength(1);

    const next = { ...base, version: base.version + 1, title: '新标题', lastEvent: note };
    await act(async () => { ws().emit({ type: 'task', task: next }); });
    expect(drawer('T-3').textContent).toContain('新标题');
    expect(kinds()).toEqual(['created']);
    expect(sent('get_task')).toHaveLength(2);
    await act(async () => { ws().emit({ type: 'task', task: { ...next, events: [created, note] } }); });
    expect(kinds()).toEqual(['created', 'note']);
    expect(sent('get_task')).toHaveLength(2);

    // 重新连上时 relay 推的是整份摘要
    const later = { ...next, version: next.version + 1 };
    await act(async () => { ws().emit({ type: 'tasks', tasks: [later], workers: [] }); });
    expect(sent('get_task')).toHaveLength(3);

    await act(async () => { ws().emit({ type: 'task', task: { ...later, version: later.version + 1, events: [created, note, note] } }); });
    expect(kinds()).toEqual(['created', 'note', 'note']);
    expect(sent('get_task')).toHaveLength(3);
  });
});

describe('会话行', () => {
  test('状态灯旁的任务号；点它在看板上打开那个任务', async () => {
    await boot();
    expect(item('api').querySelector('.sess-task-badge').textContent).toBe('T-2');
    expect(item('train').querySelector('.sess-task-badge')).toBeNull();   // 在待审，不算「正在做」
    await click(item('api').querySelector('.sess-task-badge'));
    await waitFor(() => drawer('T-2'), 'T-2 抽屉');
    expect(sent('get_task')).toEqual([{ type: 'get_task', taskId: 'T-2' }]);
    expect(openTerminals()).toEqual([]);   // 点任务号不是点会话
  });

  test('右键「接活」切换 set_task_worker；接活标记以 relay 回推为准', async () => {
    await boot();
    await contextMenu(item('train'));
    // 开关项：没开时 aria-checked=false、行尾没有勾
    expect(menuItem('接活').getAttribute('role')).toBe('menuitemcheckbox');
    expect(menuItem('接活').getAttribute('aria-checked')).toBe('false');
    expect(menuItem('接活').querySelector('[data-icon="check"]')).toBeNull();
    await click(menuItem('接活'));
    expect(sent('set_task_worker')).toEqual([{ type: 'set_task_worker', requestId: expect.any(String), machineId: 'mA', sessionId: 'train', on: true }]);
    await act(async () => { ws().emit({ type: 'task_workers', workers: [{ machineId: 'mA', sessionId: 'train' }] }); });
    await contextMenu(item('train'));
    expect(menuItem('接活').getAttribute('aria-checked')).toBe('true');
    expect(menuItem('接活').querySelector('[data-icon="check"]')).toBeTruthy();
    await click(menuItem('接活'));
    expect(sent('set_task_worker')[1]).toMatchObject({ machineId: 'mA', sessionId: 'train', on: false });
  });

  test('右键「派任务给它…」：看板上列出待办任务，点一个就派；也能新建一个直接派给它', async () => {
    await boot();
    await contextMenu(item('train'));
    await click(menuItem('派任务给它…'));
    await waitFor(() => host.querySelector('[aria-label="派任务给会话"]'), '派任务对话框');
    const dlg = host.querySelector('[aria-label="派任务给会话"]');
    expect(dlg.textContent).toContain('派任务给 mA/train');
    expect(Array.from(dlg.querySelectorAll('[data-task-id]')).map(b => b.dataset.taskId)).toEqual(['T-1']);
    await click(dlg.querySelector('[data-task-id="T-1"]'));
    expect(sent('assign_task')).toEqual([{ type: 'assign_task', requestId: expect.any(String), taskId: 'T-1', ifVersion: 1, machineId: 'mA', sessionId: 'train' }]);
    expect(host.querySelector('[aria-label="派任务给会话"]')).toBeNull();

    await contextMenu(item('api'));
    await click(menuItem('派任务给它…'));
    await click(byText('新建任务派给它'));
    const form = host.querySelector('[aria-label="新建任务"]');
    expect(form.querySelector('input[type="radio"][value="assign"]').checked).toBe(true);
    expect(form.querySelector('select[aria-label="指派给会话"]').value).toBe('mA::api');
  });

  test('看板请求被拒（task_error / 万一回了 pty_error）不关终端标签', async () => {
    await boot();
    await click(item('train'));
    expect(openTerminals()).toHaveLength(1);
    await act(async () => {
      ws().emit({ type: 'task_error', requestId: 'tr-x', error: { code: 'denied', message: '无权' } });
      ws().emit({ type: 'pty_error', action: 'set_task_worker', machineId: 'mA', sessionId: 'train', error: '无权访问该会话' });
    });
    expect(openTerminals()).toHaveLength(1);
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
