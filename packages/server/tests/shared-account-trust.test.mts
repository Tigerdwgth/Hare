// packages/server/tests/shared-account-trust.test.mts
// 「信任共用账号」开关（docs/session-messaging.md 4.2 节）的 relay 侧真实行为：
// 真 relay（真 http + ws、真 sql.js 临时库，tests/helpers/task-relay.js），开发机由测试按线上 machine 协议扮演。
//
// 布局：
//   workbox   a1（alice）+ b1（bob）—— 两个人的会话，判为共用账号
//   laptop-a  a2（alice）
//   gpubox1   b2（bob，没共享）、b3（bob，共享给 alice）
// 默认（不信任）：workbox 上发起的请求只能触达本机；打开后可以触达别的机器上**主人自己的 / 共享给主人的**会话，
// 别人的会话照样够不着；关回去立刻恢复限制。全程不重连机器 —— 判权每次请求现算，开关对已连接的机器立即生效。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import helper from './helpers/task-relay.js';

const { startTaskRelay, waitFor, S, to } = helper;

type Ref = { machineId: string; sessionId: string };

let h: any;
let HINT: string;
let workbox: any;
let laptop: any;

const refs = (ls: any): string[] => ls.result.sessions.map((s: any) => s.ref).sort();
const trust = (trusted: unknown, token = h.jwts.admin, machineId = 'workbox') =>
  h.request('PUT', `/api/machines/${machineId}/trust-shared-account`, { token, body: { trusted } });
const send = (target: Ref, text = 'hi') => workbox.call('a1', 'agent_send', { to: [target], text });
const ledgerRow = async (machineId: string) =>
  (await h.request('GET', '/api/machines', { token: h.jwts.admin })).body.machines.find((m: any) => m.machineId === machineId);

before(async () => {
  h = await startTaskRelay({
    users: [['admin', 'admin-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']],
    machines: ['workbox', 'laptop-a', 'gpubox1'],
  });
  // DB_PATH 由 startTaskRelay 设好之后才能载入服务端模块（auth.js 在模块顶层读它）
  HINT = (await import('../agent-identity.js')).default.SHARED_ACCOUNT_HINT;
  h.owners.setOwner('workbox', 'a1', 'alice');
  h.owners.setOwner('workbox', 'b1', 'bob');
  h.owners.setOwner('laptop-a', 'a2', 'alice');
  h.owners.setOwner('gpubox1', 'b2', 'bob');
  h.owners.setOwner('gpubox1', 'b3', 'bob');
  h.owners.addShare('gpubox1', 'b3', 'alice');
  workbox = await h.machine('workbox', [S('a1'), S('b1')]);
  laptop = await h.machine('laptop-a', [S('a2')]);
  await h.machine('gpubox1', [S('b2'), S('b3')]);
});

after(async () => { await h.stop(); });

test('默认不信任：共用账号机器只能触达本机，跨机被拒并给出出路（relay 侧 hint）', async () => {
  const row = await ledgerRow('workbox');
  assert.equal(row.trustSharedAccount, false);
  assert.equal(row.sharedAccount, true, '列表接口标出这台机器此刻被判为共用账号');
  assert.equal((await ledgerRow('laptop-a')).sharedAccount, false);

  const who = await workbox.call('a1', 'agent_whoami');
  assert.equal(who.result.sharedAccount, true);
  assert.equal(who.result.sharedAccountHint, HINT);
  assert.match(HINT, /信任共用账号/);
  assert.match(HINT, /独立的系统账号与 daemon/);

  const ls = await workbox.call('a1', 'agent_list_sessions', { filter: {} });
  assert.deepEqual(refs(ls), ['workbox/a1']);
  assert.equal(ls.result.sharedAccount, true);
  assert.equal(ls.result.sharedAccountHint, HINT);

  const cross = await send(to('laptop-a', 'a2'));
  assert.deepEqual(cross.result.messages, [{ id: null, to: 'laptop-a/a2', status: 'denied', reason: 'shared_account', hint: HINT }]);
  // 本机的别人的会话：照常按主人判权拒绝，不是这条规则挡的，不带原因
  const local = await send(to('workbox', 'b1'));
  assert.deepEqual(local.result.messages, [{ id: null, to: 'workbox/b1', status: 'denied' }]);

  const read = await workbox.call('a1', 'agent_read_output', { target: to('laptop-a', 'a2') });
  assert.equal(read.error.code, 'denied');
  assert.equal(read.error.hint, HINT);

  const task = await workbox.call('a1', 'agent_task_create', { title: '跨机派活', assignTo: to('laptop-a', 'a2') });
  assert.equal(task.error.code, 'not_found');
  assert.equal(task.error.hint, HINT);
});

test('接口：只有管理员能改；trusted 必须是布尔；未登记的机器 404；不带 JWT 401', async () => {
  assert.equal((await trust(true, h.jwts.alice)).status, 403);
  assert.equal((await trust(true, h.jwts.bob)).status, 403);
  assert.equal((await trust(true, null)).status, 401);
  assert.equal((await trust('yes')).status, 400);
  assert.equal((await trust(undefined)).status, 400);
  assert.equal((await trust(true, h.jwts.admin, 'kai-box')).status, 404);
  assert.equal(h.machineTokens.getTrustSharedAccount('workbox'), false, '被拒的请求一个都没改到台账');
});

test('打开后立即生效（不重连）：能列出 / 发给 / 读另一台机器上同一主人的与共享给主人的会话', async () => {
  const put = await trust(true);
  assert.equal(put.status, 200);
  assert.deepEqual(put.body, { ok: true, machineId: 'workbox', trustSharedAccount: true, sharedAccount: true });
  const row = await ledgerRow('workbox');
  assert.equal(row.trustSharedAccount, true);
  assert.equal(row.sharedAccount, true, '仍然是共用账号，只是被信任了');

  const who = await workbox.call('a1', 'agent_whoami');
  assert.equal(who.result.sharedAccount, false);
  assert.ok(!('sharedAccountHint' in who.result), '被信任后不再提示「只能触达本机」');

  const ls = await workbox.call('a1', 'agent_list_sessions', { filter: {} });
  assert.deepEqual(refs(ls), ['gpubox1/b3', 'laptop-a/a2', 'workbox/a1']);
  assert.ok(!('sharedAccount' in ls.result));

  const sent = await send(to('laptop-a', 'a2'), '跨机到了吗');
  const [m] = sent.result.messages;
  assert.equal(m.status, 'queued');
  const deliver = await laptop.deliver((d: any) => d.messageId === m.id);
  assert.equal(deliver.sessionId, 'a2');
  assert.equal(deliver.text, '跨机到了吗');
  assert.deepEqual(deliver.from, { machineId: 'workbox', sessionId: 'a1' });

  // 读输出：pty_capture 转到 laptop-a，由它回结果
  const pending = workbox.call('a1', 'agent_read_output', { target: to('laptop-a', 'a2'), lines: 5 });
  const cap = await waitFor(() => laptop.msgs.find((x: any) => x.type === 'pty_capture' && x.sessionId === 'a2'), 'pty_capture');
  laptop.send(JSON.stringify({ type: 'pty_capture_result', requestId: cap.requestId, text: 'laptop-a 上的输出', phase: 'idle' }));
  const read = await pending;
  assert.equal(read.result.ref, 'laptop-a/a2');
  assert.equal(read.result.text, 'laptop-a 上的输出');

  const shared = await send(to('gpubox1', 'b3'));
  assert.equal(shared.result.messages[0].status, 'queued', '共享给主人的会话可达');

  const task = await workbox.call('a1', 'agent_task_create', { title: '跨机派活', assignTo: to('laptop-a', 'a2') });
  assert.equal(task.result.task.assignee.machineId, 'laptop-a', '任务看板与消息共用同一份判权');
});

test('打开后其余判权一条不放松：别人的、未共享的会话照样够不着（与不存在不区分，也不带共用账号的原因）', async () => {
  const denied = await send(to('gpubox1', 'b2'));
  assert.deepEqual(denied.result.messages, [{ id: null, to: 'gpubox1/b2', status: 'denied' }]);
  const local = await send(to('workbox', 'b1'));
  assert.deepEqual(local.result.messages, [{ id: null, to: 'workbox/b1', status: 'denied' }]);
  const read = await workbox.call('a1', 'agent_read_output', { target: to('gpubox1', 'b2') });
  assert.equal(read.error.code, 'denied');
  assert.equal(read.error.hint, undefined);
  const ghost = await workbox.call('a1', 'agent_read_output', { target: to('gpubox1', 'nope') });
  assert.deepEqual(ghost.error, { ...read.error, message: ghost.error.message });

  // 同一台机器上 bob 的会话：按 bob 的身份判权，碰不到 alice 在别的机器上的会话
  const bobLs = await workbox.call('b1', 'agent_list_sessions', { filter: {} });
  assert.deepEqual(refs(bobLs), ['gpubox1/b2', 'gpubox1/b3', 'workbox/b1']);
  const bobSend = await workbox.call('b1', 'agent_send', { to: [to('laptop-a', 'a2')], text: 'x' });
  assert.deepEqual(bobSend.result.messages, [{ id: null, to: 'laptop-a/a2', status: 'denied' }]);
});

test('关回去立刻恢复「只能触达本机」', async () => {
  const put = await trust(false);
  assert.equal(put.status, 200);
  assert.equal(put.body.trustSharedAccount, false);
  const who = await workbox.call('a1', 'agent_whoami');
  assert.equal(who.result.sharedAccount, true);
  assert.equal(who.result.sharedAccountHint, HINT);
  const ls = await workbox.call('a1', 'agent_list_sessions', { filter: {} });
  assert.deepEqual(refs(ls), ['workbox/a1']);
  const cross = await send(to('laptop-a', 'a2'));
  assert.equal(cross.result.messages[0].reason, 'shared_account');
});

test('只信任不是共用账号的机器：什么都不变；它变成共用账号后也不受限', async () => {
  assert.equal((await trust(true, h.jwts.admin, 'laptop-a')).status, 200);
  try {
    const before = await laptop.call('a2', 'agent_list_sessions', { filter: {} });
    assert.deepEqual(refs(before), ['gpubox1/b3', 'laptop-a/a2', 'workbox/a1']);
    // laptop-a 上又出现一个 bob 的会话 → 判为共用账号，但已信任，跨机照常
    h.owners.setOwner('laptop-a', 'b4', 'bob');
    await laptop.sessions([S('a2'), S('b4')]);
    assert.equal((await ledgerRow('laptop-a')).sharedAccount, true);
    const after = await laptop.call('a2', 'agent_whoami');
    assert.equal(after.result.sharedAccount, false);
    const sent = await laptop.call('a2', 'agent_send', { to: [to('workbox', 'a1')], text: '从 laptop-a 来' });
    assert.equal(sent.result.messages[0].status, 'queued');
  } finally {
    await trust(false, h.jwts.admin, 'laptop-a');
    await laptop.sessions([S('a2')]);
  }
});
