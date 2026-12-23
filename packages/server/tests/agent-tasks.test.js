// packages/server/tests/agent-tasks.test.js
// 任务看板 relay 侧的协议、权限、并发、派活、review 流程、重启重发（docs/agent-tasks.md 7.1 节里不需要 zmx 的那些）。
// 真 relay（真 http + ws、临时数据目录里的真 tasks.jsonl、真 sql.js 库）；开发机由测试按 machine 协议扮演，
// 浏览器是带 JWT 的真 WS 连接（tests/helpers/task-relay.js）。经真 daemon / CLI / 私有 zmx 的端到端用例在根目录 tests/。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startTaskRelay, waitFor, sleep, S, to } = require('./helpers/task-relay.js');

let h;

before(async () => {
  h = await startTaskRelay({
    users: [['admin', 'admin-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']],
    machines: ['mA', 'mB', 'mBob', 'mOld', 'mC'],
  });
  for (const id of ['a1', 'a2', 'a3', 'sh']) h.owners.setOwner('mA', id, 'alice');
  h.owners.setOwner('mB', 'a9', 'alice');
  h.owners.setOwner('mBob', 'b1', 'bob');
  h.owners.setOwner('mOld', 'o1', 'alice');
  for (const id of ['c1', 'c2']) h.owners.setOwner('mC', id, 'alice');
});

after(async () => { await h.stop(); });

const A = () => [S('a1'), S('a2'), S('a3'), S('sh', { agent: 'shell', tool: 'zsh', phase: 'unknown' })];
const store = () => h.relay._tasks.store;
const kinds = (id) => store().get(id).events.map((e) => e.kind);

test('源码约束：每个 agent_task_* 在 AGENT_POLICY；每个看板浏览器类型在 BROWSER_POLICY；浏览器出口仍只有 _sendTo', () => {
  const { AGENT_POLICY } = require('../agent-messaging.js');
  const { BROWSER_POLICY } = require('../relay.js');
  const { BROWSER_TYPES } = require('../agent-tasks.js');
  for (const t of ['agent_task_list', 'agent_task_get', 'agent_task_create', 'agent_task_claim', 'agent_task_update',
    'agent_task_review', 'agent_task_suggest', 'agent_task_worker', 'agent_suggest_target']) {
    assert.ok(Object.hasOwn(AGENT_POLICY, t), `${t} 没在 AGENT_POLICY 登记`);
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'agent-tasks.js'), 'utf8');
  for (const m of src.matchAll(/case '(agent_[a-z_]+)'/g)) assert.ok(Object.hasOwn(AGENT_POLICY, m[1]), `${m[1]} 有处理但没登记`);
  for (const t of BROWSER_TYPES) assert.ok(Object.hasOwn(BROWSER_POLICY, t), `${t} 没在 BROWSER_POLICY 登记`);
  for (const t of BROWSER_TYPES) assert.ok(BROWSER_POLICY[t].taskBoard, `${t} 应标 taskBoard（被拒回 task_error）`);
  const relaySrc = fs.readFileSync(path.join(__dirname, '..', 'relay.js'), 'utf8');
  const sendCalls = relaySrc.split('\n').filter((l) => l.includes('browser.ws.send('));
  assert.equal(sendCalls.length, 2);
  const sendToBody = relaySrc.slice(relaySrc.indexOf('  _sendTo(browser'), relaySrc.indexOf('  /** @param only'));
  for (const l of sendCalls) assert.ok(sendToBody.includes(l.trim()), `出现在 _sendTo 之外: ${l}`);
  for (const f of ['agent-tasks.js', 'task-store.js', 'placement.js', 'agent-identity.js']) {
    assert.ok(!fs.readFileSync(path.join(__dirname, '..', f), 'utf8').includes('.ws.send('), `${f} 不直接写 socket`);
  }
});

test('建任务 / 列表 / 详情：归属 = 代理身份；别人的任务与不存在的任务号回逐字一致的 not_found；relay_hello 带 tasks/1', async () => {
  const mA = await h.machine('mA', A());
  const mBob = await h.machine('mBob', [S('b1')]);
  try {
    assert.ok(mA.msgs.some((m) => m.type === 'relay_hello' && m.capabilities.includes('tasks/1') && m.capabilities.includes('messaging/1')));
    const c = await mA.call('a1', 'agent_task_create', { title: '跑通 GRPO', body: '在 L20 上', priority: 'P1', requirements: { cwd: '/w/rover', gpu: { minFreeMB: 20000 } } });
    const t = c.result.task;
    assert.equal(t.owner, 'alice');
    assert.deepEqual(t.createdBy, { user: 'alice', ref: to('mA', 'a1') });
    assert.equal(t.reviewer, null, 'agent 建的任务默认不需要 review');
    assert.equal(t.status, 'todo');
    assert.deepEqual(t.requirements, { cwd: '/w/rover', gpu: { minFreeMB: 20000 } });
    assert.deepEqual(t.events.map((e) => [e.actor, e.kind]), [['alice@mA/a1', 'created']]);
    assert.deepEqual(t.lastEvent, t.events[0]);

    const ls = await mA.call('a2', 'agent_task_list', { filter: { query: 'grpo' } });
    assert.deepEqual(ls.result.tasks.map((x) => x.id), [t.id]);
    assert.equal(ls.result.tasks[0].events, undefined, '列表是摘要');
    const got = await mA.call('a2', 'agent_task_get', { id: t.id });
    assert.equal(got.result.task.body, '在 L20 上');

    const theirs = await mBob.call('b1', 'agent_task_get', { id: t.id });
    const none = await mBob.call('b1', 'agent_task_get', { id: 'T-99999' });
    assert.deepEqual(theirs.error, none.error);
    assert.equal(theirs.error.code, 'not_found');
    assert.deepEqual((await mBob.call('b1', 'agent_task_list', {})).result.tasks, []);
    assert.equal((await mA.call('a1', 'agent_task_create', { title: '' })).error.code, 'bad_request');
    assert.equal((await mA.call('a1', 'agent_task_create', { title: 'x'.repeat(201) })).error.code, 'bad_request');
    assert.equal((await mA.call('a1', 'agent_task_create', { title: 'x', requirements: { agent: 'vim' } })).error.code, 'bad_request');
  } finally { h.closeAll(); }
});

test('指派给 bob 共享给 alice 的会话：assignee_not_owner，且不留半个任务；不可达的会话 not_found；旧 daemon unsupported_daemon', async () => {
  const mB = await h.machine('mB', [S('a9')]);
  await h.machine('mBob', [S('b1')]);
  await h.machine('mOld', [S('o1')], { capabilities: [] });
  h.owners.addShare('mBob', 'b1', 'alice');
  try {
    const before = store().size();
    const r = await mB.call('a9', 'agent_task_create', { title: '派给共享会话', assignTo: to('mBob', 'b1') });
    assert.equal(r.error.code, 'assignee_not_owner');
    assert.equal(store().size(), before, '整条失败');
    h.owners.removeShare('mBob', 'b1', 'alice');
    assert.equal((await mB.call('a9', 'agent_task_create', { title: 'x', assignTo: to('mBob', 'b1') })).error.code, 'not_found');
    assert.equal((await mB.call('a9', 'agent_task_create', { title: 'x', assignTo: to('mOld', 'o1') })).error.code, 'unsupported_daemon');
    assert.equal(store().size(), before);
  } finally { h.owners.removeShare('mBob', 'b1', 'alice'); h.closeAll(); }
});

test('agent_spawn validates the supplied name on the relay and never sends a launch to a spawn/1 daemon', async () => {
  const machine = await h.machine('mA', A(), { capabilities: ['messaging/1', 'tasks/1', 'spawn/1'] });
  try {
    const { result } = await machine.call('a1', 'agent_task_create', { title: 'Check login' });
    const taskId = result.task.id;
    for (const name of [undefined, false, ' . : -- ']) {
      const rejected = await machine.call('a1', 'agent_spawn', { taskId, name });
      assert.equal(rejected.error.code, 'bad_request');
      assert.match(rejected.error.message, /name|名字|名称/i);
    }
    const valid = await machine.call('a1', 'agent_spawn', { taskId, name: 'Check login' });
    assert.equal(valid.error.code, 'no_target');
    assert.ok(!machine.msgs.some(m => m.type === 'launch_worker'));
  } finally { h.closeAll(); }
});

test('a task creator still in the task ledger reserves its old address', async () => {
  const name = 'Review-notes';
  const machine = await h.machine('mOld', [S(name)]);
  try {
    h.owners.setOwner('mOld', name, 'alice');
    const task = await machine.call(name, 'agent_task_create', { title: 'Review the guide' });
    assert.equal(task.result.task.createdBy.ref.sessionId, name);
    await machine.sessions([]);
    h.owners.removeOwner('mOld', name);
    assert.equal(h.relay._workerSpawns.availableName('mOld', name), name + '-2');
  } finally { h.closeAll(); }
});

test('并发认领：两条 claim 在同一 tick 到达，恰好一个成功，另一个 conflict 且带赢家；version 只加 1', async () => {
  const mA = await h.machine('mA', A());
  try {
    const t = (await mA.call('a3', 'agent_task_create', { title: '抢' })).result.task;
    mA.send(JSON.stringify({ type: 'agent_task_claim', requestId: 'c-1', fromSessionId: 'a1', id: t.id }));
    mA.send(JSON.stringify({ type: 'agent_task_claim', requestId: 'c-2', fromSessionId: 'a2', id: t.id }));
    const r1 = await waitFor(() => mA.msgs.find((m) => m.requestId === 'c-1'), 'c-1');
    const r2 = await waitFor(() => mA.msgs.find((m) => m.requestId === 'c-2'), 'c-2');
    assert.ok(r1.result, JSON.stringify(r1));
    assert.equal(r1.result.task.status, 'in_progress');
    assert.equal(r2.error.code, 'conflict');
    assert.equal(r2.error.status, 'in_progress');
    assert.deepEqual({ machineId: r2.error.assignee.machineId, sessionId: r2.error.assignee.sessionId }, to('mA', 'a1'));
    assert.equal(r2.error.version, 2);
    assert.equal(store().get(t.id).version, 2);

    // a1 已有 in_progress：claim --next 默认 busy，allowMultiple 放开
    const t2 = (await mA.call('a3', 'agent_task_create', { title: '下一个', priority: 'P0' })).result.task;
    const busy = await mA.call('a1', 'agent_task_claim', { next: true });
    assert.equal(busy.error.code, 'busy');
    assert.deepEqual(busy.error.tasks, [t.id]);
    const multi = await mA.call('a1', 'agent_task_claim', { next: true, allowMultiple: true });
    assert.equal(multi.result.task.id, t2.id, '优先级最高的先领');
    for (const id of [t.id, t2.id]) await mA.call('a1', 'agent_task_update', { id, status: 'done', result: '清场' });
    const none = await mA.call('a2', 'agent_task_claim', { next: true, filter: { query: '不存在的关键字' } });
    assert.deepEqual(none.result, { task: null });
  } finally { h.closeAll(); }
});

test('浏览器拖列：旧 ifVersion → task_error(conflict) 附最新任务，任务不变；看板请求的错误从不回 pty_error', async () => {
  const mA = await h.machine('mA', A());
  const alice = await h.browser('alice');
  try {
    const t = (await mA.call('a3', 'agent_task_create', { title: '拖我' })).result.task;
    await mA.call('a3', 'agent_task_update', { id: t.id, note: '改一下，version 变 2' });
    const r = await alice.req('update_task', { taskId: t.id, ifVersion: 1, status: 'in_progress' });
    assert.equal(r.type, 'task_error');
    assert.equal(r.error.code, 'conflict');
    assert.equal(r.task.version, 2);
    assert.equal(store().get(t.id).status, 'todo');
    const noVersion = await alice.req('update_task', { taskId: t.id, status: 'canceled' });
    assert.equal(noVersion.error.code, 'bad_request');
    const ok = await alice.req('update_task', { taskId: t.id, ifVersion: 2, status: 'canceled', note: '不做了' });
    assert.equal(ok.type, 'task_result');
    assert.equal(ok.task.status, 'canceled');
    assert.ok(!alice.msgs.some((m) => m.type === 'pty_error'));
  } finally { h.closeAll(); }
});

test('派活：人指派 → 窗格收到带 taskId 的 msg_deliver（from=null、fromUser）；送达即 in_progress；显式回复记 report，不生成回给发送方的消息', async () => {
  const mA = await h.machine('mA', A());
  const alice = await h.browser('alice');
  try {
    const r = await alice.req('create_task', { title: '训练', body: '跑起来', priority: 'P1', reviewer: null, assign: to('mA', 'a1') });
    assert.equal(r.type, 'task_result', JSON.stringify(r));
    const t = r.task;
    assert.equal(t.status, 'todo');
    assert.deepEqual(t.events.map((e) => e.kind), ['created', 'assigned', 'dispatched']);
    assert.deepEqual(t.events.at(-1), { at: t.events.at(-1).at, actor: 'system', kind: 'dispatched', text: `assign 消息 ${t.dispatch.messageId} → mA/a1`, code: 'task_dispatched', params: { kind: 'assign', messageId: t.dispatch.messageId, target: 'mA/a1' } });
    const d = await mA.deliver((m) => m.taskId === t.id);
    assert.equal(d.messageId, t.dispatch.messageId);
    assert.equal(d.taskKind, 'assign');
    assert.equal(d.fromUser, 'alice');
    assert.equal(d.from, null);
    assert.equal(d.expectReply, true);
    assert.match(d.text, new RegExp(`^# ${t.id} 训练（P1）\\n\\n跑起来`));
    mA.receipt('msg_delivering', d.messageId, { sessionId: 'a1' });
    mA.receipt('msg_delivered', d.messageId, { sessionId: 'a1', via: 'zmx' });
    await waitFor(() => store().get(t.id).status === 'in_progress', '送达即进行中');
    const live = store().get(t.id);
    assert.equal(live.dispatch.delivered, true);
    assert.ok(live.claimedAt);
    assert.deepEqual(live.lastEvent ?? live.events.at(-1), live.events.at(-1));
    assert.equal(live.events.at(-1).kind, 'claimed');
    assert.equal(live.events.at(-1).actor, 'alice@mA/a1');
    assert.equal(live.events.at(-1).code, 'task_dispatch_delivered');
    // 浏览器收到了任务推送
    await waitFor(() => alice.msgs.find((m) => m.type === 'task' && m.task.id === t.id && m.task.status === 'in_progress'), '推送');

    const rep = await mA.call('a1', 'agent_send', { replyTo: d.messageId, text: '开始跑了' });
    assert.deepEqual(rep.result.messages, [{ id: null, to: null, status: 'reported', taskId: t.id, replyTo: d.messageId }]);
    const ev = store().get(t.id).events.at(-1);
    assert.deepEqual([ev.kind, ev.actor, ev.text], ['report', 'alice@mA/a1', '开始跑了']);
    assert.ok(!h.relay._agents.store.all().some((m) => m.replyTo === d.messageId), '没有生成回复消息');
    mA.receipt('msg_auto_reply', d.messageId, { sessionId: 'a1', text: '自动的' });
    await sleep(50);
    assert.equal(store().get(t.id).events.filter((e) => e.kind === 'report').length, 1, '显式回复之后的自动回复丢弃');
    await mA.call('a1', 'agent_task_update', { id: t.id, status: 'done', result: '跑通' });
  } finally { h.closeAll(); }
});

test('Stop 自动回复成为 report 事件；agent 指派时 from 是它的会话', async () => {
  const mA = await h.machine('mA', A());
  try {
    const t = (await mA.call('a3', 'agent_task_create', { title: '自动回复', assignTo: to('mA', 'a2') })).result.task;
    const d = await mA.deliver((m) => m.taskId === t.id);
    assert.deepEqual(d.from, to('mA', 'a3'));
    assert.equal(d.fromUser, undefined);
    mA.receipt('msg_delivered', d.messageId, { sessionId: 'a2', via: 'zmx' });
    await waitFor(() => store().get(t.id).status === 'in_progress', '进行中');
    mA.receipt('msg_auto_reply', d.messageId, { sessionId: 'a2', text: '我看完了任务' });
    await waitFor(() => store().get(t.id).events.some((e) => e.kind === 'report'), 'report');
    assert.equal(store().get(t.id).events.at(-1).text, '（自动回复）我看完了任务');
    await mA.call('a2', 'agent_task_update', { id: t.id, status: 'todo', note: '释放' });
    assert.equal(store().get(t.id).assignee, null);
  } finally { h.closeAll(); }
});

test('派活目标是 shell 会话：dispatch_failed(not_agent)，回 todo、assignee 清空，开发机收不到任何 msg_deliver', async () => {
  const mA = await h.machine('mA', A());
  try {
    const r = await mA.call('a1', 'agent_task_create', { title: '派给 zsh', assignTo: to('mA', 'sh') });
    const t = store().get(r.result.task.id);
    assert.equal(t.status, 'todo');
    assert.equal(t.assignee, null);
    assert.equal(t.dispatch, null);
    assert.equal(t.events.at(-1).kind, 'dispatch_failed');
    assert.match(t.events.at(-1).text, /not_agent/);
    await sleep(30);
    assert.ok(!mA.msgs.some((m) => m.type === 'msg_deliver' && m.taskId === t.id));
    await mA.call('a1', 'agent_task_update', { id: t.id, status: 'canceled' });
  } finally { h.closeAll(); }
});

test('review 流程：in_review → 打回（认领者收到 kind=changes）→ 再提交 → 通过；认领者自己 approve → bad_transition', async () => {
  const mA = await h.machine('mA', A());
  try {
    const t = (await mA.call('a3', 'agent_task_create', { title: '要审的' })).result.task;
    await mA.call('a1', 'agent_task_claim', { id: t.id });
    const sub = await mA.call('a1', 'agent_task_update', { id: t.id, status: 'in_review', reviewer: to('mA', 'a2'), result: '初版' });
    assert.equal(sub.result.task.status, 'in_review');
    const rv = await mA.deliver((m) => m.taskId === t.id && m.taskKind === 'review');
    assert.equal(rv.sessionId, 'a2');
    assert.match(rv.text, /结论：初版/);
    mA.receipt('msg_delivered', rv.messageId, { sessionId: 'a2', via: 'zmx' });

    const self = await mA.call('a1', 'agent_task_review', { id: t.id, verdict: 'approve' });
    assert.equal(self.error.code, 'bad_transition');
    const stranger = await mA.call('a3', 'agent_task_review', { id: t.id, verdict: 'approve' });
    assert.equal(stranger.error.code, 'bad_transition');
    const selfReview = await mA.call('a1', 'agent_task_update', { id: t.id, reviewer: to('mA', 'a1') });
    assert.equal(selfReview.error.code, 'bad_transition');

    const ch = await mA.call('a2', 'agent_task_review', { id: t.id, verdict: 'changes', note: '测试没覆盖并发' });
    assert.equal(ch.result.task.status, 'in_progress');
    const back = await mA.deliver((m) => m.taskId === t.id && m.taskKind === 'changes');
    assert.equal(back.sessionId, 'a1');
    assert.deepEqual(back.from, to('mA', 'a2'));
    assert.match(back.text, /review 意见：测试没覆盖并发/);

    const done = await mA.call('a1', 'agent_task_update', { id: t.id, status: 'done' });
    assert.equal(done.error.code, 'bad_transition', '有 reviewer 时认领者不能直接 done');
    await mA.call('a1', 'agent_task_update', { id: t.id, status: 'in_review', note: '补了测试' });
    const ok = await mA.call('a2', 'agent_task_review', { id: t.id, verdict: 'approve', note: 'LGTM' });
    assert.equal(ok.result.task.status, 'done');
    assert.deepEqual(kinds(t.id).filter((k) => !['dispatched', 'claimed', 'note'].includes(k)),
      ['created', 'review_requested', 'changes_requested', 'review_requested', 'approved']);
  } finally { h.closeAll(); }
});

test('wait：tasks + until=task_done 在任务完成时返回；list_sessions 的 sessions[].task 与 machines[].load/agents（只给声明 tasks/1 的 daemon）', async () => {
  const mA = await h.machine('mA', A());
  try {
    const t = (await mA.call('a3', 'agent_task_create', { title: '等它' })).result.task;
    await mA.call('a1', 'agent_task_claim', { id: t.id });
    const ls = await mA.call('a3', 'agent_list_sessions', { filter: {} });
    assert.equal(ls.result.sessions.find((s) => s.sessionId === 'a1').task, t.id);
    assert.equal(ls.result.sessions.find((s) => s.sessionId === 'a2').task, null);
    const mAInfo = ls.result.machines.find((m) => m.machineId === 'mA');
    assert.equal(mAInfo.tasks, true);
    assert.equal(mAInfo.load.agentSessions, 3, 'shell 会话不算 agent 会话');
    assert.equal(mAInfo.load.idle, 3);
    assert.equal(mAInfo.agents, null, '还没上报 machine_stats');

    // 现行 daemon（messaging/1 + stats/1，没声明 tasks/1）拿到的 ls 与改动前逐字一致：没有新字段
    const mB = await h.machine('mB', [S('a9')], { capabilities: ['messaging/1', 'stats/1'] });
    const plain = await mB.call('a9', 'agent_list_sessions', { filter: {} });
    for (const m of plain.result.machines) assert.deepEqual(Object.keys(m), ['machineId', 'online', 'messaging']);
    assert.ok(plain.result.sessions.length && plain.result.sessions.every((x) => !('task' in x)));

    const timeout = await mA.call('a3', 'agent_wait', { tasks: [t.id], until: 'task_done', timeoutMs: 50 });
    assert.equal(timeout.result.status, 'timeout');
    assert.equal(timeout.result.tasks[0].id, t.id);
    assert.equal((await mA.call('a3', 'agent_wait', { until: 'task_done', timeoutMs: 50 })).error.code, 'bad_request');

    mA.send(JSON.stringify({ type: 'agent_wait', requestId: 'w-task', fromSessionId: 'a3', tasks: [t.id], until: 'task_done', timeoutMs: 5000 }));
    await waitFor(() => h.relay._agents._waits.has('w-task'), '挂起');
    await mA.call('a1', 'agent_task_update', { id: t.id, note: '还在跑' });
    await sleep(30);
    assert.ok(h.relay._agents._waits.has('w-task'), 'note 不算完成');
    await mA.call('a1', 'agent_task_update', { id: t.id, status: 'done', result: '好了' });
    const w = await waitFor(() => mA.msgs.find((m) => m.requestId === 'w-task'), 'wait 返回');
    assert.equal(w.result.status, 'task_done');
    assert.equal(w.result.task.result, '好了');

    const changed = await mA.call('a3', 'agent_wait', { tasks: ['T-99999'], until: 'task_changed', timeoutMs: 50 });
    assert.deepEqual(changed.result, { status: 'failed', task: { id: 'T-99999', status: 'not_found' } });
  } finally { h.closeAll(); }
});

test('限流：每个会话每小时最多建 30 个任务', async () => {
  const mC = await h.machine('mC', [S('c1'), S('c2')]);
  try {
    for (let i = 0; i < 30; i++) assert.ok((await mC.call('c2', 'agent_task_create', { title: `#${i}` })).result, `第 ${i + 1} 个`);
    assert.equal((await mC.call('c2', 'agent_task_create', { title: '#31' })).error.code, 'rate_limited');
    for (const t of store().all().filter((x) => x.createdBy.ref?.sessionId === 'c2')) {
      await mC.call('c2', 'agent_task_update', { id: t.id, status: 'canceled' });
    }
  } finally { h.closeAll(); }
});

test('relay 重启：任务从 tasks.jsonl 恢复（末行写了一半也照常启动）；未送达的派活用同一 messageId 重发，送达后转进行中', async () => {
  let mC = await h.machine('mC', [S('c1'), S('c2')]);
  const alice = await h.browser('alice');
  const r = await alice.req('create_task', { title: '重启前派的', assign: to('mC', 'c1') });
  const t = r.task;
  const first = await mC.deliver((m) => m.taskId === t.id);
  const before = store().get(t.id);
  assert.equal(before.dispatch.delivered, false);
  // 模拟断电：往日志末尾写半行
  fs.appendFileSync(path.join(h.dataDir, 'tasks.jsonl'), '{"op":"upd","id":"T-1","set":{"tit');
  await h.restart();
  const restored = store().get(t.id);
  assert.deepEqual(restored, before, '整条恢复');
  assert.equal(h.relay._agents.store.get(first.messageId), null, '消息只存内存，随重启丢了');
  mC = await h.machine('mC', [S('c1'), S('c2')]);
  const again = await mC.deliver((m) => m.taskId === t.id, '重启后重发');
  assert.equal(again.messageId, first.messageId, '同一个 messageId（daemon 粘过的只补回执）');
  assert.equal(again.text, first.text);
  assert.equal(again.fromUser, 'alice');
  // daemon 认出粘过的 id，直接补 delivered 回执
  mC.receipt('msg_delivered', again.messageId, { sessionId: 'c1', via: 'zmx' });
  await waitFor(() => store().get(t.id).status === 'in_progress', '送达');
  assert.equal(store().get(t.id).events.filter((e) => e.kind === 'dispatched').length, 1, '重发不重复记 dispatched');
  // 机器再重连一次（relay 没重启）：已送达的不再发
  mC.terminate();
  await waitFor(() => !h.relay.machines.has('mC'), '断线');
  mC = await h.machine('mC', [S('c1'), S('c2')]);
  await sleep(50);
  assert.ok(!mC.msgs.some((m) => m.type === 'msg_deliver' && m.taskId === t.id));
  await mC.call('c1', 'agent_task_update', { id: t.id, status: 'done' });
  h.closeAll();
});

test('任务进展推送（msg-push/1）：别人汇报 / 完成时粘回建任务的会话；自己触发的不发；它挂着 wait 拿到了就不再粘；进展通知不能回复、自动回复不记汇报', async () => {
  const caps = ['messaging/1', 'tasks/1', 'msg-push/1', 'stats/1'];
  const mA = await h.machine('mA', A(), { capabilities: caps });
  try {
    const t = (await mA.call('a1', 'agent_task_create', { title: '推送测试', assignTo: to('mA', 'a2') })).result.task;
    const assign = await mA.deliver((m) => m.taskId === t.id && m.taskKind === 'assign');
    mA.receipt('msg_delivered', assign.messageId, { sessionId: 'a2', via: 'zmx' });
    await waitFor(() => store().get(t.id).status === 'in_progress', '派活送达');
    assert.ok(!mA.msgs.some((m) => m.taskKind === 'status'), '建任务、派活送达都不推');

    // a2 这一轮的最后一段回答记成汇报 → 推给 a1
    mA.receipt('msg_auto_reply', assign.messageId, { sessionId: 'a2', text: '跑完了，loss 0.31' });
    const report = await mA.deliver((m) => m.taskId === t.id && m.taskKind === 'status', '汇报推送');
    assert.equal(report.sessionId, 'a1');
    assert.equal(report.from, null);
    assert.equal(report.expectReply, false);
    assert.match(report.text, /汇报（alice@mA\/a2）：（自动回复）跑完了，loss 0\.31/);

    // 进展通知不能回复；a1 处理它那一轮的自动回复不记成汇报
    assert.equal((await mA.call('a1', 'agent_send', { replyTo: report.messageId, text: '收到' })).error.code, 'bad_request');
    mA.receipt('msg_delivered', report.messageId, { sessionId: 'a1', via: 'zmx' });
    mA.receipt('msg_auto_reply', report.messageId, { sessionId: 'a1', text: '好的' });
    await sleep(50);
    assert.equal(kinds(t.id).filter((k) => k === 'report').length, 1);

    // a1 挂着 wait 等完成：wait 拿到，不另外粘
    const before = mA.msgs.filter((m) => m.taskKind === 'status').length;
    const waiting = mA.call('a1', 'agent_wait', { tasks: [t.id], until: 'task_done', timeoutMs: 2000 });
    await sleep(30);
    await mA.call('a2', 'agent_task_update', { id: t.id, status: 'done', result: '合进主干' });
    assert.equal((await waiting).result.status, 'task_done');
    await sleep(50);
    assert.equal(mA.msgs.filter((m) => m.taskKind === 'status').length, before, 'wait 拿到了就不粘');

    // 自己建、自己认领、自己完成：不推
    const t2 = (await mA.call('a1', 'agent_task_create', { title: '自己干' })).result.task;
    await mA.call('a1', 'agent_task_claim', { id: t2.id });
    await mA.call('a1', 'agent_task_update', { id: t2.id, status: 'done', result: '完' });
    await sleep(50);
    assert.ok(!mA.msgs.some((m) => m.taskId === t2.id && m.taskKind === 'status'));
  } finally { h.closeAll(); }
});

test('任务进展推送：建任务的机器断线期间完成的，机器回来后粘给建任务的会话', async () => {
  const caps = ['messaging/1', 'tasks/1', 'msg-push/1', 'stats/1'];
  const mA = await h.machine('mA', A(), { capabilities: caps });
  const mB = await h.machine('mB', [S('a9')], { capabilities: caps });
  try {
    const t = (await mA.call('a1', 'agent_task_create', { title: '断线时完成' })).result.task;
    await mB.call('a9', 'agent_task_claim', { id: t.id });
    mA.terminate();
    await waitFor(() => !h.relay.machines.has('mA'), 'mA 离线');
    await mB.call('a9', 'agent_task_update', { id: t.id, status: 'done', result: '合进主干' });
    const back = await h.machine('mA', A(), { capabilities: caps });
    const done = await back.deliver((m) => m.taskId === t.id && m.taskKind === 'status' && m.text.includes('合进主干'), '补上完成通知');
    assert.equal(done.sessionId, 'a1');
  } finally { h.closeAll(); }
});

test('任务进展推送：建任务的机器没声明 msg-push/1（旧 daemon）时不推，照旧靠 wait / task get', async () => {
  const mA = await h.machine('mA', A());
  try {
    const t = (await mA.call('a1', 'agent_task_create', { title: '旧 daemon', assignTo: to('mA', 'a2') })).result.task;
    const assign = await mA.deliver((m) => m.taskId === t.id && m.taskKind === 'assign');
    mA.receipt('msg_delivered', assign.messageId, { sessionId: 'a2', via: 'zmx' });
    await waitFor(() => store().get(t.id).status === 'in_progress', '派活送达');
    await mA.call('a2', 'agent_task_update', { id: t.id, status: 'done', result: 'ok' });
    await sleep(50);
    assert.ok(!mA.msgs.some((m) => m.taskKind === 'status'));
  } finally { h.closeAll(); }
});

test('只认当前这次派发：交接之后，旧会话迟到的回答记成 note（不算汇报、不推给建任务的会话）；新认领者的回答照常是汇报', async () => {
  const caps = ['messaging/1', 'tasks/1', 'msg-push/1', 'stats/1'];
  const mA = await h.machine('mA', A(), { capabilities: caps });
  try {
    const t = (await mA.call('a1', 'agent_task_create', { title: '迟到的汇报', assignTo: to('mA', 'a2') })).result.task;
    const first = await mA.deliver((m) => m.taskId === t.id && m.taskKind === 'assign');
    mA.receipt('msg_delivered', first.messageId, { sessionId: 'a2', via: 'zmx' });
    await waitFor(() => store().get(t.id).status === 'in_progress', '派活送达');
    assert.ok((await mA.call('a2', 'agent_task_update', { id: t.id, handoffTo: to('mA', 'a3'), note: '交给 a3' })).result);
    const second = await mA.deliver((m) => m.taskId === t.id && m.taskKind === 'handoff');
    mA.receipt('msg_delivered', second.messageId, { sessionId: 'a3', via: 'zmx' });
    await waitFor(() => sameAssignee(t.id, 'a3') && store().get(t.id).status === 'in_progress', '交接送达');
    const statusBefore = mA.msgs.filter((m) => m.taskKind === 'status').length;

    mA.receipt('msg_auto_reply', first.messageId, { sessionId: 'a2', text: '我这边跑完了（其实已经交接了）' });
    await waitFor(() => store().get(t.id).events.at(-1).text?.includes('迟到的回答'), '记成 note');
    assert.equal(store().get(t.id).events.at(-1).kind, 'note');
    await sleep(50);
    assert.equal(mA.msgs.filter((m) => m.taskKind === 'status').length, statusBefore, '迟到的回答不推');

    mA.receipt('msg_auto_reply', second.messageId, { sessionId: 'a3', text: 'a3 做完了' });
    await waitFor(() => store().get(t.id).events.at(-1).kind === 'report', '新认领者的回答是汇报');
    await mA.deliver((m) => m.taskId === t.id && m.taskKind === 'status' && m.text.includes('a3 做完了'), '汇报推给 a1');
  } finally { h.closeAll(); }
});

function sameAssignee(id, sessionId) {
  const a = store().get(id).assignee;
  return !!a && a.machineId === 'mA' && a.sessionId === sessionId;
}
