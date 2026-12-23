// 任务看板纯逻辑（src/tasks.js）的单测。任务对象照三方契约的真实形状写全字段（摘要 = 去掉 events、保留 lastEvent）。

import { describe, test, expect } from 'vitest';
import {
  EMPTY_TASK_STATE, applyTaskMessage, mergeTask, groupTasksByColumn, compareTasks, filterTasks, filterOptions,
  sessionTaskIds, isTaskWorker, isWaitingForWorker, canMoveTask, actorLabel, eventSummary, formatSince,
  formatEventTime, taskErrorText, topCandidate, orderCandidates, assignableSessions, buildCreatePayload,
  TASK_REQUEST_TYPES, moveTargets, requirementsText, reviewerChoice, editFormFromTask, buildEditPatch,
} from '../src/tasks.js';

const T0 = 1_764_000_000_000;

/** 契约第 1 节的任务摘要，全字段。 */
function summary(over = {}) {
  return {
    id: 'T-1', owner: 'alice', title: '修登录页', body: '登录页在 Safari 上白屏', status: 'todo', priority: 'P2',
    createdBy: { user: 'alice' }, assignee: null, reviewer: 'human', requirements: {}, auto: false,
    dispatch: null, result: null, version: 1, createdAt: T0, updatedAt: T0, claimedAt: null, doneAt: null, statusSince: T0,
    lastEvent: { at: T0, actor: 'alice', kind: 'created' },
    ...over,
  };
}
const assignee = (machineId, sessionId, agent = 'claude') => ({ machineId, sessionId, agent, conversationId: 'c-1' });

describe('归并 relay 消息', () => {
  test('tasks 全量：loaded 变真、带 workers；同版本的摘要不冲掉已拿到的完整事件', () => {
    const events = [{ at: T0, actor: 'alice', kind: 'created' }];
    let s = applyTaskMessage(EMPTY_TASK_STATE, { type: 'task', task: { ...summary(), events } });
    expect(s.loaded).toBe(false);
    s = applyTaskMessage(s, { type: 'tasks', tasks: [summary(), summary({ id: 'T-2' })], workers: [{ machineId: 'mA', sessionId: 'w' }] });
    expect(s.loaded).toBe(true);
    expect(Object.keys(s.tasks).sort()).toEqual(['T-1', 'T-2']);
    expect(s.tasks['T-1'].events).toEqual(events);
    expect(s.workers).toEqual([{ machineId: 'mA', sessionId: 'w' }]);
  });

  test('task：新版本覆盖、旧版本（迟到的 get_task 回执）不覆盖、删除标记摘掉', () => {
    let s = applyTaskMessage(EMPTY_TASK_STATE, { type: 'tasks', tasks: [summary({ version: 3, status: 'in_progress' })], workers: [] });
    const before = s;
    s = applyTaskMessage(s, { type: 'task', task: summary({ version: 2, status: 'todo' }) });
    expect(s).toBe(before);
    s = applyTaskMessage(s, { type: 'task', task: summary({ version: 4, status: 'in_review' }) });
    expect(s.tasks['T-1'].status).toBe('in_review');
    s = applyTaskMessage(s, { type: 'task', taskId: 'T-1', deleted: true });
    expect(s.tasks).toEqual({});
    expect(applyTaskMessage(s, { type: 'task', taskId: 'T-9', deleted: true })).toBe(s);
  });

  test('task_workers 换掉接活标记；task_error 附带的最新 task 归并进来；不认识的消息原样返回', () => {
    let s = applyTaskMessage(EMPTY_TASK_STATE, { type: 'tasks', tasks: [summary()], workers: [] });
    s = applyTaskMessage(s, { type: 'task_workers', workers: [{ machineId: 'mA', sessionId: 'x' }] });
    expect(isTaskWorker(s.workers, 'mA', 'x')).toBe(true);
    expect(isTaskWorker(s.workers, 'mB', 'x')).toBe(false);
    s = applyTaskMessage(s, { type: 'task_error', requestId: 'r1', error: { code: 'conflict', message: 'x' }, task: summary({ version: 5, status: 'done' }) });
    expect(s.tasks['T-1'].status).toBe('done');
    expect(applyTaskMessage(s, { type: 'pty_data' })).toBe(s);
    expect(applyTaskMessage(s, { type: 'task_error', error: { code: 'bad_request' } })).toBe(s);
  });

  test('mergeTask：摘要不冲掉已有事件，并记下事件属于哪个版本；拿到全量后以全量为准', () => {
    const events = [{ at: T0, actor: 'alice', kind: 'created' }];
    let t = mergeTask({ ...summary({ version: 1 }), events }, summary({ version: 2 }));
    expect(t).toMatchObject({ version: 2, events, eventsVersion: 1 });
    t = mergeTask(t, summary({ version: 4 }));
    expect(t).toMatchObject({ version: 4, events, eventsVersion: 1 });
    const full = { ...summary({ version: 4 }), events: [...events, { at: T0 + 1, actor: 'alice', kind: 'note' }] };
    expect(mergeTask(t, full)).toBe(full);
    expect(mergeTask(full, summary({ version: 4 })).eventsVersion).toBe(4);
  });
});

describe('分列与排序', () => {
  test('四列 + 已取消单独一组；先按优先级、再按更新时间（新的在前）', () => {
    const list = [
      summary({ id: 'T-1', priority: 'P2', updatedAt: T0 + 10 }),
      summary({ id: 'T-2', priority: 'P0', updatedAt: T0 }),
      summary({ id: 'T-3', priority: 'P2', updatedAt: T0 + 20 }),
      summary({ id: 'T-4', status: 'canceled' }),
      summary({ id: 'T-5', status: 'in_review' }),
    ];
    const g = groupTasksByColumn(list);
    expect(g.todo.map(t => t.id)).toEqual(['T-2', 'T-3', 'T-1']);
    expect(g.canceled.map(t => t.id)).toEqual(['T-4']);
    expect(g.in_review.map(t => t.id)).toEqual(['T-5']);
    expect(g.done).toEqual([]);
    expect(compareTasks(summary({ id: 'T-2' }), summary({ id: 'T-10' }))).toBeLessThan(0);
  });
});

describe('过滤', () => {
  const list = [
    summary({ id: 'T-1', owner: 'alice', assignee: assignee('mA', 'api') }),
    summary({ id: 'T-2', owner: 'bob', assignee: assignee('mB', 'x', 'codex') }),
    summary({ id: 'T-3', owner: 'alice', requirements: { machine: 'mB', agent: 'opencode' } }),
  ];
  test('按机器 / agent（认领者或要求里的）/ 我的', () => {
    expect(filterTasks(list, { machineId: 'mB' }).map(t => t.id)).toEqual(['T-2', 'T-3']);
    expect(filterTasks(list, { agent: 'codex' }).map(t => t.id)).toEqual(['T-2']);
    expect(filterTasks(list, { mine: true, username: 'alice' }).map(t => t.id)).toEqual(['T-1', 'T-3']);
    expect(filterTasks(list, {}).length).toBe(3);
    expect(filterOptions(list)).toEqual({ machines: ['mA', 'mB'], agents: ['claude', 'codex', 'opencode'] });
  });
});

describe('会话 → 正在做的任务号', () => {
  test('只算进行中且认领者是它的；同一会话几个按看板顺序', () => {
    const m = sessionTaskIds([
      summary({ id: 'T-1', status: 'in_progress', assignee: assignee('mA', 'api'), priority: 'P2' }),
      summary({ id: 'T-2', status: 'in_progress', assignee: assignee('mA', 'api'), priority: 'P0' }),
      summary({ id: 'T-3', status: 'in_review', assignee: assignee('mA', 'train') }),
      summary({ id: 'T-4', status: 'todo', assignee: assignee('mB', 'x') }),
    ]);
    expect([...m.entries()]).toEqual([['mA::api', ['T-2', 'T-1']]]);
  });
});

describe('人能做的状态迁移（设计 2.2 节）', () => {
  test('拖列合法性', () => {
    const t = (status) => summary({ status });
    expect(canMoveTask(t('todo'), 'in_progress')).toBe(false);   // 开始做要靠指派 / 认领
    expect(canMoveTask(t('todo'), 'done')).toBe(false);
    expect(canMoveTask(t('todo'), 'canceled')).toBe(true);
    expect(canMoveTask(t('in_progress'), 'todo')).toBe(true);
    expect(canMoveTask(t('in_progress'), 'done')).toBe(true);
    expect(canMoveTask(t('in_progress'), 'in_review')).toBe(false); // 提交审核是认领者的事
    expect(canMoveTask(t('in_review'), 'done')).toBe(true);
    expect(canMoveTask(t('in_review'), 'in_progress')).toBe(true);
    expect(canMoveTask(t('in_review'), 'todo')).toBe(false);
    expect(canMoveTask(t('done'), 'todo')).toBe(true);
    expect(canMoveTask(t('canceled'), 'todo')).toBe(true);
    expect(canMoveTask(t('done'), 'canceled')).toBe(false);
    expect(canMoveTask(t('todo'), 'todo')).toBe(false);
    expect(canMoveTask(null, 'todo')).toBe(false);
  });
});

describe('显示文字', () => {
  test('actor：人原样，agent 只留「机器短名/会话」', () => {
    expect(actorLabel('alice')).toBe('alice');
    expect(actorLabel('alice@laptop-a.tail.ts.net/api-server')).toBe('laptop-a/api-server');
    expect(eventSummary({ at: T0, actor: 'alice@mA/api', kind: 'report', text: '做完了\n细节……' })).toBe('mA/api 汇报：做完了');
    expect(eventSummary({ at: T0, actor: 'alice', kind: 'created' })).toBe('alice 创建');
  });
  test('待了多久、事件时刻', () => {
    expect(formatSince(T0, T0 + 30_000)).toBe('刚刚');
    expect(formatSince(T0, T0 + 12 * 60_000)).toBe('12 分钟');
    expect(formatSince(T0, T0 + 3 * 3600_000)).toBe('3 小时');
    expect(formatSince(T0, T0 + 50 * 3600_000)).toBe('2 天');
    expect(formatSince(null)).toBe('');
    const d = new Date(2026, 10, 25, 9, 5).getTime();
    expect(formatEventTime(d, d + 1000)).toBe('09:05');
    expect(formatEventTime(d, d + 3 * 86400_000)).toBe('11/25 09:05');
  });
  test('错误人话', () => {
    expect(taskErrorText({ code: 'bad_transition', message: 'in_review → todo' })).toBe('当前状态不能这样改（in_review → todo）');
    expect(taskErrorText({ code: 'busy' })).toBe('对方正忙');
    expect(taskErrorText({ code: 'weird', message: '别的原因' })).toBe('别的原因');
    expect(taskErrorText(undefined)).toBe('未知错误');
  });
  test('等空闲 worker：auto、Todo、没人接', () => {
    expect(isWaitingForWorker(summary({ auto: true }))).toBe(true);
    expect(isWaitingForWorker(summary({ auto: true, assignee: assignee('mA', 'w') }))).toBe(false);
    expect(isWaitingForWorker(summary({ auto: false }))).toBe(false);
  });
});

describe('推荐、派活目标、新建表单', () => {
  test('候选：blockers 非空的排最后，第一名取没被挡住的', () => {
    const c = [
      { machineId: 'mA', sessionId: 'x', score: 90, reasons: [], blockers: ['正在做 T-3'] },
      { machineId: 'mB', sessionId: 'y', score: 60, reasons: ['idle 12 分钟'], blockers: [] },
    ];
    expect(topCandidate(c).sessionId).toBe('y');
    expect(orderCandidates(c).map(x => x.sessionId)).toEqual(['y', 'x']);
    expect(topCandidate([{ ...c[0] }])).toBeNull();
  });

  test('能派的会话：不是 shell、不是共享进来的', () => {
    const ok = assignableSessions([
      { machineId: 'mA', sessionId: 'a', agent: 'claude', tool: 'claude' },
      { machineId: 'mA', sessionId: 'b', agent: 'shell', tool: 'bash' },
      { machineId: 'mA', sessionId: 'c', agent: 'codex', tool: 'codex', sharedBy: 'bob' },
    ]);
    expect(ok.map(s => s.sessionId)).toEqual(['a']);
  });

  test('create_task 字段：需要我审 → reviewer:"human"；指派 / 自动派 / 先不派；空的要求不发', () => {
    expect(buildCreatePayload({ title: '  标题 ', body: '', priority: 'P1', needReview: true, dispatch: 'none' }))
      .toEqual({ title: '标题', priority: 'P1', reviewer: 'human', assign: null });
    expect(buildCreatePayload({ title: 't', body: '正文', needReview: false, dispatch: 'auto', cwd: ' /w/api ', agent: 'codex' }))
      .toEqual({ title: 't', body: '正文', priority: 'P2', reviewer: null, assign: 'auto', requirements: { cwd: '/w/api', agent: 'codex' } });
    expect(buildCreatePayload({ title: 't', needReview: true, dispatch: 'assign', target: { machineId: 'mA', sessionId: 'api', cwd: '/x' } }).assign)
      .toEqual({ machineId: 'mA', sessionId: 'api' });
  });

  test('看板请求类型登记全（pty_error 防误关终端要用）', () => {
    for (const t of ['list_tasks', 'get_task', 'create_task', 'update_task', 'assign_task', 'review_task', 'set_task_worker', 'suggest_task', 'suggest_machines']) {
      expect(TASK_REQUEST_TYPES.has(t)).toBe(true);
    }
  });
});

describe('移到哪列、要求一行字', () => {
  test('moveTargets 按看板列序列出人能做的迁移（取消不是列）', () => {
    expect(moveTargets(summary({ status: 'todo' })).map(c => c.status)).toEqual([]);
    expect(moveTargets(summary({ status: 'in_progress' })).map(c => c.status)).toEqual(['todo', 'done']);
    expect(moveTargets(summary({ status: 'in_review' })).map(c => c.status)).toEqual(['in_progress', 'done']);
    expect(moveTargets(summary({ status: 'done' })).map(c => c.status)).toEqual(['todo']);
    expect(moveTargets(summary({ status: 'canceled' })).map(c => c.status)).toEqual(['todo']);
  });

  test('requirementsText：机器短名 · agent · cwd · GPU', () => {
    expect(requirementsText(null)).toBe('');
    expect(requirementsText({})).toBe('');
    expect(requirementsText({ machine: 'laptop-a.tailnet-example.ts.net', agent: 'codex', cwd: '/w/api', gpu: { minFreeMB: 20480 } }))
      .toBe('开发机 laptop-a · codex · /w/api · GPU 空闲 ≥ 20GB');
  });
});

describe('编辑表单 → update_task', () => {
  const sessionReviewer = { machineId: 'mA', sessionId: 'api' };

  test('reviewer 的三种选项', () => {
    expect(reviewerChoice(summary({ reviewer: 'human' }))).toBe('human');
    expect(reviewerChoice(summary({ reviewer: null }))).toBe('none');
    expect(reviewerChoice(summary({ reviewer: sessionReviewer }))).toBe('session');
  });

  test('初值来自任务；缺省优先级 P2、空正文', () => {
    expect(editFormFromTask(summary({ body: null, priority: undefined, reviewer: null })))
      .toEqual({ title: '修登录页', body: '', priority: 'P2', reviewer: 'none', note: '' });
  });

  test('没改就是空对象；空白备注不算改', () => {
    const t = summary();
    expect(buildEditPatch(t, { ...editFormFromTask(t), note: '   ' })).toEqual({});
    expect(buildEditPatch(t, { ...editFormFromTask(t), body: '  登录页在 Safari 上白屏\n' })).toEqual({});
  });

  test('只带改了的字段，文字去首尾空白；清空正文发空串', () => {
    const t = summary();
    expect(buildEditPatch(t, { title: ' 修白屏 ', body: '', priority: 'P0', reviewer: 'none', note: ' 催 ' }))
      .toEqual({ title: '修白屏', body: '', priority: 'P0', reviewer: null, note: '催' });
    expect(buildEditPatch(summary({ reviewer: null }), { ...editFormFromTask(summary({ reviewer: null })), reviewer: 'human' }))
      .toEqual({ reviewer: 'human' });
  });

  test('标题清空不发（表单拦着不让交）；会话审核人保持原样时不发 reviewer', () => {
    const t = summary({ reviewer: sessionReviewer });
    expect(buildEditPatch(t, { ...editFormFromTask(t), title: '   ' })).toEqual({});
    expect(buildEditPatch(t, { ...editFormFromTask(t), priority: 'P3' })).toEqual({ priority: 'P3' });
    expect(buildEditPatch(t, { ...editFormFromTask(t), reviewer: 'none' })).toEqual({ reviewer: null });
  });
});
