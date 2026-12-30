import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import helper from './helpers/test-relay.js';

let h: Awaited<ReturnType<typeof helper.startRelay>>;
before(async () => {
  h = await helper.startRelay({ users: [['alice', 'password'], ['bob', 'password']], machines: ['workbox', 'laptop-a'] });
});
after(() => h.stop());

test('session presentations are acknowledged by foreground browsers, scoped, retained and moved', async () => {
  const session = { machineId: 'workbox', sessionId: 'board' };
  const rows = [helper.S('board'), helper.S('notes')];
  h.owners.claimOwner('workbox', 'board', 'alice');
  h.owners.claimOwner('workbox', 'notes', 'alice');
  const machine = await h.machine('workbox', rows, { capabilities: ['show/1'] });
  const alice = await h.browser('alice'), bob = await h.browser('bob');
  const item = { kind: 'html', target: '/work/board/index.html', title: 'Board' };
  const show = () => machine.call('board', 'agent_show', { item });
  assert.equal((await show()).result.displayed, false);
  assert.equal((await machine.call('absent', 'agent_show', { item })).error.code, 'not_in_session');
  assert.equal((await machine.call('board', 'agent_show', { item: { ...item, target: 17 } })).error.code, 'invalid_message_field');
  const state = await alice.req('show_history', session, ['show_state']);
  assert.equal(state.entries[0].title, 'Board');
  const denied = await bob.req('show_history', session, ['show_result']);
  assert.equal(denied.code, 'session_forbidden');
  assert.ok(!bob.msgs.some(m => m.type === 'show_state'));

  alice.send(JSON.stringify({ type: 'show_view', ...session, active: true }));
  await alice.req('show_history', session, ['show_state']);
  const showing = show();
  const displayed = await helper.waitFor(() => alice.msgs.find(m => m.type === 'show_state' && m.presentationId !== state.presentationId), 'new presentation');
  await alice.req('show_seen', { ...session, presentationId: displayed.presentationId, displayed: true }, ['show_result']);
  assert.equal((await showing).result.displayed, true);
  alice.send(JSON.stringify({ type: 'show_view', ...session, active: false }));
  await alice.req('show_history', session, ['show_state']);
  await alice.req('show_pin', { ...session, target: item.target, pinned: true }, ['show_result']);
  for (let i = 0; i < 22; i++) {
    await machine.call('board', 'agent_show', { item: { ...item, target: '/work/board/' + i + '.html' } });
  }
  const retained = await alice.req('show_history', session, ['show_state']);
  assert.equal(retained.entries.length, 20);
  assert.ok(retained.entries.find((entry: { pinned: boolean }) => entry.pinned).target === item.target);
  machine.send(JSON.stringify({ type: 'session_renamed', oldSessionId: 'board', newSessionId: 'renamed' }));
  await machine.sessions([helper.S('renamed'), helper.S('notes')]);
  await h.restart();
  await h.machine('workbox', [helper.S('renamed')], { capabilities: ['show/1'] });
  const reconnected = await h.browser('alice');
  const again = await reconnected.req('show_history', { ...session, sessionId: 'renamed' }, ['show_state']);
  assert.deepEqual(again.entries, retained.entries);
  assert.equal(again.presentationId, retained.presentationId);
  const recovering = await h.machine('workbox', [], { capabilities: ['show/1', 'stop-result/1'] });
  const renamed = { ...session, sessionId: 'renamed' };
  const history = () => reconnected.req('show_history', renamed, ['show_state']);
  assert.deepEqual((await history()).entries, retained.entries);
  await recovering.sessions([helper.S('renamed')]);
  reconnected.send(JSON.stringify({ type: 'stop_terminal', ...renamed }));
  const stop = await helper.waitFor(() => recovering.msgs.find(m => m.type === 'pty_kill'), 'stop request');
  await recovering.sessions([]);
  assert.deepEqual((await history()).entries, retained.entries);
  recovering.send(JSON.stringify({ type: 'pty_killed', sessionId: 'renamed', requestId: stop.requestId }));
  recovering.send(JSON.stringify({ type: 'active_sessions', sessions: [] }));
  await helper.waitFor(() => reconnected.msgs.some(m => m.type === 'session_stopped' && m.sessionId === 'renamed'), 'stop confirmation');
  const empty = await history();
  assert.deepEqual(empty.entries, []);
});

test('a browser may have two sessions on its screen, and each is confirmed on its own', async () => {
  const left = { machineId: 'workbox', sessionId: 'left' }, right = { machineId: 'workbox', sessionId: 'right' };
  for (const { sessionId } of [left, right]) h.owners.claimOwner('workbox', sessionId, 'alice');
  const machine = await h.machine('workbox', [helper.S('left'), helper.S('right')], { capabilities: ['show/1'] });
  const alice = await h.browser('alice');
  const item = { kind: 'html', target: '/work/left/index.html', title: 'Board' };
  const watch = async (session: typeof left, active: boolean) => {
    alice.send(JSON.stringify({ type: 'show_view', ...session, active }));
    await alice.req('show_history', left, ['show_state']);
  };
  /** Presents in a session and returns the answer the agent is waiting for, with the presentation that the browser received. */
  const present = async ({ sessionId }: typeof left) => {
    const from = alice.msgs.length;
    const answer = machine.call(sessionId, 'agent_show', { item });
    const shown = await helper.waitFor(() => alice.msgs.slice(from).find(m => m.type === 'show_state' && m.sessionId === sessionId && !m.requestId), 'presentation');
    return { answer, presentationId: shown.presentationId };
  };
  await watch(left, true);
  await watch(right, true);

  const first = await present(left), second = await present(right);
  await alice.req('show_seen', { ...left, presentationId: first.presentationId, displayed: true }, ['show_result']);
  assert.equal((await first.answer).result.displayed, true, 'the session that was announced first still counts as on the screen');

  await watch(left, false);
  await alice.req('show_seen', { ...right, presentationId: second.presentationId, displayed: true }, ['show_result']);
  assert.equal((await second.answer).result.displayed, true, 'the other one left the screen while this one was waiting');
  assert.equal((await (await present(left)).answer).result.displayed, false);

  machine.send(JSON.stringify({ type: 'session_renamed', oldSessionId: 'right', newSessionId: 'moved' }));
  await machine.sessions([helper.S('left'), helper.S('moved')]);
  const from = alice.msgs.length;
  await watch(right, false);
  assert.deepEqual(alice.msgs.slice(from).filter(m => m.type === 'pty_error'), [], 'a name that is gone can still be taken off the screen');
});

test('agents attach documents to their own session without presenting them', async () => {
  const session = { machineId: 'workbox', sessionId: 'docs' };
  h.owners.claimOwner('workbox', 'docs', 'alice');
  const machine = await h.machine('workbox', [helper.S('docs')], { capabilities: ['show/1'] });
  assert.ok(machine.msgs.some(m => m.type === 'relay_hello' && m.capabilities.includes('session-docs/1')));
  const alice = await h.browser('alice');
  const docs = (body: object) => machine.call('docs', 'agent_docs', body);
  const plan = { kind: 'md', target: '/work/docs/plan.md', title: 'Plan' };
  const board = { kind: 'html', target: '/work/docs/board/index.html', title: 'Board' };
  assert.deepEqual((await docs({ action: 'list' })).result, { documents: [] });

  await machine.call('docs', 'agent_show', { item: board });
  const attached = (await docs({ action: 'attach', item: plan })).result;
  assert.deepEqual(attached.attached, plan);
  assert.deepEqual(attached.documents.map((d: { target: string }) => d.target), [plan.target]);
  const state = await alice.req('show_history', session, ['show_state']);
  assert.equal(state.presentationTarget, board.target, 'attaching does not present');
  assert.deepEqual(state.entries.map((e: { target: string; pinned: boolean }) => [e.target, e.pinned]),
    [[plan.target, true], [board.target, false]]);

  // 用户在最近展示里挂上的，agent 也能列出来
  await alice.req('show_pin', { ...session, target: board.target, pinned: true }, ['show_result']);
  assert.deepEqual((await docs({ action: 'list' })).result.documents.map((d: { target: string }) => d.target), [plan.target, board.target]);
  for (let i = 0; i < 22; i++) await machine.call('docs', 'agent_show', { item: { ...board, target: `/work/docs/${i}.html` } });
  assert.equal((await docs({ action: 'list' })).result.documents.length, 2, 'attached documents outlive recent shows');

  const detached = (await docs({ action: 'detach', target: plan.target })).result;
  assert.deepEqual(detached.documents.map((d: { target: string }) => d.target), [board.target]);
  assert.equal((await docs({ action: 'detach', target: plan.target })).error.code, 'folder_item_not_found');
  assert.equal((await docs({ action: 'attach', item: { ...plan, target: 'plan.md' } })).error.code, 'invalid_message_field');
  assert.equal((await docs({ action: 'rename' })).error.code, 'invalid_message_field');
  const shared = await h.browser('bob');
  assert.equal((await shared.req('show_history', session, ['show_result'])).code, 'session_forbidden');
});

test('moving a session merges newer destination visits and rebases files inside its workspace', async () => {
  const source = { machineId: 'workbox', sessionId: 'notes' };
  const destination = { machineId: 'laptop-a', sessionId: 'notes' };
  const machines = await Promise.all([source, destination].map(async s => {
    h.owners.claimOwner(s.machineId, s.sessionId, 'alice');
    return h.machine(s.machineId, [helper.S(s.sessionId)]);
  }));
  const note = { target: '/work/report.md', kind: 'md', title: 'Report' };
  await machines[0].call('notes', 'agent_show', { item: note });
  const browser = await h.browser('alice');
  await browser.req('show_pin', { ...source, target: note.target, pinned: true }, ['show_result']);
  const web = { target: 'https://relay.example.com/notes', kind: 'web', title: 'Notes' };
  await machines[1].call('notes', 'agent_show', { item: web });
  const current = await browser.req('show_history', destination, ['show_state']);
  h.relay.shows.move(source, destination, '/work', '/projects');
  const history = await browser.req('show_history', destination, ['show_state']);
  assert.deepEqual(history.entries.map((e: any) => [e.target, e.pinned]), [[web.target, false], ['/projects/report.md', true]]);
  assert.equal(history.presentationId, current.presentationId);
  assert.deepEqual((await browser.req('show_history', source, ['show_state'])).entries, []);
});
