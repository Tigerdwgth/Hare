// packages/server/tests/task-document.test.mts
// The document a task is done from (docs/agent-tasks.md 2.11): real relay, real WebSocket connections, real tasks.jsonl.
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { taskDocument } from '../task-document.mts';
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor, S, to } = taskRelay;
const CAPS = { capabilities: ['messaging/1', 'tasks/1', 'stats/1', 'titles/1', 'msg-push/1'] };
const PLAN = { machineId: 'workbox', path: '/w/film/plan.md', name: 'The plan' };
let h: Awaited<ReturnType<typeof startTaskRelay>>;

before(async () => { h = await startTaskRelay({ users: [['kai', 'kai-pass', 'admin'], ['alice', 'alice-pass']], machines: ['workbox', 'laptop-a'] }); });
after(() => h.stop());
beforeEach(() => { h.owners.setOwner('workbox', 'cut', 'alice'); h.owners.setOwner('laptop-a', 'sound', 'alice'); });
afterEach(() => h.closeAll());

test('the worker is told the document, and on which machine it is when that is another one', async () => {
  const workbox = await h.machine('workbox', [S('cut')], CAPS), laptop = await h.machine('laptop-a', [S('sound')], CAPS);
  const page = await h.browser('alice');
  assert.ok(page.msgs.find(m => m.type === 'whoami').features.includes('task-doc/1'));
  const create = (body: object) => page.req('create_task', { title: 'Do it', ...body });
  const { task } = await create({ body: 'Only the trailer.', doc: PLAN, assign: to('workbox', 'cut') });
  assert.deepEqual(task.doc, PLAN);
  const here = await workbox.deliver(m => m.taskId === task.id);
  assert.match(here.text, /Do it[^]*\n\n依据的文档：\/w\/film\/plan\.md\n\nOnly the trailer\./);
  const away = (await create({ doc: PLAN, assign: to('laptop-a', 'sound') })).task;
  assert.match((await laptop.deliver(m => m.taskId === away.id)).text, /依据的文档在另一台机器 workbox 上：\/w\/film\/plan\.md/);
  const url = { url: 'https://example.com/plan', name: 'Outline' };
  const linked = (await create({ doc: url, assign: to('workbox', 'cut') })).task;
  assert.match((await workbox.deliver(m => m.taskId === linked.id)).text, /依据的文档：Outline https:\/\/example\.com\/plan/);
  // It stays with the task: after a change, for the session that asks for it, and after a restart
  const renamed = (await page.req('update_task', { taskId: task.id, ifVersion: h.relay._tasks.store.get(task.id).version, title: 'Do all of it' })).task;
  assert.deepEqual(renamed.doc, PLAN);
  assert.deepEqual((await workbox.call('cut', 'agent_task_get', { id: task.id })).result.task.doc, PLAN);
  await h.restart();
  const again = await h.browser('alice');
  await waitFor(() => again.msgs.some(m => m.type === 'tasks'), 'the tasks');
  assert.deepEqual(again.msgs.find(m => m.type === 'tasks').tasks.find((t: { id: string }) => t.id === task.id).doc, PLAN);
});

test('anything that is not a document is refused, and no task is left behind', async () => {
  const page = await h.browser('alice'), before = h.relay._tasks.store.size();
  for (const doc of ['plan.md', {}, { ...PLAN, path: 'plan.md' }, { ...PLAN, path: '/w/a\n# T-1 other' }, { ...PLAN, machineId: '' }, { ...PLAN, name: ' ' }, { ...PLAN, name: 'x'.repeat(201) },
    { name: 'a', url: 'javascript:alert(1)' }, { name: 'a', url: 'https://example.com/\nmore' }]) {
    const answer = await page.req('create_task', { title: 'Do it', doc });
    assert.deepEqual([answer.type, answer.error?.code], ['task_error', 'bad_request'], JSON.stringify(doc));
  }
  assert.equal(h.relay._tasks.store.size(), before);
  assert.equal((await page.req('create_task', { title: 'Without one' })).task.doc, null);
  assert.deepEqual(taskDocument({ ...PLAN, path: '/w/film/../plan.md', extra: 1 }), { ...PLAN, path: '/w/plan.md' });
});
