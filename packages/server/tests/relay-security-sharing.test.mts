// packages/server/tests/relay-security-sharing.test.mts
// 共享与改名两处权限缺口（relay-security.test.js 的姊妹篇）：真 HTTP 登录、真 WebSocket（浏览器 JWT / 开发机 token）、
// 真 sql.js 临时库。开发机一端由测试扮演 —— 一条带 x-machine-token 的 WS 连接，收发线上同一套协议。
//   · 共享是「一起看、一起敲」：被共享的人不能停掉主人的进程、删掉主人的对话记录；
//   · 会话改名到一个以前用过的名字：新名上残留的主人、共享名单、置顶、归类都不能被改名后的会话继承。
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import * as folders from '../session-folders.mts';
import type { WireMessage } from './helpers/folder-wire.mts';
// 这个助手自己不读环境变量：服务端模块是在 startTaskRelay() 里设好 DB_PATH 之后才 require 的，可以静态 import
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor, sleep, S } = taskRelay;

/** helpers/task-relay.js 的 track() 给每条连接挂了收件箱 msgs。 */
interface TrackedSocket {
  msgs: WireMessage[];
  send(data: string): void;
}

let h: Awaited<ReturnType<typeof startTaskRelay>>;
let pins: typeof import('../session-pins.js');

before(async () => {
  h = await startTaskRelay({
    users: [['admin', 'admin-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']],
    machines: ['workbox', 'gpubox1', 'laptop-a'],
  });
  pins = (await import('../session-pins.js')).default;
  await pins.init();
});

after(() => h.stop());

const send = (ws: TrackedSocket, msg: object) => ws.send(JSON.stringify(msg));
/** 这条连接最近一次收到的某台机器的会话 id 列表。 */
const listed = (ws: TrackedSocket, machineId: string) =>
  ws.msgs.filter((m) => m.type === 'active_sessions' && m.machineId === machineId).at(-1)?.sessions?.map((s) => s.sessionId);

test('共享进来的人能看、能敲，但停不掉主人的会话、删不了主人的对话记录；主人和管理员可以', async () => {
  h.owners.setOwner('workbox', 'main', 'alice');
  h.owners.addShare('workbox', 'main', 'bob');
  const machine = await h.machine('workbox', [S('main')]);
  const alice = await h.browser('alice');
  const bob = await h.browser('bob');
  const hiding = await h.browser('admin', { ownOnly: true });
  send(alice, { type: 'create_folder', name: '机械臂' });
  const project = await waitFor(() => alice.msgs.filter((m) => m.type === 'project_folders').at(-1)?.folders?.[0], 'alice 的文件夹');
  send(alice, { type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: project.id });

  // 共享照常：bob 敲的字转给开发机
  send(bob, { type: 'terminal_input', machineId: 'workbox', sessionId: 'main', data: 'ls\r' });
  await waitFor(() => machine.msgs.find((m: WireMessage & { data?: string }) => m.type === 'pty_input' && m.data === 'ls\r'), 'bob 的输入转给开发机');

  for (const type of ['stop_terminal', 'delete_session']) {
    send(bob, { type, machineId: 'workbox', sessionId: 'main' });
    await waitFor(() => bob.msgs.find((m: WireMessage & { action?: string }) => m.type === 'pty_error' && m.action === type), `bob 的 ${type} 被拒`);
  }
  // 管理员开着「隐藏他人会话」时同样不能停别人的
  send(hiding, { type: 'stop_terminal', machineId: 'workbox', sessionId: 'main' });
  await waitFor(() => hiding.msgs.find((m: WireMessage & { action?: string }) => m.type === 'pty_error' && m.action === 'stop_terminal'), '隐藏他人会话的管理员被拒');
  await sleep(50);
  assert.equal(machine.msgs.some((m) => m.type === 'pty_kill' || m.type === 'delete_session'), false, '一条都没转给开发机');
  assert.equal(folders.folderOf('alice', 'workbox', 'main'), project.id, '主人的归类原样留着');
  h.relay.refreshSessionLists();
  await waitFor(() => listed(bob, 'workbox')?.includes('main'), 'bob 仍然看得见这个共享会话');

  // 主人能停
  send(alice, { type: 'stop_terminal', machineId: 'workbox', sessionId: 'main' });
  await waitFor(() => machine.msgs.find((m) => m.type === 'pty_kill'), '主人的停止转给开发机');
  h.closeAll();
});

test('管理员（没开隐藏）能停别人的会话', async () => {
  h.owners.setOwner('gpubox1', 'train', 'alice');
  const machine = await h.machine('gpubox1', [S('train')]);
  const admin = await h.browser('admin');
  send(admin, { type: 'stop_terminal', machineId: 'gpubox1', sessionId: 'train' });
  await waitFor(() => machine.msgs.find((m) => m.type === 'pty_kill'), '管理员的停止转给开发机');
  h.closeAll();
});

test('kill 失败只通知发起者，保留观众、置顶与归类；重试等回执和会话消失再确认', async () => {
  const sessionId = 'review';
  const machineId = 'laptop-a';
  const target = { machineId, sessionId };
  h.owners.setOwner(machineId, sessionId, 'alice');
  const folder = folders.createFolder('alice', 'Work')!;
  folders.assignSession('alice', machineId, sessionId, folder.id);
  pins.pin('alice', machineId, sessionId);
  const dev = await h.machine(machineId, [S(sessionId)], { capabilities: ['stop-result/1'] });
  const alice = await h.browser('alice');
  const bob = await h.browser('bob');
  send(alice, { type: 'open_terminal', ...target });
  send(alice, { type: 'stop_terminal', ...target });
  const first = await waitFor(() => dev.msgs.find(m => m.type === 'pty_kill'), 'first stop');
  assert.equal(typeof first.requestId, 'string');
  const reply = { requestId: first.requestId, sessionId, browserId: first.browserId };
  await dev.sessions([]);
  send(dev, { type: 'pty_error', action: 'stop_terminal', code: 'stop_failed',
    params: { detail: 'Permission denied' }, ...reply });
  await waitFor(() => alice.msgs.some(m => m.code === 'stop_failed'), 'stop failure');
  assert.equal(pins.pendingStops(machineId).length, 0);
  assert.equal(alice.msgs.some(m => m.type === 'session_stopped'), false);
  assert.equal(bob.msgs.some(m => m.code === 'stop_failed'), false);
  assert.equal(folders.folderOf('alice', machineId, sessionId), folder.id);
  assert.ok(pins.pinnedAt('alice', machineId, sessionId));
  await dev.sessions([S(sessionId)]);
  send(dev, { type: 'pty_data', sessionId, data: 'ok' });
  await waitFor(() => alice.msgs.some(m => m.type === 'pty_data' && m.data === 'ok'), 'viewer still attached');
  send(alice, { type: 'stop_terminal', ...target });
  const retry = await waitFor(() => dev.msgs.find(m => m.type === 'pty_kill' && m.requestId !== first.requestId), 'retry');
  send(dev, { type: 'pty_killed', sessionId, requestId: retry.requestId });
  await dev.sessions([S(sessionId)]);
  assert.equal(folders.folderOf('alice', machineId, sessionId), folder.id);
  await dev.sessions([]);
  await waitFor(() => alice.msgs.some(m => m.type === 'session_stopped' && m.sessionId === sessionId), 'confirmed stop');
  assert.equal(folders.folderOf('alice', machineId, sessionId), null);
  assert.equal(pins.pinnedAt('alice', machineId, sessionId), null);
  assert.equal(bob.msgs.some(m => m.type === 'session_stopped'), false);
  h.closeAll();
});

test('停止回执途中断线，重连仍在运行的会话保留置顶，后来自行退出也不算停止成功', async () => {
  const machineId = 'laptop-a', sessionId = 'build';
  const capabilities = ['stop-result/1'];
  h.owners.setOwner(machineId, sessionId, 'alice');
  pins.pin('alice', machineId, sessionId);
  const dev = await h.machine(machineId, [S(sessionId)], { capabilities });
  const alice = await h.browser('alice');
  send(alice, { type: 'stop_terminal', machineId, sessionId });
  await waitFor(() => dev.msgs.find(m => m.type === 'pty_kill'), 'stop sent');
  dev.terminate();
  await waitFor(() => !h.relay.machines.has(machineId), 'machine disconnected');
  const next = await h.machine(machineId, [S(sessionId)], { capabilities });
  await waitFor(() => alice.msgs.some(m => m.code === 'stop_interrupted'), 'interrupted stop reported');
  await next.sessions([]);
  assert.equal(pins.pendingStops(machineId).length, 0);
  assert.ok(pins.pinnedAt('alice', machineId, sessionId));
  assert.equal(alice.msgs.some(m => m.type === 'session_stopped'), false);
  h.closeAll();
});

test('共享过的会话退出后，另一个私有会话改成它的名字：旧收件人看不见、打不开；残留的置顶、归类也不继承', async () => {
  // build：alice 的、共享给了 bob，bob 置顶并归了类；它自己退出了（列表里没有了，记录都还在）
  h.owners.setOwner('workbox', 'build', 'alice');
  h.owners.addShare('workbox', 'build', 'bob');
  h.owners.setOwner('workbox', 'scratch', 'alice');
  const bobsFolder = folders.createFolder('bob', 'bob 的');
  assert.ok(bobsFolder);
  folders.assignSession('bob', 'workbox', 'build', bobsFolder.id);
  pins.pin('bob', 'workbox', 'build');
  const machine = await h.machine('workbox', [S('scratch')]);
  const bob = await h.browser('bob');

  // alice 把私有的 scratch 改名成 build（开发机改完 tmux 名后回 session_renamed）
  send(machine, { type: 'session_renamed', oldSessionId: 'scratch', newSessionId: 'build' });
  await machine.sessions([S('build')]);
  h.relay.refreshSessionLists();
  await sleep(50);
  assert.deepEqual(h.owners.getShares('workbox', 'build'), [], '新名上的旧共享名单清掉了');
  assert.equal(h.owners.getOwner('workbox', 'build'), 'alice');
  assert.deepEqual(listed(bob, 'workbox'), [], 'bob 的列表里没有它');
  assert.equal(bob.msgs.some((m) => m.type === 'session_renamed'), false, '改名通知也不发给 bob');
  send(bob, { type: 'open_terminal', machineId: 'workbox', sessionId: 'build' });
  await waitFor(() => bob.msgs.find((m: WireMessage & { action?: string }) => m.type === 'pty_error' && m.action === 'open_terminal'), 'bob 打不开');
  assert.equal(machine.msgs.some((m) => m.type === 'pty_open'), false);
  assert.equal(folders.folderOf('bob', 'workbox', 'build'), null, 'bob 当年的归类不套到新会话上');
  assert.equal(pins.pinnedAt('bob', 'workbox', 'build'), null, 'bob 当年的置顶也不套上去');

  // 落盘的是同一份结果：从库里重新载入，残留的共享不会回来
  await h.owners.init();
  await pins.init();
  assert.deepEqual(h.owners.getShares('workbox', 'build'), []);
  assert.equal(pins.pinnedAt('bob', 'workbox', 'build'), null);
  h.closeAll();
});

test('无主的会话（管理员在开发机上手动建的）改成别人用过的旧名：那个人不能凭残留的归属认领它', async () => {
  h.owners.setOwner('gpubox1', 'eval', 'alice');           // alice 以前的 eval 已经退出
  const machine = await h.machine('gpubox1', [S('adhoc')]);
  const alice = await h.browser('alice');
  send(machine, { type: 'session_renamed', oldSessionId: 'adhoc', newSessionId: 'eval' });
  await machine.sessions([S('eval')]);
  h.relay.refreshSessionLists();
  await sleep(50);
  assert.equal(h.owners.getOwner('gpubox1', 'eval'), null, '新名上残留的主人清掉了，仍是无主');
  assert.deepEqual(listed(alice, 'gpubox1'), []);
  await h.owners.init();
  assert.equal(h.owners.getOwner('gpubox1', 'eval'), null);
  h.closeAll();
});
