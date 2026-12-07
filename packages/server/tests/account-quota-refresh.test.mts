import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import harness from './helpers/task-relay.js';

type Relay = Awaited<ReturnType<typeof harness.startTaskRelay>>;
type Machine = Awaited<ReturnType<Relay['machine']>>;
type Browser = Awaited<ReturnType<Relay['browser']>>;
const capability = { capabilities: ['quota/1'] };
let h: Relay;
before(async () => {
  h = await harness.startTaskRelay({ users: [['alice', 'demo', 'admin'], ['bob', 'demo']], machines: ['workbox', 'laptop-a', 'gpubox1'] });
});
after(async () => { await h.stop(); });

const refresh = (ws: Browser, force?: boolean) => ws.send(JSON.stringify({ type: 'account_quota_refresh', ...(force && { force }) }));
const forwarded = (m: Machine) => m.msgs.filter(msg => msg.type === 'account_quota_refresh');
const snapshots = (b: Browser) => b.msgs.filter(msg => msg.type === 'account_quota').length;

// 浏览器在同一条连接上再发一条会转给开发机的消息：它到了，说明前面那条刷新 relay 已经处理完（包括决定不转发）
async function barrier(b: Browser, m: Machine, id: string) {
  b.send(JSON.stringify({ type: 'list_dir', machineId: m.machineId, path: '/work/' + id, requestId: id }));
  await harness.waitFor(() => m.msgs.some(msg => msg.type === 'list_dir' && msg.path === '/work/' + id), 'browser message barrier');
}

test('ordinary quota refreshes reach each capable machine at most once a minute; force always does', async () => {
  const alice = await h.browser('alice');
  const bob = await h.browser('bob');
  const work = await h.machine('workbox', [], capability);
  const old = await h.machine('gpubox1', []);

  refresh(alice);
  await harness.waitFor(() => forwarded(work).length === 1, 'first interaction');
  assert.deepEqual(forwarded(work), [{ type: 'account_quota_refresh' }]);

  // 另一个人一分钟内再点开：用 relay 已有的数据，不再去问开发机
  refresh(bob);
  await barrier(bob, work, 'bob-throttled');
  assert.equal(forwarded(work).length, 1);

  // 新连上的开发机没被问过，照常转发
  const laptop = await h.machine('laptop-a', [], capability);
  refresh(bob);
  await harness.waitFor(() => forwarded(laptop).length === 1, 'machine not asked yet');
  await barrier(bob, work, 'bob-new-machine');
  assert.equal(forwarded(work).length, 1);

  refresh(alice, true);
  await harness.waitFor(() => forwarded(work).length === 2 && forwarded(laptop).length === 2, 'forced refresh');
  assert.deepEqual(forwarded(old), [], 'daemons without quota/1 are never asked');

  // 重连不算互动，也不清掉限流
  const replacement = await h.machine('workbox', [], capability);
  refresh(bob);
  await barrier(bob, replacement, 'after-reconnect');
  assert.deepEqual(forwarded(replacement), []);
});

test('a forced refresh with no machine to ask answers with the current snapshot', async () => {
  await h.restart();
  const bob = await h.browser('bob');
  await harness.waitFor(() => snapshots(bob) === 1, 'snapshot on connect');
  refresh(bob, true);
  await harness.waitFor(() => snapshots(bob) === 2, 'snapshot ends the refresh');
  refresh(bob);
  const work = await h.machine('workbox', []);
  await barrier(bob, work, 'ordinary-no-machine');
  assert.equal(snapshots(bob), 2, 'an ordinary refresh needs no answer');
});
