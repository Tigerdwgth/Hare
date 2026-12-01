import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTaskRelay, S, to, waitFor } from './helpers/task-relay.js';
import { PER_SESSION_LIMIT, type createMessageStore } from '../session-messages.js';

let h: Awaited<ReturnType<typeof startTaskRelay>>;
before(async () => {
  h = await startTaskRelay({ users: [['alice', 'example-pass'], ['bob', 'example-pass']], machines: ['workbox', 'laptop-a'] });
});
afterEach(() => h.closeAll());
after(() => h.stop());

test('fan-out validates the whole graph, resumes deferred dispatch and delivers a parent report after restart', async () => {
    h.owners.setOwner('workbox', 'kai', 'alice');
    h.owners.setOwner('laptop-a', 'worker', 'alice');
    const connect = () => h.machine('workbox', [S('kai')], { capabilities: ['tasks/1', 'messaging/1', 'msg-push/1'] });
    let coordinator = await connect();
    await h.machine('laptop-a', [S('worker')]);
    const alice = await h.browser('alice');
    const parent = (await alice.req('create_task', { title: 'Release' })).task;
    await coordinator.call('kai', 'agent_task_claim', { id: parent.id });
    const before = h.relay._tasks.store.size();
    const fanout = (children: object[]) => coordinator.call('kai', 'agent_task_fanout', { parentId: parent.id, children });
    const cyclic = await fanout([{ key: 'a', title: 'A', blockedBy: ['b'] }, { key: 'b', title: 'B', blockedBy: ['a'] }]);
    assert.equal(cyclic.error.code, 'dependency_cycle');
    assert.equal(h.relay._tasks.store.size(), before);
    const lane = to('laptop-a', 'worker');
    const created = await fanout([{ key: 'publish', title: 'Publish', blockedBy: ['check'], assignTo: lane },
      { key: 'check', title: 'Check', assignTo: lane }]);
    assert.ok(created.result, JSON.stringify(created));
    const [publish, check] = created.result.tasks;
    assert.deepEqual(publish.blockedBy, [check.id]);
    assert.equal(publish.parentId, parent.id);
    assert.equal(publish.dispatch, null);
    assert.deepEqual(created.result.parent.progress, { done: 0, total: 2 });
    const loop = await alice.req('update_task', { taskId: parent.id, ifVersion: created.result.parent.version, parentId: publish.id });
    assert.equal(loop.error.code, 'dependency_cycle');
    const hidden = await h.request('GET', '/api/tasks/' + parent.id + '/graph', { token: h.jwts.bob });
    assert.equal(hidden.status, 404);

    await h.restart();
    coordinator = await connect();
    const worker = await h.machine('laptop-a', [S('worker')]);
    const graph = await h.request('GET', '/api/tasks/' + parent.id + '/graph', { token: h.jwts.alice });
    assert.equal(graph.status, 200);
    assert.deepEqual(graph.body.tasks.map((t: { id: string }) => t.id), [publish.id, check.id]);
    assert.equal((await worker.call('worker', 'agent_task_claim', { id: publish.id })).error.code, 'task_blocked');
    const first = await worker.deliver(m => m.taskId === check.id);
    worker.receipt('msg_delivered', first.messageId, { sessionId: 'worker', via: 'tmux' });
    const ids = [check.id, publish.id];
    const all = coordinator.call('kai', 'agent_wait', { tasks: ids, until: 'tasks_done', timeoutMs: 2000 });
    const any = coordinator.call('kai', 'agent_wait', { tasks: ids, until: 'task_done', timeoutMs: 2000 });
    await worker.call('worker', 'agent_task_update', { id: check.id, status: 'done', result: 'checks passed' });
    assert.equal((await any).result.task.result, 'checks passed');
    const next = await worker.deliver(m => m.taskId === publish.id);
    worker.receipt('msg_delivered', next.messageId, { sessionId: 'worker', via: 'tmux' });
    await worker.call('worker', 'agent_task_update', { id: publish.id, status: 'done', result: 'published' });
    assert.deepEqual((await all).result.tasks.map((t: { result: string }) => t.result), ['checks passed', 'published']);
    const notice = await coordinator.deliver(m => m.taskId === parent.id && m.taskKind === 'status');
    assert.match(notice.text, /checks passed/);
    assert.match(notice.text, /published/);
    assert.deepEqual((await coordinator.call('kai', 'agent_task_get', { id: parent.id })).result.task.progress, { done: 2, total: 2 });
});

test('deferred assignments recheck target ownership, source ownership and shared-machine reach on unlock', async () => {
    h.owners.setOwner('workbox', 'kai', 'alice');
    h.owners.setOwner('laptop-a', 'worker', 'alice');
    const coordinator = await h.machine('workbox', [S('kai')]);
    const worker = await h.machine('laptop-a', [S('worker')]);
    const human = await h.browser('alice');
    for (const change of ['target', 'source', 'shared']) {
      const gate = (await human.req('create_task', { title: 'Check' })).task;
      const child = (await coordinator.call('kai', 'agent_task_create', {
        title: 'Release', blockedBy: [gate.id], assignTo: to('laptop-a', 'worker'),
      })).result.task;
      if (change === 'target') h.owners.setOwner('laptop-a', 'worker', 'bob');
      if (change === 'source') h.owners.setOwner('workbox', 'kai', 'bob');
      if (change === 'shared') {
        h.owners.setOwner('workbox', 'bob', 'bob');
        await coordinator.sessions([S('kai'), S('bob')]);
      }
      const result = await human.req('update_task', { taskId: gate.id, ifVersion: gate.version, status: 'done' });
      assert.equal(result.type, 'task_result');
      const current = (await human.req('get_task', { taskId: child.id }, ['task'])).task;
      assert.equal(current.assignee, null, change);
      assert.equal(current.lastEvent.kind, 'dispatch_failed', change);
      assert.ok(!worker.msgs.some(m => m.type === 'msg_deliver' && m.taskId === child.id));
      h.owners.setOwner('workbox', 'kai', 'alice');
      h.owners.setOwner('laptop-a', 'worker', 'alice');
    }
});

test('deferred assignment releases a missing assignee after the online grace period', async () => {
  const target = to('laptop-a', 'worker');
  h.owners.setOwner(target.machineId, target.sessionId, 'alice');
  const machine = await h.machine(target.machineId, [S(target.sessionId)]);
  const human = await h.browser('alice');
  const gate = (await human.req('create_task', { title: 'Check' })).task;
  const child = (await human.req('create_task', { title: 'Release', blockedBy: [gate.id], assign: target })).task;
  assert.equal(child.assignee.sessionId, target.sessionId);
  await machine.sessions([]);
  await human.req('update_task', { taskId: gate.id, ifVersion: gate.version, status: 'done' });
  const tasks = h.relay._tasks;
  const grace = tasks.autoReleaseMs;
  try {
    tasks.autoReleaseMs = 0;
    tasks.tick();
  } finally {
    tasks.autoReleaseMs = grace;
  }
  const released = tasks.store.get(child.id);
  assert.equal(released.assignee, null);
  assert.equal(released.pendingAssignment, null);
  assert.equal(released.events.at(-1).kind, 'auto_released');
});

test('renaming the dispatcher preserves deferred assignments and redispatch after restart', async () => {
  h.owners.setOwner('workbox', 'coordinator', 'alice');
  const target = to('laptop-a', 'worker');
  h.owners.setOwner(target.machineId, target.sessionId, 'alice');
  const source = await h.machine('workbox', [S('coordinator')]);
  let worker = await h.machine(target.machineId, [S(target.sessionId)]);
  const human = await h.browser('alice');
  const gate = (await human.req('create_task', { title: 'Check' })).task;
  const queued = (await source.call('coordinator', 'agent_task_create', { title: 'Now', assignTo: target })).result.task;
  const deferred = (await source.call('coordinator', 'agent_task_create', {
    title: 'Later', assignTo: target, blockedBy: [gate.id],
  })).result.task;
  source.send(JSON.stringify({ type: 'session_renamed', oldSessionId: 'coordinator', newSessionId: 'kai' }));
  await source.sessions([S('kai')]);
  const current = to('workbox', 'kai');
  assert.deepEqual(h.relay._tasks.store.get(queued.id).dispatch.from, current);
  assert.deepEqual(h.relay._tasks.store.get(deferred.id).pendingAssignment.from, current);
  await human.req('update_task', { taskId: gate.id, ifVersion: gate.version, status: 'done' });
  assert.deepEqual((await worker.deliver(m => m.taskId === deferred.id)).from, current);
  await h.restart();
  worker = await h.machine(target.machineId, [S(target.sessionId)]);
  const resent = await worker.deliver(m => m.taskId === queued.id);
  assert.equal(resent.messageId, queued.dispatch.messageId);
  assert.deepEqual(resent.from, current);
});

test('a changes verdict on a blocked review leaves its dispatch and status intact', async () => {
  h.owners.setOwner('workbox', 'reviewer', 'alice');
  const reviewer = await h.machine('workbox', [S('reviewer')]);
  const human = await h.browser('alice');
  const gate = (await human.req('create_task', { title: 'Check' })).task;
  const done = (await human.req('update_task', { taskId: gate.id, ifVersion: gate.version, status: 'done' })).task;
  const child = (await human.req('create_task', {
    title: 'Release', blockedBy: [gate.id], reviewer: to('workbox', 'reviewer'),
  })).task;
  const started = (await human.req('update_task', { taskId: child.id, ifVersion: child.version, status: 'in_progress' })).task;
  const review = (await human.req('update_task', { taskId: child.id, ifVersion: started.version, status: 'in_review' })).task;
  await human.req('update_task', { taskId: gate.id, ifVersion: done.version, status: 'todo' });
  const verdict = await reviewer.call('reviewer', 'agent_task_review', { id: child.id, verdict: 'changes' });
  assert.equal(verdict.error?.code, 'task_blocked');
  assert.equal((await human.req('review_task', { taskId: child.id, ifVersion: review.version, verdict: 'changes' })).error?.code, 'task_blocked');
  const after = h.relay._tasks.store.get(child.id);
  assert.equal(after.status, 'in_review');
  assert.equal(after.dispatch.messageId, review.dispatch.messageId);
});

test('evicting a task dispatch releases queued work and records a missing delivery receipt', async () => {
  const sessions = ['queued', 'delivering'];
  for (const name of sessions) h.owners.setOwner('workbox', name, 'alice');
  const machine = await h.machine('workbox', sessions.map(name => S(name)));
  const human = await h.browser('alice');
  for (const name of sessions) {
    const target = to('workbox', name);
    const task = (await human.req('create_task', { title: 'Check', assign: target })).task;
    const delivery = await machine.deliver(m => m.taskId === task.id);
    const agents = h.relay._agents;
    const messages = agents.store as ReturnType<typeof createMessageStore>;
    if (name === 'delivering') {
      machine.receipt('msg_delivering', delivery.messageId, { sessionId: name });
      await waitFor(() => messages.get(delivery.messageId).status === 'delivering', 'delivery started');
    }
    for (let i = 0; i < PER_SESSION_LIMIT; i++) {
      agents.createUserMessage({ fromUser: 'alice', to: target, principal: 'alice', text: 'Answer', questionId: String(i) });
    }
    assert.equal(messages.get(delivery.messageId), null);
    const updated = h.relay._tasks.store.get(task.id);
    if (name === 'queued') {
      assert.equal(updated.assignee, null);
      assert.equal(updated.dispatch, null);
      assert.equal(updated.events.at(-1).params.reason, 'evicted');
    } else {
      assert.equal(updated.status, 'in_progress');
      assert.equal(updated.dispatch.delivered, true);
      assert.ok(updated.events.some((e: { code?: string }) => e.code === 'task_dispatch_no_receipt'));
    }
  }
});

test('wait follows renamed message senders and phase targets across session snapshots', async () => {
  h.owners.setOwner('workbox', 'author', 'alice');
  h.owners.setOwner('laptop-a', 'reader', 'alice');
  const source = await h.machine('workbox', [S('author', { phase: 'running' })]);
  const reader = await h.machine('laptop-a', [S('reader')]);
  const sent = await source.call('author', 'agent_send', { to: [to('laptop-a', 'reader')], text: 'Ready?' });
  const id = sent.result.messages[0].id;
  const reply = source.call('author', 'agent_wait', { messages: [id], until: 'reply' });
  const idle = reader.call('reader', 'agent_wait', { session: to('workbox', 'author'), until: 'idle' });
  await waitFor(() => h.relay._agents._waits.size === 2, 'both waits pending');
  source.send(JSON.stringify({ type: 'session_renamed', oldSessionId: 'author', newSessionId: 'kai' }));
  await waitFor(() => h.owners.getOwner('workbox', 'kai') === 'alice' && !h.owners.getOwner('workbox', 'author'), 'renamed sender');
  await reader.call('reader', 'agent_send', { replyTo: id, text: 'Ready.' });
  await source.sessions([S('kai', { phase: 'idle' })]);
  assert.equal((await reply).result.reply?.text, 'Ready.');
  assert.deepEqual((await idle).result.session, { ref: 'workbox/kai', phase: 'idle' });
});
