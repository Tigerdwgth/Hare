import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTaskRelay, S, waitFor } from './helpers/task-relay.js';

test('old browser scrolls an authorized legacy session before input and skips zmx-only daemons', async () => {
  const h = await startTaskRelay({ users: [['alice', 'demo', 'admin'], ['bob', 'demo']], machines: ['workbox', 'laptop-a'] });
  try {
    const browser = await h.browser('bob');
    for (const machineId of ['workbox', 'laptop-a']) {
      const legacy = machineId === 'workbox';
      h.owners.setOwner(machineId, 'mine', 'bob');
      h.owners.setOwner(machineId, 'private', 'alice');
      const machine = await h.machine(machineId, [S('mine'), S('private')], {
        capabilities: legacy ? [] : ['zmx-only/1'],
      });
      for (const sessionId of ['private', 7, 'mine']) {
        browser.send(JSON.stringify({ type: 'scroll_to_bottom', machineId, sessionId }));
      }
      browser.send(JSON.stringify({ type: 'terminal_input', machineId, sessionId: 'mine', data: 'x' }));
      await waitFor(() => machine.msgs.find(m => m.type === 'pty_input'), 'input received');
      const terminal = machine.msgs.filter(m => ['pty_scroll_bottom', 'pty_input'].includes(m.type));
      assert.deepEqual(terminal.map(m => [m.type, m.sessionId]), [
        ...(legacy ? [['pty_scroll_bottom', 'mine']] : []), ['pty_input', 'mine'],
      ]);
      if (legacy) assert.ok(terminal[0].browserId);
      await waitFor(() => browser.msgs.find(m => m.action === 'scroll_to_bottom' &&
        m.machineId === machineId && m.sessionId === 'private' && m.code === 'session_forbidden'), 'access denied');
    }
  } finally { await h.stop(); }
});
