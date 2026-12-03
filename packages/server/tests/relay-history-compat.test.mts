import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTaskRelay, waitFor } from './helpers/task-relay.js';

test('older peers can use the live session list without exchanging transcript history', async () => {
  const h = await startTaskRelay({ users: [['alice', 'demo', 'admin']], machines: ['workbox'] });
  try {
    const tab = await h.browser('alice', { capabilities: ['history-subscription/1'] });
    const machine = await h.machine('workbox', []);
    const identity = tab.msgs.find(m => m.type === 'whoami');
    assert.ok(!identity.features.includes('history-subscription/1'));
    tab.send(JSON.stringify({ type: 'history_subscription', visible: true, known: {} }));
    tab.send(JSON.stringify({ type: 'scan_history' }));
    tab.send(JSON.stringify({ type: 'delete_session', machineId: 'workbox', sessionId: 'sample' }));
    tab.send(JSON.stringify({ type: 'list_dir', machineId: 'workbox', path: '/work' }));
    await waitFor(() => machine.msgs.some(m => m.type === 'list_dir'), 'directory request after old commands');
    assert.ok(!machine.msgs.some(m => m.type === 'scan_history' || m.type === 'delete_session'));

    machine.send(JSON.stringify({ type: 'session_history', sessions: [{ sessionId: 'sample', summary: 'example' }] }));
    await machine.sessions([{ sessionId: 'main', cwd: '/work' }]);
    await waitFor(() => tab.msgs.some(m => m.type === 'active_sessions' && m.sessions[0]?.cwd === '/work'), 'live directory');
    assert.ok(!tab.msgs.some(m => m.type.startsWith('session_history') || m.type === 'pty_error'));
  } finally {
    await h.stop();
  }
});
