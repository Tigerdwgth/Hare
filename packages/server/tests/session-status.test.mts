import { before, after, afterEach, test } from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { startTaskRelay, waitFor, S } from './helpers/task-relay.js';

let h: Awaited<ReturnType<typeof startTaskRelay>>;
before(async () => {
  h = await startTaskRelay({ users: [['alice', 'demo', 'admin'], ['bob', 'demo']], machines: ['workbox'] });
});
afterEach(async () => {
  h.closeAll();
  await waitFor(() => h.relay.machines.size === 0, 'machine disconnected');
});
after(async () => h.stop());

test('lists and hooks reach viewers during a status write failure and the next snapshot persists both', async () => {
  const machine = await h.machine('workbox', [S('build')]);
  h.owners.setOwner('workbox', 'build', 'bob');
  const admin = await h.browser('alice'), viewer = await h.browser('bob');
  const row = (id: string) => admin.msgs.filter(m => m.type === 'active_sessions').at(-1).sessions.find((s: { sessionId: string }) => s.sessionId === id);
  const file = join(h.dataDir, 'session-status.json');
  await waitFor(() => existsSync(file), 'first status snapshot written (batched, within a second)');
  renameSync(file, file + '.saved');
  mkdirSync(file);
  const list = [S('build', { phase: 'running', isRunning: true }), S('docs', { phase: 'waiting' })];
  let completionId: string;
  try {
    await machine.sessions(list);
    await waitFor(() => row('docs')?.statusPhase === 'permission', 'list delivered during write failure');
    machine.send(JSON.stringify({ type: 'hook_event', sessionId: 'build', hookEvent: 'Stop', hookState: 'done' }));
    await waitFor(() => viewer.msgs.some(m => m.type === 'hook_event' && m.hookEvent === 'Stop'), 'hook delivered during write failure');
    await waitFor(() => row('build')?.completionUnread, 'hook status projected during write failure');
    completionId = row('build').completionId;
    await waitFor(() => admin.msgs.some(m => m.type === 'session_status_error' && m.params.detail === 'EISDIR'), 'administrator sees filesystem failure');
    assert.equal(viewer.msgs.some(m => m.type === 'session_status_error'), false);
  } finally {
    rmdirSync(file);
  }
  // An unchanged hook still gives the relay a chance to flush its dirty snapshot.
  machine.send(JSON.stringify({ type: 'hook_event', sessionId: 'build', hookEvent: 'Stop', hookState: 'done' }));
  const pong = once(machine, 'pong');
  machine.ping();
  await pong;
  await h.restart();
  const status = h.relay._notifier;
  assert.equal(status.project('workbox', 'build', 'alice', null).completionId, completionId);
  assert.equal(status.project('workbox', 'docs', 'alice', null).statusPhase, 'permission');
});

test('a replacement session ignores a cached Stop from before it was created', async () => {
  const stopped = { hookEvent: 'Stop', timestamp: 1500 };
  const machine = await h.machine('workbox', [S('work', { createdAt: 1000, statusHook: stopped })]);
  const client = await h.browser('alice');
  const latest = () => client.msgs.filter(m => m.type === 'active_sessions').at(-1).sessions[0];
  assert.equal(latest().statusPhase, 'done');
  client.send(JSON.stringify({ type: 'read_session_completion', machineId: 'workbox', sessionId: 'work', completionId: latest().completionId }));
  await waitFor(() => latest().completionUnread === false, 'old instance read');
  await machine.sessions([S('work', { createdAt: 2000, statusHook: stopped })]);
  await waitFor(() => latest().createdAt === 2000, 'replacement instance received');
  assert.equal(latest().statusPhase, 'idle');
  assert.equal(latest().completionId, null);
  assert.equal(latest().completionUnread, false);
});

test('a delayed Stop cannot replace the working state from a newer prompt', async () => {
  const machine = await h.machine('workbox', [S('work', { createdAt: 1000, phase: 'running', isRunning: true })]);
  const hook = (hookEvent: string, hookState: string, timestamp: number) =>
    machine.send(JSON.stringify({ type: 'hook_event', sessionId: 'work', hookEvent, hookState, timestamp }));
  hook('UserPromptSubmit', 'running', 3000);
  hook('Stop', 'done', 2500);
  // A pong on the same socket confirms the relay consumed both preceding frames.
  const pong = once(machine, 'pong');
  machine.ping();
  await pong;
  const browser = await h.browser('alice');
  const row = browser.msgs.filter(m => m.type === 'active_sessions').at(-1).sessions[0];
  assert.equal(row.statusPhase, 'working');
  assert.equal(row.completionId, null);
  assert.equal(row.completionUnread, false);
});

test('session status separates questions and permissions, synchronizes one completion per reader, and survives restart', async () => {
  type Browser = Awaited<ReturnType<typeof h.browser>>;
  const ref = { machineId: 'workbox', sessionId: 'work' };
  const row = (client: Browser) => client.msgs.filter(m => m.type === 'active_sessions').at(-1)?.sessions[0];
  const read = (client: Browser, completionId: unknown) => client.send(JSON.stringify({ type: 'read_session_completion', ...ref, completionId }));
  h.owners.setOwner('workbox', 'work', 'bob');
  const machine = await h.machine('workbox', [S('work', { phase: 'waiting' })]);
  const desktop = await h.browser('bob'), mobile = await h.browser('bob'), menu = await h.browser('bob');
  const admin = await h.browser('alice');
  assert.equal(row(desktop).statusPhase, 'permission');
  assert.equal(row(desktop).phase, 'waiting');
  const hook = (hookEvent: string, hookState: string, notificationType?: string) =>
    machine.send(JSON.stringify({ type: 'hook_event', tmuxSession: 'cc-work', hookEvent, hookState, notificationType }));
  hook('PreToolUse', 'done', 'ask_user');
  await waitFor(() => row(menu).statusPhase === 'question', 'native question');
  await machine.sessions([S('work', { phase: 'waiting', mtime: 2 })]);
  assert.equal(row(menu).statusPhase, 'question');
  hook('Stop', 'done');
  await waitFor(() => row(mobile).completionUnread, 'fresh completion');
  const first = row(mobile).completionId;
  assert.equal(typeof first, 'string');
  read(mobile, first);
  for (const client of [desktop, mobile, menu]) {
    await waitFor(() => row(client).completionUnread === false && row(client).statusPhase === 'done', 'shared read receipt');
  }
  assert.equal(row(admin).completionUnread, true);
  hook('UserPromptSubmit', 'running');
  hook('Stop', 'done');
  await waitFor(() => row(menu).completionUnread && row(menu).completionId !== first, 'next completion');
  const second = row(menu).completionId;
  read(menu, first);
  read(menu, {});
  read(menu, null);
  const fresh = await h.browser('bob');
  assert.equal(row(fresh).completionUnread, true);
  read(menu, second);
  await waitFor(() => !row(fresh).completionUnread, 'read second completion');
  await h.restart();
  const reconnected = await h.machine('workbox', [S('work')]);
  assert.equal(row(await h.browser('bob')).completionId, second);
  assert.equal(row(await h.browser('bob')).completionUnread, false);
  assert.equal(row(await h.browser('alice')).completionUnread, true);
  const web = await h.browser('bob');
  await reconnected.call('work', 'agent_ask', { question: 'Continue?' });
  await waitFor(() => row(web).statusPhase === 'question', 'messaging question');
  assert.equal(row(web).askOpen, true);
  assert.ok(row(web).statusAt > 0);
});

test('a burst of status changes is written to session-status.json once, about a second later', async () => {
  const machine = await h.machine('workbox', [S('burst', { phase: 'idle' })]);
  const notifier = h.relay._notifier;
  await waitFor(() => !notifier.dirty, 'snapshot of the new machine written');
  // Count real writes: the relay's own flush still runs, this only notes whether it had anything to write.
  let writes = 0;
  const flush = notifier.flush.bind(notifier);
  notifier.flush = () => { if (notifier.dirty) writes += 1; flush(); };
  const file = join(h.dataDir, 'session-status.json');
  const onDisk = () => JSON.parse(readFileSync(file, 'utf8')).machines.find(([id]: [string]) => id === 'workbox')[1]
    .find(([sid]: [string]) => sid === 'burst')[1].phase;
  try {
    const hook = (hookEvent: string, hookState: string) =>
      machine.send(JSON.stringify({ type: 'hook_event', sessionId: 'burst', hookEvent, hookState }));
    for (let i = 0; i < 10; i += 1) { hook('UserPromptSubmit', 'running'); hook('Stop', 'done'); }
    await machine.sessions([S('burst', { phase: 'waiting' })]);
    const pong = once(machine, 'pong');
    machine.ping();
    await pong;
    assert.equal(writes, 0, '20 hook changes and a list change are still pending');
    assert.equal(onDisk(), 'idle');
    await waitFor(() => writes === 1, 'one batched write');
    assert.equal(onDisk(), 'permission');
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(writes, 1, 'nothing more to write');
  } finally {
    notifier.flush = flush;
  }
});
