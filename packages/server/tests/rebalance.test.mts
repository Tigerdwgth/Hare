import { test } from 'node:test';
import assert from 'node:assert/strict';
import harness from './helpers/task-relay.js';
import protocol from '../../../lib/messaging/protocol.js';

test('only sustained overload recommends an owned idle conversation to a supported healthy target', async () => {
  const h = await harness.startTaskRelay({ machines: ['workbox', 'laptop-a'], users: [['alice', 'alice-pass'], ['bob', 'bob-pass']] });
  try {
    const caps = { capabilities: ['tasks/1', protocol.MIGRATE_CAPABILITY, 'stats/1', 'messaging/1'] };
    h.owners.setOwner('workbox', 'worker', 'alice');
    h.owners.setOwner('workbox', 'coordinator', 'alice');
    h.machineTokens.setDefaultOwner('laptop-a', 'alice');
    const sessions = [harness.S('worker', { conversationId: 'test-conversation' }), harness.S('coordinator')];
    const src = await h.machine('workbox', sessions, caps);
    const dst = await h.machine('laptop-a', [], caps);
    const alice = await h.browser('alice');
    const bob = await h.browser('bob');
    const initial = Date.now() - 125_000;
    const send = (ws: typeof src, at: number, util: number) => ws.send(JSON.stringify({
      type: 'machine_stats', at, cpu: { cores: 8, util }, mem: { availMB: 8000, totalMB: 16000 }, agents: { claude: '2.0.0' },
    }));
    const stats = (client: typeof alice, at: number) =>
      harness.waitFor(() => client.msgs.find(m => m.type === 'machine_stats' && m.machineId === 'workbox' && m.stats.at === at), 'machine_stats');
    send(dst, Date.now(), 0.1);
    send(src, initial, 0.98);
    assert.deepEqual((await stats(alice, initial)).rebalanceSuggestions, []);
    send(src, initial + 60_000, 0.98);
    send(src, initial + 120_000, 0.98);
    assert.deepEqual((await stats(alice, initial + 120_000)).rebalanceSuggestions, [{ machineId: 'workbox', sessionId: 'worker', to: 'laptop-a' }]);
    assert.deepEqual((await stats(bob, initial + 120_000)).rebalanceSuggestions, []);
    const recommend = (sid: string) => src.call(sid, 'agent_suggest_target', { purpose: 'migrate' });
    assert.deepEqual((await recommend('coordinator')).result.rebalanceSuggestions, [{ machineId: 'workbox', sessionId: 'worker', to: 'laptop-a' }]);
    assert.deepEqual((await recommend('worker')).result.rebalanceSuggestions, []);
    h.owners.setOwner('workbox', 'other', 'bob');
    await src.sessions([...sessions, harness.S('other')]);
    assert.deepEqual((await recommend('coordinator')).result.rebalanceSuggestions, []);
    send(src, initial + 121_000, 0.3);
    assert.deepEqual((await stats(alice, initial + 121_000)).rebalanceSuggestions, []);
  } finally { await h.stop(); }
});
