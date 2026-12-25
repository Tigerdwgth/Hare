// packages/server/tests/session-titles.test.mts
// Session titles in the relay (docs/session-folders.md, "Session titles"): real relay, real sign-in tickets, real WebSocket
// connections. The dev machine is a connection that speaks the daemon's protocol.
import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor, S } = taskRelay;
type Relay = Awaited<ReturnType<typeof startTaskRelay>>;

const BASE = ['messaging/1', 'tasks/1', 'stats/1'];
const TITLES = { capabilities: [...BASE, 'titles/1'] };
const AUTO = 'new-claude-1766490001234';
let h: Relay;

before(async () => {
  h = await startTaskRelay({ users: [['alice', 'alice-pass'], ['bob', 'bob-pass'], ['kai', 'kai-pass']], machines: ['workbox', 'laptop-a'] });
  h.relay.localDocs.store.init(h.dataDir);
});
after(() => h.stop());
afterEach(() => h.closeAll());

const titled = (id: string, title: string, extra = {}) => S(id, { title, titleSource: 'auto', agentTitle: title, ...extra });
const own = (username: string, ...ids: string[]) => { for (const id of ids) h.owners.setOwner('workbox', id, username); };
const got = (socket: { msgs: any[] }, type: string) => socket.msgs.filter(m => m.type === type);
const send = (socket: { send(text: string): void }, message: object) => socket.send(JSON.stringify(message));
const choose = (sessionId: string, source: unknown, extra = {}) =>
  ({ type: 'set_title_source', machineId: 'workbox', sessionId, source, requestId: `r-${sessionId}-${source}`, ...extra });

test('the title fields of a row reach the people who may see the session, and nobody else', async () => {
  own('alice', AUTO, 'work');
  const rows = [titled(AUTO, 'Fix the login page'), S('work', { agentTitle: 'Plan the release' })];
  const machine = await h.machine('workbox', rows, TITLES);
  const alice = await h.browser('alice'), bob = await h.browser('bob');
  const listed = got(alice, 'active_sessions').at(-1).sessions;
  assert.deepEqual(listed.map((s: any) => [s.sessionId, s.title, s.titleSource, s.agentTitle]),
    [[AUTO, 'Fix the login page', 'auto', 'Fix the login page'], ['work', undefined, undefined, 'Plan the release']]);
  await machine.sessions([S(AUTO, { agentTitle: 'Fix the login page' }), rows[1]!]);
  await waitFor(() => !('title' in got(alice, 'active_sessions').at(-1).sessions[0]), 'the title goes away');
  assert.doesNotMatch(JSON.stringify(bob.msgs), /login page|Plan the release/);
});

test('set_title_source follows the rule of rename_session', async () => {
  own('alice', 'work');
  h.owners.addShare('workbox', 'work', 'bob');
  const machine = await h.machine('workbox', [S('work', { agentTitle: 'Plan the release' })], TITLES);
  const alice = await h.browser('alice'), bob = await h.browser('bob'), kai = await h.browser('kai');

  send(kai, choose('work', 'agent'));
  await waitFor(() => got(kai, 'title_source_error').length, 'the refusal');
  assert.deepEqual(got(kai, 'title_source_error'), [{ type: 'title_source_error', machineId: 'workbox', sessionId: 'work', requestId: 'r-work-agent', code: 'session_forbidden' }]);
  // Same answer to the same person for the older message
  send(kai, { type: 'rename_session', machineId: 'workbox', sessionId: 'work', newName: 'mine' });
  await waitFor(() => got(kai, 'pty_error').some(m => m.code === 'session_forbidden'), 'rename refused');

  for (const bad of [choose('work', 'other'), choose('work', undefined), choose('work', ['agent']), choose('work', 'agent', { requestId: undefined })]) send(alice, bad);
  send(alice, choose('work', 'agent', { smuggled: 'x' }));
  await waitFor(() => got(machine, 'set_title_source').length === 1, 'the owner');
  send(bob, choose('work', 'hare'));
  await waitFor(() => got(machine, 'set_title_source').length === 2, 'both allowed choices');
  assert.deepEqual(got(machine, 'set_title_source'), [
    { type: 'set_title_source', sessionId: 'work', source: 'agent', requestId: 'r-work-agent' },
    { type: 'set_title_source', sessionId: 'work', source: 'hare', requestId: 'r-work-hare' },
  ]);
  assert.deepEqual([...got(alice, 'title_source_error'), ...got(bob, 'title_source_error')], []);
});

test('a machine that is too old or offline is reported to the person who asked', async () => {
  own('alice', 'work');
  const machine = await h.machine('workbox', [S('work')], { capabilities: BASE });
  const alice = await h.browser('alice'), kai = await h.browser('kai');
  send(alice, choose('work', 'agent'));
  await waitFor(() => got(alice, 'title_source_error').length === 1, 'too old');
  machine.close();
  await waitFor(() => !h.relay.machines.has('workbox'), 'offline');
  send(alice, choose('work', 'hare'));
  await waitFor(() => got(alice, 'title_source_error').length === 2, 'offline answer');
  assert.deepEqual(got(alice, 'title_source_error').map(m => [m.requestId, m.code, m.params]),
    [['r-work-agent', 'title_source_unsupported', undefined], ['r-work-hare', 'machine_offline', { machineId: 'workbox' }]]);
  assert.deepEqual([got(machine, 'set_title_source'), got(kai, 'title_source_error')], [[], []]);
});

test('typing the id of a session that shows a title reaches a new daemon only', async () => {
  own('alice', 'work');
  const rename = { type: 'rename_session', machineId: 'workbox', sessionId: 'work', newName: ' work ' };
  for (const [capabilities, forwarded] of [[TITLES.capabilities, [rename]], [BASE, []]] as const) {
    const machine = await h.machine('workbox', [titled('work', 'Plan the release')], { capabilities: [...capabilities] });
    const alice = await h.browser('alice');
    send(alice, rename);
    await waitFor(() => got(alice, 'session_action_succeeded').length === 1, 'answered once');
    // A message the machine must see: everything sent before it has arrived by then
    send(alice, { ...rename, newName: 'other' });
    await waitFor(() => got(machine, 'rename_session').some(m => m.newName === 'other'), 'the marker');
    assert.deepEqual(got(machine, 'rename_session').slice(0, -1), forwarded);
    // The daemon's answer to "other" goes to the asker: the forwarded id did not take a place in the queue
    send(machine, { type: 'rename_error', sessionId: 'work', code: 'rename_name_taken', params: { name: 'other' } });
    await waitFor(() => got(alice, 'rename_error').length === 1, 'the answer');
    h.closeAll();
    await waitFor(() => !h.relay.machines.size, 'closed');
  }
});

test('agents see the title of a session, find it by title, and only on a daemon that knows titles', async () => {
  own('alice', AUTO, 'work', 'plain');
  h.owners.setOwner('laptop-a', 'old-daemon', 'alice');
  h.owners.setOwner('workbox', 'secret', 'bob');
  const rows = [titled(AUTO, 'Fix the login page'), S('work', { agentTitle: 'Plan the release' }), S('plain'), titled('secret', 'Login for bob')];
  const machine = await h.machine('workbox', rows, TITLES);
  const old = await h.machine('laptop-a', [S('old-daemon')], { capabilities: BASE });

  const list = (await machine.call('plain', 'agent_list_sessions')).result.sessions;
  assert.deepEqual(list.filter((s: any) => 'title' in s).map((s: any) => [s.ref, s.title]), [[`workbox/${AUTO}`, 'Fix the login page']]);
  const found = async (query: string) => (await machine.call('plain', 'agent_list_sessions', { filter: { query } })).result.sessions.map((s: any) => s.sessionId);
  assert.deepEqual(await found('LOGIN'), [AUTO]);
  assert.deepEqual(await found('release'), [], 'a title that is not shown does not match');
  assert.equal((await machine.call(AUTO, 'agent_whoami')).result.title, 'Fix the login page');
  assert.equal('title' in (await machine.call('work', 'agent_whoami')).result, false);

  const seenByOld = (await old.call('old-daemon', 'agent_list_sessions')).result.sessions;
  assert.deepEqual(seenByOld.map((s: any) => s.sessionId).sort(), [AUTO, 'old-daemon', 'plain', 'work'].sort());
  assert.doesNotMatch(JSON.stringify(seenByOld), /title|login page/);
  assert.deepEqual((await old.call('old-daemon', 'agent_list_sessions', { filter: { query: 'login' } })).result.sessions, []);
});

test('a renamed session can still change its comments, and open documents show the new name', async () => {
  const file = '/w/work/notes.md';
  own('alice', 'work', 'other');
  const machine = await h.machine('workbox', [S('work'), S('other')], { capabilities: [...TITLES.capabilities, 'local-docs/1'] });
  machine.on('message', (raw: Buffer) => {
    const m = JSON.parse(raw.toString());
    if (m.type === 'local_doc_check') send(machine, { type: 'local_doc_checked', requestId: m.requestId, path: m.path });
  });
  const alice = await h.browser('alice');
  const document = (body: object) => alice.req('doc_annotation', { machineId: 'workbox', path: file, ...body }, ['doc_annotation_result']);
  const quote = { exact: 'release', prefix: '', suffix: '', start: 0 };
  assert.equal((await document({ action: 'create', quote, text: 'Check this' })).ok, true);
  const [thread] = (await document({ action: 'subscribe' })).threads;
  const reply = (from: string, text: string) => machine.call(from, 'agent_annotation',
    { action: 'reply', documentMachine: 'workbox', path: file, threadId: thread.id, text });
  assert.ok((await reply('work', 'Checked')).result);
  assert.ok((await reply('other', 'Me too')).result);

  send(machine, { type: 'session_renamed', oldSessionId: 'work', newSessionId: 'api' });
  const authors = () => got(alice, 'doc_annotations').at(-1)?.threads[0].comments.map((c: any) => [c.author.name, c.author.sessionId]);
  await waitFor(() => authors()?.[1]?.[1] === 'api', 'the open document follows');
  assert.deepEqual(authors(), [['alice', ''], ['api', 'api'], ['other', 'other']]);

  const { store } = h.relay.localDocs;
  const { id, author } = store.list('workbox', file)[0]!.comments[1]!;
  const edited = store.change('workbox', file, author, { action: 'edit', threadId: thread.id, commentId: id, text: 'Checked twice' });
  assert.equal(edited[0]!.comments[1]!.text, 'Checked twice');
  store.init(h.dataDir);
  assert.deepEqual(store.list('workbox', file), edited, 'on disk as well');
  assert.throws(() => store.change('workbox', file, { ...author, sessionId: 'work' }, { action: 'delete', threadId: thread.id, commentId: id }), { code: 'annotation_forbidden' });
});
