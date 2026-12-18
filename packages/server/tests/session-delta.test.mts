import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { startTaskRelay, S, waitFor } from './helpers/task-relay.js';

test('session-delta/1 sends scoped snapshots on connect and patches only the visible rows in wire order', async () => {
  const cap = 'session-delta/1';
  const h = await startTaskRelay({ users: [['alice', 'demo', 'admin'], ['bob', 'demo']], machines: ['workbox', 'laptop-a'] });
  try {
    const rows = ['one', 'two', 'three'].map(id => S(id));
    for (const id of ['one', 'three']) h.owners.setOwner('workbox', id, 'bob');
    const machine = await h.machine('workbox', rows, { capabilities: [cap] });
    // h.machine() waits on the relay's own state; relay_hello may still be in flight to the machine socket.
    const hello = await waitFor(() => machine.msgs.find(m => m.type === 'relay_hello'), 'relay_hello');
    assert.ok(hello.capabilities.includes(cap));
    const bob = await h.browser('bob', { capabilities: [cap] });
    const first = await waitFor(() => bob.msgs.find(m => m.type === 'active_sessions'), 'initial snapshot');
    assert.deepEqual(first.sessions.map((s: { sessionId: string }) => s.sessionId), ['one', 'three']);
    const combined = await waitFor(() => bob.msgs.find(m => m.type === 'session_list_current'), 'aggregate references scoped snapshots');
    assert.deepEqual(combined.machines, ['workbox']);
    assert.ok(bob.msgs.indexOf(combined) > bob.msgs.indexOf(first));
    assert.ok(!bob.msgs.some(m => m.type === 'session_list'));
    assert.equal(machine.msgs.filter(m => m.type === 'scan_active').length, 0);
    const oldBrowser = await h.browser('alice');
    assert.equal(oldBrowser.msgs.find(m => m.type === 'session_list').sessions.length, 3);
    const patch = (length: number, changes: unknown[]) => machine.send(JSON.stringify({ type: 'active_sessions_delta', length, changes }));
    // Invalid indices, missing appended rows and malformed entries cannot alter the relay base.
    patch(3, [[-1, rows[0]]]);
    patch(5, [[4, rows[0]]]);
    patch(3, [[1, null]]);
    patch(3, [[2, { ...rows[2], isRunning: true }]]);
    const visible = await waitFor(() => bob.msgs.find(m => m.type === 'active_sessions_delta'), 'visible delta');
    assert.deepEqual(visible.changes.map(([index, row]: [number, { sessionId: string }]) => [index, row.sessionId]), [[1, 'three']]);
    assert.equal(visible.length, 2);
    const full = await waitFor(() => oldBrowser.msgs.find(m => m.type === 'active_sessions' && m.sessions[2]?.isRunning), 'old browser snapshot');
    assert.equal(full.sessions.length, 3);
    const reconnect = await h.browser('bob', { capabilities: [cap] });
    const resumed = await waitFor(() => reconnect.msgs.find(m => m.type === 'active_sessions'), 'reconnected snapshot');
    assert.deepEqual(resumed.sessions, [first.sessions[0], visible.changes[0][1]]);
    const mark = bob.msgs.length;
    patch(1, []);
    const shrink = await waitFor(() => bob.msgs.slice(mark).find(m => m.type === 'active_sessions_delta'), 'shorter list');
    assert.deepEqual([shrink.length, shrink.changes], [1, []]);
    assert.deepEqual(h.relay.getMachine('workbox').sessions, rows.slice(0, 1));

    const oldMachine = new WebSocket(`ws://127.0.0.1:${h.port}/ws`, {
      headers: { 'x-machine-token': h.tokens['laptop-a'], 'x-machine-id': 'laptop-a' },
    });
    try {
      await once(oldMachine, 'open');
      oldMachine.send(JSON.stringify({ type: 'session_list', sessions: [{ id: 'early' }] }));
      await waitFor(() => h.relay.getMachine('laptop-a').sessions.length, 'early legacy rows');
      const joining = await h.browser('alice', { capabilities: [cap] });
      const aggregate = await waitFor(() => joining.msgs.find(m => m.type === 'session_list'), 'aggregate before first active report');
      assert.deepEqual(aggregate.sessions.map((s: { machineId: string }) => s.machineId), ['workbox', 'laptop-a']);
      oldMachine.send(JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'early' }] }));
      await waitFor(() => joining.msgs.find(m => m.type === 'active_sessions' && m.machineId === 'laptop-a'), 'first legacy active report');
    } finally { oldMachine.terminate(); }
  } finally { await h.stop(); }
});
