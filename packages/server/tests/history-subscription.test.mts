import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTaskRelay, waitFor } from './helpers/task-relay.js';

test('history subscription restores the current authorized view after hiding and reconnecting', async () => {
  const h = await startTaskRelay({users: [['alice', 'demo', 'admin'], ['bob', 'demo']], machines: ['workbox']});
  try {
    h.owners.setOwner('workbox', 'sample', 'bob');
    const machine = await h.machine('workbox', []);
    const capabilities = ['history-subscription/1'];
    const tab = await h.browser('alice', {capabilities});
    assert.ok(tab.msgs.find(m => m.type === 'whoami').features.includes(capabilities[0]));
    const subscribe = (ws: typeof tab, visible: boolean, known = {}) =>
      ws.send(JSON.stringify({type: 'history_subscription', visible, known}));
    const sendRows = () => machine.send(JSON.stringify({type: 'session_history', sessions: [{sessionId: 'sample'}]}));
    assert.equal(machine.msgs.some(m => m.type === 'scan_history'), false);
    subscribe(tab, true);
    await waitFor(() => machine.msgs.some(m => m.type === 'scan_history'), 'requested scan');
    sendRows();
    const first = await waitFor(() => tab.msgs.find(m => m.type === 'session_history'), 'initial history');
    assert.equal(first.sessions.length, 1);
    assert.equal(typeof first.revision, 'string');
    subscribe(tab, false);
    const offset = tab.msgs.length;
    tab.send(JSON.stringify({type: 'list_tasks', requestId: 'subscribed'}));
    await waitFor(() => tab.msgs.slice(offset).find(m => m.type === 'tasks'), 'hidden');
    sendRows();
    machine.send(JSON.stringify({type: 'hook_event', sessionId: 'sample'}));
    await waitFor(() => tab.msgs.find(m => m.type === 'hook_event'), 'live hook while hidden');
    assert.equal(tab.msgs.filter(m => m.type.startsWith('session_history')).length, 1);
    const resumed = await h.browser('alice', {capabilities});
    const scanCount = () => machine.msgs.filter(m => m.type === 'scan_history').length;
    const previous = scanCount();
    subscribe(resumed, true, {workbox: first.revision});
    await waitFor(() => scanCount() > previous, 'revalidate previous view');
    sendRows();
    await waitFor(() => resumed.msgs.some(m => m.type === 'session_history_current'), 'unchanged acknowledgement');
    const changedScope = await h.browser('alice', {ownOnly: true, capabilities});
    const last = scanCount();
    subscribe(changedScope, true, {workbox: first.revision});
    await waitFor(() => scanCount() > last, 'revalidate new scope');
    sendRows();
    assert.deepEqual((await waitFor(() => changedScope.msgs.find(m => m.type === 'session_history'), 'scoped history')).sessions, []);
    machine.close();
    await waitFor(() => !h.relay.getMachine('workbox'), 'machine offline');
    subscribe(tab, true);
    const lastReport = await waitFor(() => tab.msgs.slice(offset).find(m => m.type === 'session_history'), 'last report before disconnect');
    assert.deepEqual(lastReport.sessions, first.sessions);
  } finally {
    await h.stop();
  }
});
