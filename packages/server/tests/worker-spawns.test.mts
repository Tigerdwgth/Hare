// Sessions that a session starts (hare_spawn, packages/server/worker-spawns.mts): where they start, their names, what they
// are told once their agent is idle, and what happens when the relay or the machine goes away in between.
import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import helpers from './helpers/test-relay.js';

const { startRelay, waitFor, sleep, S } = helpers;
let h: Awaited<ReturnType<typeof startRelay>>;
let auth: typeof import('../auth.js');
let folders: typeof import('../session-folders.mts');

before(async () => {
  h = await startRelay({
    users: [['admin', 'admin-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']],
    machines: ['workbox', 'laptop-a', 'bobs-box', 'old-box', 'shared-box'],
  });
  auth = (await import('../auth.js')).default;
  folders = await import('../session-folders.mts');
  folders.init(h.dataDir);
  h.owners.setOwner('workbox', 'plan', 'alice');
  h.owners.setOwner('workbox', 'taken', 'bob');
  h.owners.setOwner('laptop-a', 'notes', 'alice');
  h.owners.setOwner('bobs-box', 'draft', 'bob');
  h.owners.setOwner('old-box', 'plan', 'alice');
  h.owners.setOwner('shared-box', 'mine', 'alice');
  h.owners.setOwner('shared-box', 'theirs', 'bob');
  await auth.updateProfile('alice', { maxAutoWorkers: 10, defaultHarness: 'codex' });
});
beforeEach(() => { h.closeAll(); });
after(() => h.stop());

type Machine = Awaited<ReturnType<typeof h.machine>>;
type Asked = { name?: string; text?: string; machine?: string; agent?: string; cwd?: string; turnMessageIds?: string[] };
const plan = S('plan', { cwd: '/repo/app' });
const launches = (m: Machine) => m.msgs.filter(msg => msg.type === 'launch_worker');
const spawn = (m: Machine, body: Asked, from = 'plan') => m.call(from, 'agent_spawn', { text: 'Fix the login page', ...body });
const launched = (m: Machine, launch: { sessionId: string; launchId: string }) => m.send(JSON.stringify({ type: 'worker_launched', sessionId: launch.sessionId, launchId: launch.launchId }));

/** The next launch the machine is asked for, answered as the daemon does. */
async function accept(m: Machine, count: number) {
  const launch = await waitFor(() => launches(m)[count - 1], 'launch_worker');
  launched(m, launch);
  return launch;
}

test('it starts beside the caller with the default agent, in the caller’s project, and is told what to do once its agent is idle', async () => {
  const folder = folders.createFolder('alice', 'Shop')!;
  folders.assignSession('alice', 'workbox', 'plan', folder.id);
  const m = await h.machine('workbox', [plan]);
  const asked = spawn(m, { name: '登录页 修复' });
  const launch = await accept(m, 1);
  assert.deepEqual([launch.sessionId, launch.agent, launch.cwd], ['登录页-修复', 'codex', '/repo/app']);
  assert.deepEqual((await asked).result, { ref: 'workbox/登录页-修复', machineId: 'workbox', sessionId: '登录页-修复', agent: 'codex', cwd: '/repo/app' });
  assert.equal(h.owners.getOwner('workbox', '登录页-修复'), 'alice');

  // Its agent starts, asks something, and only then stands at an empty prompt
  const worker = { cwd: '/repo/app', agent: 'codex', workerLaunchId: launch.launchId };
  await m.sessions([plan, S(launch.sessionId, { ...worker, agent: 'unknown', phase: 'unknown' })]);
  assert.equal(folders.folderOf('alice', 'workbox', launch.sessionId), folder.id);
  await m.sessions([plan, S(launch.sessionId, { ...worker, phase: 'waiting' })]);
  await sleep(30);
  assert.ok(!m.msgs.some(msg => msg.type === 'msg_deliver'));
  await m.sessions([plan, S(launch.sessionId, worker)]);
  const first = await m.deliver(msg => msg.sessionId === launch.sessionId);
  assert.deepEqual([first.text, first.from, first.expectReply, first.workerLaunchId],
    ['Fix the login page', { machineId: 'workbox', sessionId: 'plan' }, true, launch.launchId]);

  // What it answers comes back to the caller
  m.receipt('msg_delivered', first.messageId, { sessionId: launch.sessionId, via: 'zmx' });
  m.receipt('msg_auto_reply', first.messageId, { sessionId: launch.sessionId, text: 'Fixed' });
  const answer = await m.deliver(msg => msg.replyTo === first.messageId);
  assert.deepEqual([answer.sessionId, answer.text], ['plan', 'Fixed']);
  await m.sessions([plan, S(launch.sessionId, { ...worker, mtime: 2 })]);
  await sleep(30);
  assert.equal(m.msgs.filter(msg => msg.type === 'msg_deliver' && msg.sessionId === launch.sessionId).length, 1, 'told once');
});

test('it may start on another machine of the same user, where the project was last worked on, and nowhere else', async () => {
  const m = await h.machine('workbox', [plan]);
  const laptop = await h.machine('laptop-a', [S('notes', { cwd: '/home/alice/shop' })]);
  await h.machine('bobs-box', [S('draft')]);
  await h.machine('old-box', [S('plan')], { capabilities: ['messaging/1'] });
  const first = spawn(m, { name: 'Docs', machine: 'laptop-a', agent: 'claude' });
  assert.equal((await accept(laptop, 1)).cwd, '', 'its default directory: no session of the project is there');
  assert.equal((await first).result.ref, 'laptop-a/Docs');
  folders.assignSession('alice', 'laptop-a', 'notes', folders.folderOf('alice', 'workbox', 'plan'));
  const second = spawn(m, { name: 'Docs', machine: 'laptop-a' });
  assert.equal((await accept(laptop, 2)).cwd, '/home/alice/shop');
  assert.equal((await second).result.ref, 'laptop-a/Docs-2');
  for (const machine of ['bobs-box', 'old-box', 'no-such-box']) {
    assert.equal((await spawn(m, { name: 'Docs', machine })).error.code, 'no_target', machine);
  }
  const shared = await h.machine('shared-box', [S('mine'), S('theirs')]);
  assert.equal((await spawn(shared, { name: 'Docs', machine: 'laptop-a' }, 'mine')).error.code, 'denied');
  assert.equal(launches(m).length + launches(shared).length, 0);
});

test('a request that is not complete starts nothing', async () => {
  const m = await h.machine('workbox', [plan]);
  const refused: Asked[] = [{}, { name: '. : --' }, { name: 'Docs', text: ' ' }, { name: 'Docs', agent: 'vim' }, { name: 'Docs', cwd: 'app' }];
  for (const body of refused) assert.equal((await spawn(m, body)).error.code, 'bad_request', JSON.stringify(body));
  await auth.updateProfile('alice', { maxAutoWorkers: 1 });
  try {
    assert.equal((await spawn(m, { name: 'Docs' })).error.code, 'worker_limit');
  } finally { await auth.updateProfile('alice', { maxAutoWorkers: 10 }); }
  assert.equal(launches(m).length, 0);
});

test('names that are taken get a number, also when somebody takes one while the launch is under way', async () => {
  const m = await h.machine('workbox', [plan]);
  const asked = spawn(m, { name: 'taken' });
  const launch = await waitFor(() => launches(m)[0], 'first launch');
  assert.equal(launch.sessionId, 'taken-2');
  m.send(JSON.stringify({ type: 'pty_error', action: 'launch_worker', sessionId: 'taken-2', launchId: launch.launchId, code: 'name_conflict', error: 'exists' }));
  assert.equal((await accept(m, 2)).sessionId, 'taken-3');
  assert.equal((await asked).result.ref, 'workbox/taken-3');
});

test('a launch the machine refuses is told to the caller and frees the name', async () => {
  const m = await h.machine('workbox', [plan]);
  const { workers, first } = h.relay._workerSpawns, before = [workers.size, first.size];
  const asked = spawn(m, { name: 'Gone', cwd: '/no/such/folder' });
  const launch = await waitFor(() => launches(m)[0], 'launch');
  m.send(JSON.stringify({ type: 'pty_error', action: 'launch_worker', sessionId: launch.sessionId, launchId: launch.launchId, error: 'no such folder' }));
  const { error } = await asked;
  assert.equal(error.code, 'spawn_failed');
  assert.match(error.message, /no such folder/);
  assert.deepEqual([workers.size, first.size], before);
});

test('a session that went away frees its place; one the scan missed is asked for once per connection', async () => {
  const m = await h.machine('workbox', [plan]);
  const asked = spawn(m, { name: 'Short' });
  const launch = await waitFor(() => launches(m)[0], 'launch');
  const inspections = () => m.msgs.filter(msg => msg.type === 'inspect_worker' && msg.sessionId === launch.sessionId);
  // The list comes before the acknowledgement: still starting is no confirmation, being there is
  await m.sessions([{ ...plan, mtime: 2 }]);
  await waitFor(() => inspections()[0], 'inspect_worker');
  const presence = (exists: boolean, starting?: boolean) => m.send(JSON.stringify({ type: 'worker_presence', sessionId: launch.sessionId, launchId: launch.launchId, exists, starting }));
  presence(true, true);
  await sleep(30);
  assert.equal(h.relay._workerSpawns.marked('workbox', launch.sessionId), false);
  await m.sessions([{ ...plan, mtime: 3 }]);
  await waitFor(() => inspections()[1], 'second inspect_worker');
  presence(true);
  assert.equal((await asked).result.ref, 'workbox/Short');
  await m.sessions([plan, S('Short', { agent: 'codex', workerLaunchId: launch.launchId })]);
  assert.equal(h.relay._workerSpawns.marked('workbox', 'Short'), true);
  await m.sessions([plan]);
  await waitFor(() => inspections().length > 2, 'asked whether it is gone');
  presence(false);
  await waitFor(() => !h.relay._workerSpawns.marked('workbox', 'Short'), 'freed');
});

test('after a restart of the relay the session is still counted, and nothing is started or said again', async () => {
  let m = await h.machine('workbox', [plan]);
  const asked = spawn(m, { name: 'Kept' });
  const launch = await accept(m, 1);
  await asked;
  await h.restart();
  assert.equal(h.relay._workerSpawns.marked('workbox', 'Kept'), true);
  m = await h.machine('workbox', [plan, S('Kept', { agent: 'codex', workerLaunchId: launch.launchId })]);
  await sleep(50);
  assert.ok(!m.msgs.some(msg => ['launch_worker', 'msg_deliver'].includes(msg.type)));
});

test('the text follows a caller that was renamed meanwhile', async () => {
  const m = await h.machine('workbox', [plan]);
  const asked = spawn(m, { name: 'Later' });
  const launch = await accept(m, 1);
  await asked;
  h.owners.renameSession('workbox', 'plan', 'design');
  m.send(JSON.stringify({ type: 'session_renamed', oldSessionId: 'plan', newSessionId: 'design' }));
  await m.sessions([S('design'), S('Later', { agent: 'codex', workerLaunchId: launch.launchId })]);
  assert.deepEqual((await m.deliver(msg => msg.sessionId === 'Later')).from, { machineId: 'workbox', sessionId: 'design' });
});
