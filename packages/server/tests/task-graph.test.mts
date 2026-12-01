import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startTaskRelay, S, to } from './helpers/task-relay.js';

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
