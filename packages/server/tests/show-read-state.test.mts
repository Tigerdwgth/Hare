import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import helper from './helpers/task-relay.js';

let h: Awaited<ReturnType<typeof helper.startTaskRelay>>;
before(async () => {
  h = await helper.startTaskRelay({ users: [['alice', 'password'], ['bob', 'password']], machines: ['workbox'] });
});
after(() => h.stop());

const session = { machineId: 'workbox', sessionId: 'board' };
const item = { target: '/work/board.md', kind: 'md', title: 'Board' };
type Browser = Awaited<ReturnType<typeof h.browser>>;
const history = (client: Browser) => client.req('show_history', session, ['show_state']);
const acknowledge = (client: Browser, presentationId: string, displayed: boolean) =>
  client.req('show_seen', { ...session, presentationId, displayed }, ['show_result']);

test('foreground devices receive the presentation before the first receipt, and seen follows only that user', async () => {
  h.owners.claimOwner(session.machineId, session.sessionId, 'alice');
  h.owners.addShare(session.machineId, session.sessionId, 'bob');
  const machine = await h.machine(session.machineId, [helper.S(session.sessionId)]);
  const [desktop, laptop, background, shared] = await Promise.all(['alice', 'alice', 'alice', 'bob'].map(u => h.browser(u)));
  for (const client of [desktop, laptop]) {
    client.send(JSON.stringify({ type: 'show_view', ...session, active: true }));
    await history(client);
  }
  const presenting = machine.call(session.sessionId, 'agent_show', { item });
  const event = await helper.waitFor(() => desktop.msgs.find(m => m.type === 'show_state' && m.presentationId), 'desktop presentation');
  assert.equal(event.seen, false);
  const { presentationId } = event;
  await acknowledge(desktop, presentationId, true);
  assert.equal((await presenting).result.displayed, true);
  for (const client of [laptop, background]) {
    await history(client);
    const states = client.msgs.filter(m => m.presentationId === presentationId && m.type === 'show_state' && !m.requestId);
    assert.deepEqual(states.map(m => m.seen), [false, true]);
    assert.ok(states.every(m => !('seenBy' in m)));
  }
  assert.equal((await history(shared)).seen, false);

  await h.restart();
  const restored = await h.machine(session.machineId, [helper.S(session.sessionId)]);
  const freshTab = await h.browser('alice'), phone = await h.browser('bob');
  assert.equal((await history(freshTab)).seen, true);
  assert.equal((await history(phone)).seen, false);
  await acknowledge(phone, presentationId, false);
  assert.equal((await history(await h.browser('bob'))).seen, true);

  await restored.call(session.sessionId, 'agent_show', { item });
  const next = await history(freshTab);
  assert.notEqual(next.presentationId, presentationId);
  await acknowledge(freshTab, presentationId, true);
  assert.equal((await history(freshTab)).seen, false);
  assert.equal((await history(phone)).seen, false);
});

test('v1 presentation history and its pending item survive the on-disk migration', async () => {
  h.owners.claimOwner(session.machineId, session.sessionId, 'alice');
  const file = path.join(h.dataDir, 'session-shows.json');
  const entry = { ...item, at: 1, pinned: true };
  const state = { ...session, presentationId: 'earlier', presentationTarget: item.target, entries: [entry] };
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: [state] }));
  await h.restart();
  await h.machine(session.machineId, [helper.S(session.sessionId)]);
  const browser = await h.browser('alice');
  const pending = await history(browser);
  assert.deepEqual(pending.entries, [entry]);
  assert.equal(pending.presentationId, state.presentationId);
  assert.equal(pending.seen, false);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 2);
});
