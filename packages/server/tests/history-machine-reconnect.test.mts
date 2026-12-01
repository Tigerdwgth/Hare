import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { startTaskRelay, waitFor } from './helpers/task-relay.js';

let h: Awaited<ReturnType<typeof startTaskRelay>>;
before(async () => {
  h = await startTaskRelay({users: [['alice', 'demo', 'admin']], machines: ['workbox']});
});
after(() => h.stop());

for (const visible of [true, false]) {
  test(`reconnected machine restores unchanged history while search is ${visible ? 'visible' : 'suspended'}`, async () => {
    try {
      let machine = await h.machine('workbox', []);
      const tab = await h.browser('alice', {capabilities: ['history-subscription/1']});
      const subscribe = (show: boolean, known = {}) =>
        tab.send(JSON.stringify({type: 'history_subscription', visible: show, known}));
      const report = () => machine.send(JSON.stringify({type: 'session_history', sessions: [{sessionId: 'sample'}]}));
      const scan = () => machine.msgs.some(m => m.type === 'scan_history');
      subscribe(true);
      await waitFor(scan, 'initial scan');
      report();
      const first = await waitFor(() => tab.msgs.find(m => m.type === 'session_history'), 'first snapshot');
      if (!visible) {
        const count = tab.msgs.length;
        subscribe(false, {workbox: first.revision});
        tab.send(JSON.stringify({type: 'list_tasks'}));
        await waitFor(() => tab.msgs.slice(count).some(m => m.type === 'tasks'), 'suspended subscription');
      }
      machine.close();
      await waitFor(() => tab.msgs.some(m => m.type === 'machine_list' && !m.machines.length), 'offline machine');
      const offset = tab.msgs.length;
      machine = await h.machine('workbox', []);
      if (!visible) {
        assert.equal(scan(), false);
        subscribe(true);
      }
      await waitFor(scan, 'scan reconnected machine');
      report();
      const next = await waitFor(() => tab.msgs.slice(offset).find(m => m.type.startsWith('session_history')), 'restored snapshot');
      assert.deepEqual(next, first);
    } finally {
      h.closeAll();
      await waitFor(() => !h.relay.getMachine('workbox') && !h.relay.browsers.size, 'disconnected peers');
    }
  });
}
