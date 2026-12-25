// packages/server/tests/task-project.test.mts
// The project of a task and the names kept with it (docs/agent-tasks.md 2.10): real relay, real sign-in, real WebSocket connections,
// real tasks.jsonl and project-folders.json. The dev machines are connections that speak the daemon's protocol.
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import * as folders from '../session-folders.mts';
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor, S, to } = taskRelay;
type Relay = Awaited<ReturnType<typeof startTaskRelay>>;
type Page = Awaited<ReturnType<Relay['browser']>>;
type Socket = Page | Awaited<ReturnType<Relay['machine']>>;

const SUMMARY = { capabilities: ['task-summary/1'] };
const CAPS = { capabilities: ['messaging/1', 'tasks/1', 'stats/1', 'titles/1', 'msg-push/1'] };
let h: Relay;
/** Folders: alice has film, film/music and web; bob has his. */
let film: string, music: string, web: string, bobs: string;

before(async () => {
  h = await startTaskRelay({
    users: [['kai', 'kai-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']], machines: ['workbox', 'laptop-a'],
  });
});
after(() => h.stop());
beforeEach(() => {
  for (const id of ['boss', 'cut', 'sound', 'new-claude-1766490001234']) h.owners.setOwner('workbox', id, 'alice');
  h.owners.setOwner('laptop-a', 'bobs', 'bob');
  fs.rmSync(path.join(h.dataDir, folders.FILE_NAME), { force: true });
  folders.init(h.dataDir);
  film = folders.createFolder('alice', 'Film')!.id;
  music = folders.createFolder('alice', 'Music', film)!.id;
  web = folders.createFolder('alice', 'Web')!.id;
  bobs = folders.createFolder('bob', 'Private')!.id;
});
afterEach(() => h.closeAll());

const rows = () => [S('boss', { title: 'Plan the film' }), S('cut'), S('sound', { title: 'Mix the sound' })];
const send = (socket: Socket, message: object) => socket.send(JSON.stringify(message));
const got = (socket: Socket, type: string) => socket.msgs.filter(m => m.type === type);
/** Every copy of the task that this connection was sent, oldest first. */
const copies = (socket: Socket, id: string) => socket.msgs.flatMap(m => [m.task, m.parent, ...(m.tasks ?? [])]).filter(t => t?.id === id);
const latest = (page: Page, id: string) => copies(page, id).at(-1);
const folderIs = (page: Page, id: string, folderId: string | null) =>
  waitFor(() => latest(page, id)?.folderId === folderId, `${id} in ${folderId}, not ${latest(page, id)?.folderId}`);
const file = (page: Page, sessionId: string, folderId: string | null) => send(page, { type: 'move_session', machineId: 'workbox', sessionId, folderId });
const create = async (page: Page, body: object) => (await page.req('create_task', { title: 'Cut the trailer', ...body })).task;

test('a page learns from whoami that tasks have a project', async () => {
  assert.ok(got(await h.browser('alice'), 'whoami')[0].features.includes('project-page/1'));
});

test('a task made on the page gets the chosen project; moving it adds no event and leaves where it may go alone', async () => {
  const page = await h.browser('alice', SUMMARY), phone = await h.browser('alice');
  const task = await create(page, { folderId: film });
  assert.equal(task.folderId, film);
  const moved = await page.req('update_task', { taskId: task.id, ifVersion: task.version, folderId: web });
  assert.equal(moved.task.folderId, web);
  assert.deepEqual(moved.task.events, task.events, 'the age of a task is the time of its last event');
  await folderIs(phone, task.id, web);
  const conflict = await page.req('update_task', { taskId: task.id, ifVersion: task.version, folderId: film });
  assert.deepEqual([conflict.type, conflict.error.code, conflict.task.folderId], ['task_error', 'conflict', web]);
  const loose = await page.req('update_task', { taskId: task.id, ifVersion: moved.task.version, folderId: null });
  assert.equal(loose.task.folderId, null);
  assert.equal(h.relay._tasks.store.get(task.id).projectScope, null);
});

test('without a choice the project is that of the worker, then of the creator, then of the parent task, and it follows them', async () => {
  const machine = await h.machine('workbox', rows(), CAPS);
  const page = await h.browser('alice', SUMMARY), old = await h.browser('alice');
  const { task } = (await machine.call('boss', 'agent_task_create', { title: 'Score', assignTo: to('workbox', 'sound') })).result;
  const part = await create(page, { title: 'Drums', parentId: task.id });
  assert.deepEqual([latest(page, task.id).folderId, part.folderId], [null, null]);

  file(page, 'boss', film);
  await folderIs(page, task.id, film);
  await folderIs(page, part.id, film);
  file(page, 'sound', music);
  await folderIs(page, task.id, music);
  await folderIs(page, part.id, music);
  const { version, events } = h.relay._tasks.store.get(task.id);
  assert.deepEqual([latest(page, task.id).version, latest(page, task.id).lastEvent], [version, events.at(-1)], 'only the project changed');
  assert.equal(copies(old, task.id).some(t => t.folderId === music), false, 'a page without task-summary/1 gets no extra message');
  file(page, 'sound', null);
  await folderIs(page, task.id, film);
});

test('a task made by an agent stays in the project it was made in', async () => {
  folders.assignSession('alice', 'workbox', 'boss', film);
  const machine = await h.machine('workbox', rows(), CAPS);
  const page = await h.browser('alice', SUMMARY);
  const { parent, tasks } = (await machine.call('boss', 'agent_task_fanout',
    { title: 'Trailer', folderId: web, children: [{ key: 'a', title: 'Cut', folderId: web }] })).result;
  await folderIs(page, parent.id, film);
  await folderIs(page, tasks[0].id, film);
  file(page, 'boss', web);
  await waitFor(() => folders.folderOf('alice', 'workbox', 'boss') === web, 'filed');
  assert.deepEqual([latest(page, parent.id).folderId, latest(page, tasks[0].id).folderId], [film, film]);
  await machine.call('boss', 'agent_task_update', { id: parent.id, note: 'Half done', folderId: web });
  await waitFor(() => latest(page, parent.id).lastEvent?.kind === 'note', 'the note');
  assert.equal(latest(page, parent.id).folderId, film, 'agents cannot move a task');
});

test('deleting a folder lifts its tasks to the folder above, like its sessions', async () => {
  const page = await h.browser('alice', SUMMARY);
  const task = await create(page, { folderId: music });
  send(page, { type: 'delete_folder', folderId: music });
  await folderIs(page, task.id, film);
  send(page, { type: 'delete_folder', folderId: film });
  await folderIs(page, task.id, null);
});

test('nobody but the owner ever receives the folder of a task, and nobody can use a folder of another person', async () => {
  folders.assignSession('alice', 'workbox', 'boss', film);
  const machine = await h.machine('workbox', rows(), CAPS), other = await h.machine('laptop-a', [S('bobs')], CAPS);
  const alice = await h.browser('alice', SUMMARY), bob = await h.browser('bob'), kai = await h.browser('kai'), late = await h.browser('kai', SUMMARY);
  const made = (await machine.call('boss', 'agent_task_create', { title: 'Score', assignTo: to('workbox', 'sound') })).result.task;
  await folderIs(alice, made.id, film);
  const task = await create(alice, { folderId: web });

  // The admin may work on the task, but learns no folder: result, conflict, fan-out, detail and full list
  const edited = await kai.req('update_task', { taskId: task.id, ifVersion: task.version, title: 'Cut it' });
  assert.equal(edited.type, 'task_result');
  const conflict = await kai.req('update_task', { taskId: task.id, ifVersion: task.version, title: 'Cut it again' });
  assert.deepEqual([conflict.error.code, conflict.task.id], ['conflict', task.id]);
  await kai.req('get_task', { taskId: task.id }, ['task']);
  send(kai, { type: 'list_tasks' });
  await waitFor(() => got(kai, 'tasks').length === 2, 'the list');
  assert.ok(copies(kai, made.id).length && copies(late, task.id).length);
  assert.deepEqual([...copies(kai, task.id), ...copies(late, task.id), ...copies(kai, made.id)].filter(t => 'folderId' in t), []);

  // Someone else's folder and one that does not exist: the same answer, whoever owns the task
  const refused = async (page: Page, body: object) => (await page.req('update_task', { taskId: task.id, ifVersion: edited.task.version, ...body })).error;
  const unknown = await refused(alice, { folderId: 'no-such-folder' });
  assert.equal(unknown.code, 'folder_not_found');
  const kais = folders.createFolder('kai', 'Mine')!.id;
  for (const answer of [await refused(alice, { folderId: bobs }), await refused(kai, { folderId: web }), await refused(kai, { folderId: kais }),
    await refused(kai, { folderId: null }), (await bob.req('create_task', { title: 'x', folderId: film })).error,
    (await bob.req('fanout_tasks', { title: 'x', children: [{ key: 'a', title: 'y', folderId: film }] }, ['task_error'])).error]) {
    assert.deepEqual(answer, unknown);
  }
  assert.equal((await bob.req('update_task', { taskId: task.id, ifVersion: 1, folderId: bobs })).error.code, 'not_found');
  assert.equal(h.relay._tasks.store.get(task.id).folderId, web);
  const split = await alice.req('fanout_tasks', { title: 'Site', folderId: web, children: [{ key: 'a', title: 'Page', folderId: film }, { key: 'b', title: 'Shop' }] }, ['task_fanout_result']);
  assert.deepEqual([split.parent, ...split.tasks].map(t => t.folderId), [web, film, web]);

  for (const socket of [bob, kai, late, machine, other]) {
    const text = JSON.stringify(socket.msgs);
    for (const id of [film, music, web]) assert.equal(text.includes(id), false, `folder ${id} in ${text}`);
  }
  assert.equal(JSON.stringify([...alice.msgs, ...machine.msgs]).includes(bobs), false);
});

test('names of the sessions outlive them, and agents do not get them', async () => {
  const fresh = 'new-claude-1766490001234';
  const machine = await h.machine('workbox', [...rows(), S(fresh, { cwd: '/w/film' })], CAPS);
  const page = await h.browser('alice', SUMMARY);
  const names = (id: string) => { const { assigneeTitle, creatorTitle, handedBy } = latest(page, id); return { assigneeTitle, creatorTitle, handedBy }; };
  const { id } = (await machine.call('boss', 'agent_task_create', { title: 'Score', assignTo: to('workbox', 'sound') })).result.task;
  const boss = { user: 'alice', ref: to('workbox', 'boss'), title: 'Plan the film' };
  await waitFor(() => latest(page, id)?.assigneeTitle, 'the names');
  assert.deepEqual(names(id), { assigneeTitle: 'Mix the sound', creatorTitle: 'Plan the film', handedBy: boss });
  await machine.deliver(m => m.taskId === id);

  // Handed on by the worker, then by a person; a session without a title is called what the list calls it
  machine.receipt('msg_delivered', h.relay._tasks.store.get(id).dispatch.messageId);
  await waitFor(() => latest(page, id).status === 'in_progress', 'taken');
  await machine.call('sound', 'agent_task_update', { id, handoffTo: to('workbox', fresh) });
  await waitFor(() => latest(page, id).assigneeTitle === 'film', 'the directory');
  assert.deepEqual(names(id).handedBy, { user: 'alice', ref: to('workbox', 'sound'), title: 'Mix the sound' });
  await page.req('assign_task', { taskId: id, machineId: 'workbox', sessionId: 'cut' });
  assert.deepEqual(names(id), { assigneeTitle: 'cut', creatorTitle: 'Plan the film', handedBy: { user: 'alice' } });

  // A rename replaces the kept name, stopping the session keeps it
  send(machine, { type: 'session_renamed', oldSessionId: 'cut', newSessionId: 'edit' });
  send(machine, { type: 'session_renamed', oldSessionId: 'boss', newSessionId: 'lead' });
  await waitFor(() => latest(page, id).creatorTitle === 'lead', 'renamed');
  assert.deepEqual([latest(page, id).assignee.sessionId, latest(page, id).assigneeTitle], ['edit', 'edit']);
  const left = [S('lead'), rows()[2]!];
  await machine.sessions([...left, S('edit')]);
  send(page, { type: 'stop_terminal', machineId: 'workbox', sessionId: 'edit' });
  await waitFor(() => got(machine, 'pty_kill').length, 'the stop');
  await machine.sessions(left);
  await waitFor(() => latest(page, id).assignee === null, 'released');
  assert.deepEqual([latest(page, id).assigneeTitle, latest(page, id).lastEvent.code], ['edit', 'task_session_stopped']);

  const claimed = (await machine.call('sound', 'agent_task_claim', { id })).result.task;
  await waitFor(() => latest(page, id).assigneeTitle === 'Mix the sound', 'claimed');
  assert.deepEqual(names(id).handedBy, { user: 'alice', ref: to('workbox', 'lead'), title: 'lead' }, 'nobody handed it over: the creator');
  assert.equal(claimed.assignee.sessionId, 'sound');
  await machine.call('sound', 'agent_task_list', {});
  assert.doesNotMatch(JSON.stringify(machine.msgs), /assigneeTitle|creatorTitle|handedBy|folderId|Mix the sound|Plan the film/);
});

test('a task of its own maker has no hand-over, and everything is there after a restart', async () => {
  folders.assignSession('alice', 'workbox', 'boss', film);
  const machine = await h.machine('workbox', rows(), CAPS);
  const { parent } = (await machine.call('boss', 'agent_task_fanout', { title: 'Trailer', children: [{ key: 'a', title: 'Cut', assignTo: to('workbox', 'cut') }] })).result;
  const page = await h.browser('alice');
  const child = latest(page, parent.id) && got(page, 'tasks')[0].tasks.find((t: any) => t.parentId === parent.id);
  assert.deepEqual([latest(page, parent.id).handedBy, latest(page, parent.id).assigneeTitle], [null, 'Plan the film']);
  await h.restart();
  const again = got(await h.browser('alice'), 'tasks')[0].tasks;
  const fields = (t: any) => [t.id, t.folderId, t.assigneeTitle, t.creatorTitle, t.handedBy];
  assert.deepEqual(fields(again.find((t: any) => t.id === child.id)), [child.id, film, 'cut', 'Plan the film', { user: 'alice', ref: to('workbox', 'boss'), title: 'Plan the film' }]);
  assert.deepEqual(fields(again.find((t: any) => t.id === parent.id)), [parent.id, film, 'Plan the film', 'Plan the film', null]);
});

test('a task stored by an older relay loads: project from its sessions, no names, the creator as hand-over', async () => {
  folders.assignSession('alice', 'workbox', 'boss', web);
  const page = await h.browser('alice');
  const { id } = await create(page, {});
  h.relay._tasks.store.close();
  const log = path.join(h.dataDir, 'tasks.jsonl');
  const kept = fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const { folderId, assigneeTitle, creatorTitle, handedBy, ...task } = kept.find(r => r.op === 'new' && r.task.id === id).task;
  task.createdBy = { user: 'alice', ref: to('workbox', 'boss') };
  task.assignee = { ...to('workbox', 'gone'), agent: 'claude' };
  fs.writeFileSync(log, JSON.stringify({ op: 'new', task }) + '\n');
  await h.restart();
  const seen = latest(await h.browser('alice'), id);
  assert.deepEqual([seen.folderId, seen.assigneeTitle, seen.creatorTitle, seen.handedBy],
    [web, null, null, { user: 'alice', ref: to('workbox', 'boss'), title: null }]);
});

/** A task as the old board makes it, given to a session of the folder: its project is only known from that session. */
async function onBoard(page: Page, machine: Awaited<ReturnType<Relay['machine']>>, body: object = {}) {
  const { id } = await create(page, { assign: to('workbox', 'cut'), ...body });
  machine.receipt('msg_delivered', (await machine.deliver(m => m.taskId === id)).messageId);
  await waitFor(() => latest(page, id).status === 'in_progress', 'taken');
  assert.equal(latest(page, id).folderId, film);
  return id;
}

test('a task that loses its session stays in the project', async () => {
  folders.assignSession('alice', 'workbox', 'cut', film);
  const machine = await h.machine('workbox', rows(), CAPS), page = await h.browser('alice', SUMMARY);
  const change = async (id: string, status: string) => (await page.req('update_task', { taskId: id, ifVersion: latest(page, id).version, status })).task;
  const closed = await onBoard(page, machine), released = await onBoard(page, machine), review = await onBoard(page, machine), finished = await onBoard(page, machine);
  await change(closed, 'canceled');
  assert.deepEqual([(await change(closed, 'todo')).folderId, (await change(released, 'todo')).folderId], [film, film], 'brought back, put back');
  await change(review, 'in_review');
  await change(finished, 'done');

  // Stopping a session also forgets its folder
  send(page, { type: 'stop_terminal', machineId: 'workbox', sessionId: 'cut' });
  await waitFor(() => got(machine, 'pty_kill').length, 'the stop');
  await machine.sessions(rows().filter(s => s.sessionId !== 'cut'));
  await waitFor(() => folders.folderOf('alice', 'workbox', 'cut') === null, 'the filing is gone');
  assert.deepEqual([review, finished].map(id => latest(page, id).folderId), [film, film]);
  await h.restart();
  const again = got(await h.browser('alice'), 'tasks')[0].tasks;
  assert.deepEqual([closed, released, review, finished].map(id => again.find((t: any) => t.id === id).folderId), [film, film, film, film]);
});

test('no project is a choice of its own: the sessions of the task do not bring it back', async () => {
  folders.assignSession('alice', 'workbox', 'cut', film);
  const machine = await h.machine('workbox', rows(), CAPS), page = await h.browser('alice', SUMMARY);
  const id = await onBoard(page, machine);
  const loose = (await page.req('update_task', { taskId: id, ifVersion: latest(page, id).version, folderId: null })).task;
  assert.equal(loose.folderId, null);
  file(page, 'cut', web);
  await waitFor(() => folders.folderOf('alice', 'workbox', 'cut') === web, 'filed');
  await h.restart();
  const later = await h.browser('alice');
  assert.equal(latest(later, id).folderId, null);
  assert.equal((await later.req('update_task', { taskId: id, ifVersion: latest(later, id).version, folderId: web })).task.folderId, web);
});

for (const restarts of [false, true]) test(`what to change reaches a session whose machine was away${restarts ? ', also when the relay restarts meanwhile' : ''}`, async () => {
  const machine = await h.machine('workbox', rows(), CAPS), page = await h.browser('alice', SUMMARY);
  const { id } = await create(page, { assign: to('workbox', 'cut') });
  machine.receipt('msg_delivered', (await machine.deliver(m => m.taskId === id)).messageId);
  await waitFor(() => latest(page, id).status === 'in_progress', 'taken');
  await page.req('update_task', { taskId: id, ifVersion: latest(page, id).version, status: 'in_review' });
  machine.terminate();
  await waitFor(() => !h.relay.machines.get('workbox')?.sessionsKnown, 'away');

  const sent = await page.req('review_task', { taskId: id, verdict: 'changes', note: 'The ending is too fast' });
  assert.deepEqual([sent.task.status, sent.task.dispatch.kind, sent.task.dispatch.delivered], ['in_progress', 'changes', false]);
  if (restarts) await h.restart();
  const back = await h.machine('workbox', rows(), CAPS);
  const got = await back.deliver(m => m.taskId === id);
  assert.match(got.text, /The ending is too fast/);
  assert.equal(got.sessionId, 'cut');
  back.receipt('msg_delivered', got.messageId);
  await waitFor(() => h.relay._tasks.store.get(id).dispatch.delivered, 'delivered');
  assert.equal(back.msgs.filter(m => m.type === 'msg_deliver' && m.taskId === id).length, 1);
});

test('renaming a session sends each of its tasks once, with the right project', async () => {
  folders.assignSession('alice', 'workbox', 'cut', film);
  const machine = await h.machine('workbox', rows(), CAPS), page = await h.browser('alice', SUMMARY);
  const ids = [await onBoard(page, machine), await onBoard(page, machine)];
  const before = ids.map(id => copies(page, id).length);
  send(machine, { type: 'session_renamed', oldSessionId: 'cut', newSessionId: 'edit' });
  await waitFor(() => got(page, 'session_renamed').length, 'renamed');
  const news = ids.map((id, i) => copies(page, id).slice(before[i]).map(t => [t.assignee.sessionId, t.folderId]));
  assert.deepEqual(news, [[['edit', film]], [['edit', film]]]);
});

test('a session that gets its title later is remembered by it', async () => {
  const machine = await h.machine('workbox', rows(), CAPS), page = await h.browser('alice', SUMMARY);
  const { task } = (await machine.call('cut', 'agent_task_create', { title: 'Score', assignTo: to('workbox', 'boss') })).result;
  const names = () => { const { assigneeTitle, creatorTitle, handedBy } = latest(page, task.id); return [assigneeTitle, creatorTitle, handedBy.title]; };
  await waitFor(() => latest(page, task.id)?.assigneeTitle, 'the names');
  assert.deepEqual(names(), ['Plan the film', 'cut', 'cut']);
  await machine.sessions([S('boss', { title: 'Write the script' }), S('cut', { title: 'Trim the ending' })]);
  await waitFor(() => names()[0] !== 'Plan the film', 'the new title');
  assert.deepEqual(names(), ['Write the script', 'Trim the ending', 'Trim the ending']);
  const { version } = latest(page, task.id);
  await machine.sessions([]);
  assert.deepEqual([names(), latest(page, task.id).version], [['Write the script', 'Trim the ending', 'Trim the ending'], version]);
});
