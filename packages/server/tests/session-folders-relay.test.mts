// packages/server/tests/session-folders-relay.test.mts
// 项目文件夹走真 relay：真 HTTP 登录、真 WebSocket（浏览器 JWT / 开发机 token）、真 sql.js 临时库、
// 真 project-folders.json（临时数据目录）。开发机一端由测试扮演 —— 一条带 x-machine-token 的 WS 连接，
// 报的是 lib/ws-client 线上同一套 active_sessions / folders。
// 存储语义与逐条鉴权在 session-folders.test.mts；这里验的是跨连接、重启、机器上下线这些「活」的部分。
// 每条用例从空的项目文件夹开始、自己准备要用的树和归类（beforeEach），单独跑哪一条都成立。
// 这里的「重启」是进程内换一个 relay；走生产启动入口（node index.js）的那条在 session-folders-startup.test.mts。
import assert from 'node:assert/strict';
import { test, before, beforeEach, after } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import * as store from '../session-folders.mts';
import type { FolderView } from '../session-folders.mts';
import { named, lastTreeIn, filingIn } from './helpers/folder-wire.mts';
import type { WireMessage, Filing } from './helpers/folder-wire.mts';
// 这个助手自己不读环境变量：服务端模块是在 startTaskRelay() 里设好 DB_PATH 之后才 require 的，可以静态 import
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor, S } = taskRelay;

/** helpers/task-relay.js 的 track() 给每条连接挂了收件箱 msgs；这里只用到这两样。 */
interface TrackedSocket {
  msgs: WireMessage[];
  send(data: string): void;
}

let h: Awaited<ReturnType<typeof startTaskRelay>>;

before(async () => {
  h = await startTaskRelay({
    users: [['admin', 'admin-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']],
    machines: ['workbox', 'laptop-a', 'gpubox1'],
  });
  store.init(h.dataDir);
});

after(() => h.stop());

beforeEach(() => {
  h.closeAll();
  fs.rmSync(path.join(h.dataDir, store.FILE_NAME), { force: true });
  store._resetForTest();
  store.init(h.dataDir);
});

/** 这条浏览器连接最近一次收到的文件夹树 / 某台机器的会话列表。 */
function lastTree(ws: TrackedSocket): FolderView[] {
  const tree = lastTreeIn(ws.msgs);
  assert.ok(tree, '还没收到过 project_folders');
  return tree;
}
const filing = (ws: TrackedSocket, machineId: string) => filingIn(ws.msgs, machineId);
const send = (ws: TrackedSocket, msg: object) => ws.send(JSON.stringify(msg));
const treeHas = (ws: TrackedSocket, name: string): Promise<FolderView> =>
  waitFor(() => lastTree(ws).find((f) => f.name === name), `树里出现「${name}」`);
const filedAs = (ws: TrackedSocket, machineId: string, expected: Filing) => waitFor(
  () => JSON.stringify(filing(ws, machineId)) === JSON.stringify(expected),
  `${machineId} 的归类变成 ${JSON.stringify(expected)}（现在是 ${JSON.stringify(filing(ws, machineId))}）`,
);

/** 这条连接最近一次收到的在线机器列表。 */
function machinesSeenBy(ws: TrackedSocket): { machineId: string }[] {
  const machines = ws.msgs.filter((m) => m.type === 'machine_list').at(-1)?.machines;
  assert.ok(machines, '还没收到过 machine_list');
  return machines;
}

/** 模拟 relay 进程重启：连接全断、内存清空，只剩磁盘上的数据（init 由这里调，生产链路见文件头）。 */
async function restartRelay(): Promise<void> {
  await h.restart();
  store._resetForTest();
  store.init(h.dataDir);
}

test('两个人各建各的跨机器文件夹：互相看不见，管理员也看不见；重启后都还在', async () => {
  for (const [machineId, sessionId, owner] of [
    ['workbox', 'web', 'alice'], ['gpubox1', 'train', 'alice'], ['gpubox1', 'bobs-eval', 'bob'],
  ]) h.owners.setOwner(machineId, sessionId, owner);
  await h.machine('workbox', [S('web')]);
  await h.machine('gpubox1', [S('train'), S('bobs-eval')]);
  const alice = await h.browser('alice');
  const phone = await h.browser('alice');
  const bob = await h.browser('bob');
  const admin = await h.browser('admin');

  send(alice, { type: 'create_folder', name: '机械臂', parentId: null });
  const project = await treeHas(alice, '机械臂');
  send(alice, { type: 'create_folder', name: '训练', parentId: project.id });
  const sub = await treeHas(alice, '训练');
  send(alice, { type: 'move_session', machineId: 'workbox', sessionId: 'web', folderId: project.id });
  send(alice, { type: 'move_session', machineId: 'gpubox1', sessionId: 'train', folderId: sub.id });
  await filedAs(alice, 'workbox', { web: project.id });
  await filedAs(alice, 'gpubox1', { train: sub.id });
  // 同一个人的另一个页面跟着变
  await treeHas(phone, '训练');
  await filedAs(phone, 'gpubox1', { train: sub.id });
  await waitFor(() => alice.msgs.filter(m => m.type === 'session_action_succeeded').length === 2, 'moving sessions acknowledges each saved move');
  assert.equal(phone.msgs.some(m => m.type === 'session_action_succeeded'), false);

  send(bob, { type: 'create_folder', name: '评测' });
  const bobs = await treeHas(bob, '评测');
  send(bob, { type: 'move_session', machineId: 'gpubox1', sessionId: 'bobs-eval', folderId: bobs.id });
  await filedAs(bob, 'gpubox1', { 'bobs-eval': bobs.id });
  // bob 想把会话塞进 alice 的文件夹、想改它的名字：都被拒
  send(bob, { type: 'move_session', machineId: 'gpubox1', sessionId: 'bobs-eval', folderId: project.id });
  send(bob, { type: 'rename_folder', folderId: project.id, newName: '抢过来' });
  await waitFor(() => bob.msgs.filter((m) => m.type === 'folder_error').length === 2, 'bob 收到两条拒绝');

  assert.deepEqual(lastTree(alice).map((f) => f.name), ['机械臂', '训练']);
  assert.deepEqual(lastTree(bob).map((f) => f.name), ['评测']);
  assert.deepEqual(lastTree(admin), [], '管理员没有自己的文件夹，也收不到别人的');
  // 管理员看得见所有会话，但别人的归类不进他的列表
  h.relay.refreshSessionLists();
  await filedAs(admin, 'gpubox1', { train: null, 'bobs-eval': null });

  const onDisk: { folders: { owner: string; name: string }[]; assignments: unknown[] } =
    JSON.parse(fs.readFileSync(path.join(h.dataDir, store.FILE_NAME), 'utf8'));
  assert.deepEqual(onDisk.folders.map((f) => [f.owner, f.name]), [['alice', '机械臂'], ['alice', '训练'], ['bob', '评测']]);
  assert.equal(onDisk.assignments.length, 3);

  await restartRelay();
  await h.machine('workbox', [S('web')]);
  await h.machine('gpubox1', [S('train'), S('bobs-eval')]);
  const aliceAgain = await h.browser('alice');
  const bobAgain = await h.browser('bob');
  assert.deepEqual(lastTree(aliceAgain), [
    { panel: { todos: [], documents: [] }, id: project.id, name: '机械臂', parentId: null },
    { panel: { todos: [], documents: [] }, id: sub.id, name: '训练', parentId: project.id },
  ]);
  assert.deepEqual(lastTree(bobAgain), [{ panel: { todos: [], documents: [] }, id: bobs.id, name: '评测', parentId: null }]);
  h.relay.refreshSessionLists();
  await filedAs(aliceAgain, 'workbox', { web: project.id });
  await filedAs(aliceAgain, 'gpubox1', { train: sub.id });
  await filedAs(bobAgain, 'gpubox1', { 'bobs-eval': bobs.id });
});

test('concurrent renames of one session return each result to its requesting tab', async () => {
  h.owners.setOwner('workbox', 'notes', 'alice');
  const machine = await h.machine('workbox', [S('notes')]);
  const first = await h.browser('alice');
  const second = await h.browser('alice');
  const rename = (ws: TrackedSocket, newName: string) => send(ws, { type: 'rename_session', machineId: 'workbox', sessionId: 'notes', newName });
  rename(first, 'draft');
  await waitFor(() => machine.msgs.some(m => m.type === 'rename_session'), 'first rename forwarded');
  rename(second, 'review');
  await waitFor(() => machine.msgs.filter(m => m.type === 'rename_session').length === 2, 'both requests are in flight');
  send(machine, { type: 'session_renamed', oldSessionId: 'notes', newSessionId: 'draft' });
  send(machine, { type: 'rename_error', sessionId: 'notes', code: 'rename_session_not_found', params: { sessionId: 'notes' } });
  await waitFor(() => first.msgs.some(m => m.type === 'session_action_succeeded'), 'first tab acknowledged');
  await waitFor(() => second.msgs.some(m => m.type === 'rename_error' || m.type === 'pty_error'), 'second tab receives its failure');
  assert.equal(first.msgs.some(m => m.type === 'rename_error' || m.type === 'pty_error'), false);
  assert.equal(second.msgs.some(m => m.type === 'session_action_succeeded'), false);
});

test('开发机下线再上线：文件夹里它的会话先消失、回来后原样归位；另一台机器的会话一直在', async () => {
  h.owners.setOwner('workbox', 'web', 'alice');
  h.owners.setOwner('gpubox1', 'train', 'alice');
  await h.machine('workbox', [S('web')]);
  await h.machine('gpubox1', [S('train')]);
  const alice = await h.browser('alice');
  send(alice, { type: 'create_folder', name: '机械臂', parentId: null });
  const project = await treeHas(alice, '机械臂');
  send(alice, { type: 'create_folder', name: '训练', parentId: project.id });
  const sub = await treeHas(alice, '训练');
  send(alice, { type: 'move_session', machineId: 'workbox', sessionId: 'web', folderId: project.id });
  send(alice, { type: 'move_session', machineId: 'gpubox1', sessionId: 'train', folderId: sub.id });
  await filedAs(alice, 'workbox', { web: project.id });
  await filedAs(alice, 'gpubox1', { train: sub.id });

  h.relay.disconnectMachine('gpubox1');
  await waitFor(() => !h.relay.machines.has('gpubox1'), 'gpubox1 下线');
  await waitFor(() => machinesSeenBy(alice).every((m) => m.machineId !== 'gpubox1'), '机器列表里没有 gpubox1');
  assert.equal(store.folderOf('alice', 'gpubox1', 'train'), sub.id, '下线不清归属');
  assert.deepEqual(filing(alice, 'workbox'), { web: project.id });

  await h.machine('gpubox1', [S('train')]);
  h.relay.refreshSessionLists();
  await filedAs(alice, 'gpubox1', { train: sub.id });
});

test('旧文件夹导入：按归属台账 → 机器默认主人认主；无主的不导；重连、重启都不会导第二遍', async () => {
  h.owners.setOwner('laptop-a', 'notes', 'alice');
  h.owners.setOwner('laptop-a', 'bobs-shell', 'bob');
  const sessions = [
    S('notes', { folderId: 'old-ai' }), S('bobs-shell', { folderId: 'old-bob' }), S('stray', { folderId: 'old-loose' }),
  ];
  const legacy = { type: 'folders', folders: [
    { id: 'old-ai', name: '机械臂', parentId: null },          // 与 alice 已有的根级文件夹重名
    { id: 'old-ai-sub', name: '笔记', parentId: 'old-ai' },
    { id: 'old-bob', name: 'bob 的旧分组', parentId: null },
    { id: 'old-loose', name: '没人认领', parentId: null },      // 里面的会话无主 → 判不出主人
  ] };
  const alice = await h.browser('alice');
  const bob = await h.browser('bob');
  const admin = await h.browser('admin');
  // 导入之前各人已有的树：alice 有一个同名的根级「机械臂」（带子文件夹），bob 有「评测」
  send(alice, { type: 'create_folder', name: '机械臂', parentId: null });
  send(alice, { type: 'create_folder', name: '训练', parentId: (await treeHas(alice, '机械臂')).id });
  await treeHas(alice, '训练');
  send(bob, { type: 'create_folder', name: '评测', parentId: null });
  await treeHas(bob, '评测');

  const laptop = await h.machine('laptop-a', sessions);
  laptop.send(JSON.stringify(legacy));
  const imported = await treeHas(alice, '机械臂（laptop-a）');
  await treeHas(bob, 'bob 的旧分组');
  assert.equal(named(lastTree(alice), '笔记').parentId, imported.id, '子文件夹跟着导进来');
  assert.deepEqual(lastTree(alice).filter((f) => f.parentId == null).map((f) => f.name), ['机械臂', '机械臂（laptop-a）'],
    '同名的根级文件夹不合并，各留一份');
  await filedAs(alice, 'laptop-a', { notes: imported.id });
  await filedAs(bob, 'laptop-a', { 'bobs-shell': named(lastTree(bob), 'bob 的旧分组').id });
  assert.deepEqual(lastTree(admin), [], '无主的旧文件夹没有进任何人的树');
  for (const ws of [alice, bob, admin]) assert.equal(ws.msgs.some((m) => m.type === 'folders'), false, '旧树不再下发');

  // 给这台机器配了默认主人：下一次上报时无主的那个导进默认主人的树，里面的会话他看不见就不显示
  h.machineTokens.setDefaultOwner('laptop-a', 'bob');
  laptop.send(JSON.stringify(legacy));
  const loose = await treeHas(bob, '没人认领');
  assert.equal(store.folderOf('bob', 'laptop-a', 'stray'), loose.id);
  assert.equal(Object.keys(filing(bob, 'laptop-a') ?? {}).includes('stray'), false);

  const countBefore = (name: string) => lastTree(alice).filter((f) => f.name === name).length;
  assert.equal(countBefore('机械臂（laptop-a）'), 1);

  // 机器断线重连，再报同一批
  h.relay.disconnectMachine('laptop-a');
  await waitFor(() => !h.relay.machines.has('laptop-a'), 'laptop-a 下线');
  const again = await h.machine('laptop-a', sessions);
  again.send(JSON.stringify(legacy));
  again.send(JSON.stringify(legacy));
  await waitFor(() => h.relay.machines.get('laptop-a')?.legacyFoldersClaimed, '重连后的 folders 已处理');
  assert.equal(store.listFolders('alice').filter((f) => f.name.startsWith('机械臂')).length, 2);
  // relay 重启后再报同一批（导入台账在磁盘上）
  await restartRelay();
  const afterRestart = await h.machine('laptop-a', sessions);
  afterRestart.send(JSON.stringify(legacy));
  const aliceAgain = await h.browser('alice');
  const bobAgain = await h.browser('bob');
  afterRestart.send(JSON.stringify({ type: 'active_sessions', sessions }));
  await filedAs(aliceAgain, 'laptop-a', { notes: imported.id });

  assert.deepEqual(lastTree(aliceAgain).map((f) => f.name).sort(), ['机械臂', '机械臂（laptop-a）', '笔记', '训练'].sort());
  assert.deepEqual(lastTree(bobAgain).map((f) => f.name).sort(), ['bob 的旧分组', '没人认领', '评测'].sort());
});

test('folder launch: validate before forwarding, assign on confirmation before the first broadcast, sync and reload', async () => {
  const project = store.createFolder('alice', 'Project')!;
  const other = store.createFolder('bob', 'Private')!;
  const machine = await h.machine('workbox', []);
  const alice = await h.browser('alice');
  const phone = await h.browser('alice');
  for (const folderId of ['missing', other.id]) {
    const sessionId = `codex-${folderId}`;
    const previous = alice.msgs.length;
    send(alice, { type: 'open_terminal', create: true, machineId: 'workbox', sessionId, folderId, command: ['/bin/sh'] });
    const error = await waitFor(() => alice.msgs.slice(previous).find(m => m.type === 'folder_error'), 'invalid destination rejected');
    assert.deepEqual([error.machineId, error.sessionId], ['workbox', sessionId]);
    assert.equal(machine.msgs.some(m => m.type === 'pty_open' && m.sessionId === sessionId), false);
    assert.equal(h.owners.getOwner('workbox', sessionId), null);
  }
  const sessionId = 'codex-folder-launch';
  send(alice, { type: 'open_terminal', create: true, machineId: 'workbox', sessionId, folderId: project.id, cwd: '/home/alice/project', command: ['/bin/sh'] });
  await waitFor(() => machine.msgs.some(m => m.type === 'pty_open' && m.sessionId === sessionId), 'launch forwarded');
  assert.equal(store.folderOf('alice', 'workbox', sessionId), null, 'not filed until the machine confirms');
  store.init(h.dataDir); // pending destination survives a relay reload before machine confirmation
  await machine.sessions([S(sessionId)]);
  await filedAs(phone, 'workbox', { [sessionId]: project.id });
  const visible = alice.msgs.filter(m => m.type === 'active_sessions' && m.sessions.some((s: { sessionId: string }) => s.sessionId === sessionId));
  assert.ok(visible.length);
  assert.equal(visible[0].sessions[0].folderId, project.id, 'first visible list already carries folder ownership');
  store.init(h.dataDir);
  assert.equal(store.folderOf('alice', 'workbox', sessionId), project.id);
});

test('ordering is synchronized across machines and browsers, including pinned and shared sessions', async () => {
  const project = store.createFolder('alice', 'Project')!;
  const second = store.createFolder('alice', 'Second')!;
  h.owners.setOwner('workbox', 'main', 'bob');
  h.owners.addShare('workbox', 'main', 'alice');
  h.owners.setOwner('gpubox1', 'main', 'alice');
  await h.machine('workbox', [S('main')]);
  await h.machine('gpubox1', [S('main')]);
  const alice = await h.browser('alice'), phone = await h.browser('alice');
  send(alice, { type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: project.id });
  await filedAs(phone, 'workbox', { main: project.id });
  send(alice, { type: 'pin_session', machineId: 'gpubox1', sessionId: 'main', pinned: true });
  await waitFor(() => phone.msgs.some(m => m.type === 'active_sessions' && m.machineId === 'gpubox1' && m.sessions[0].pinnedAt), 'pin synchronized');
  send(alice, { type: 'move_session', machineId: 'gpubox1', sessionId: 'main', folderId: project.id, position: 0 });
  await filedAs(phone, 'gpubox1', { main: project.id });
  const rows = (mid: string) => phone.msgs.filter(m => m.type === 'active_sessions' && m.machineId === mid).at(-1).sessions;
  assert.equal(rows('gpubox1')[0].pinnedAt, undefined);
  assert.equal(rows('gpubox1')[0].folderOrder, 0);
  assert.equal(rows('workbox')[0].folderOrder, 1);
  send(alice, { type: 'move_folder', folderId: second.id, parentId: null, position: 0 });
  await waitFor(() => lastTree(phone)[0].id === second.id, 'folder order synchronized');
  send(alice, { type: 'move_folder', folderId: project.id, parentId: null, position: -1 });
  await waitFor(() => alice.msgs.some(m => m.code === 'folder_invalid_position'), 'bad position rejected');
  store.init(h.dataDir);
  assert.equal(store.listFolders('alice')[0].id, second.id);
  assert.equal(store.orderOf('alice', 'gpubox1', 'main'), 0);
});

test('launch write failure prevents forwarding; confirmation failure keeps the durable intent for the next machine report', async () => {
  const project = store.createFolder('alice', 'Project')!;
  const machine = await h.machine('workbox', []);
  const alice = await h.browser('alice');
  const file = path.join(h.dataDir, store.FILE_NAME);
  const saved = fs.readFileSync(file);
  fs.rmSync(file); fs.mkdirSync(path.join(file, 'occupied'), { recursive: true });
  send(alice, { type: 'open_terminal', create: true, machineId: 'workbox', sessionId: 'new-bash-failed', folderId: project.id, command: ['/bin/sh'] });
  const reservation = await waitFor(() => alice.msgs.find(m => m.code === 'folder_save_failed'), 'failed write shown');
  assert.deepEqual([reservation.machineId, reservation.sessionId], ['workbox', 'new-bash-failed']);
  assert.equal(machine.msgs.some(m => m.type === 'pty_open'), false);
  fs.rmSync(file, { recursive: true }); fs.writeFileSync(file, saved);
  send(alice, { type: 'open_terminal', create: true, machineId: 'workbox', sessionId: 'new-bash-confirm', folderId: project.id, command: ['/bin/sh'] });
  await waitFor(() => machine.msgs.some(m => m.type === 'pty_open'), 'launch sent');
  const intent = fs.readFileSync(file);
  fs.rmSync(file); fs.mkdirSync(path.join(file, 'occupied'), { recursive: true });
  await machine.sessions([S('new-bash-confirm')]);
  const confirmation = await waitFor(() => alice.msgs.filter(m => m.code === 'folder_save_failed')[1], 'confirmation failure shown');
  assert.deepEqual([confirmation.machineId, confirmation.sessionId], ['workbox', 'new-bash-confirm']);
  assert.equal(store.folderOf('alice', 'workbox', 'new-bash-confirm'), null);
  assert.equal(store.pendingLaunch('workbox', 'new-bash-confirm')!.folderId, project.id);
  fs.rmSync(file, { recursive: true }); fs.writeFileSync(file, intent);
  store.init(h.dataDir);
  machine.send(JSON.stringify({ type: 'active_sessions', sessions: [S('new-bash-confirm')] }));
  await filedAs(alice, 'workbox', { 'new-bash-confirm': project.id });
  assert.equal(store.pendingLaunch('workbox', 'new-bash-confirm'), undefined);
});

test('deleting a folder refreshes remaining positions on other machines before the next move', async () => {
  const first = store.createFolder('alice', 'First')!;
  const second = store.createFolder('alice', 'Second')!;
  h.owners.setOwner('workbox', 'main', 'alice');
  h.owners.setOwner('gpubox1', 'main', 'alice');
  store.assignSession('alice', 'workbox', 'main', first.id);
  store.assignSession('alice', 'gpubox1', 'main', second.id);
  await h.machine('workbox', [S('main')]);
  await h.machine('gpubox1', [S('main')]);
  const alice = await h.browser('alice'), phone = await h.browser('alice');
  send(alice, { type: 'delete_folder', folderId: first.id });
  await waitFor(() => phone.msgs.some(m => m.type === 'active_sessions' && m.machineId === 'gpubox1' && m.sessions[0].folderOrder === 0), 'other machine position refreshed');
  send(phone, { type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: second.id, position: 0 });
  await filedAs(alice, 'workbox', { main: second.id });
  assert.equal(store.orderOf('alice', 'workbox', 'main'), 0);
  assert.equal(store.orderOf('alice', 'gpubox1', 'main'), 1);
});


test('folder pins sync per user, reorder independently, survive move/restart, and clean up on delete', async () => {
  const parent = store.createFolder('alice', 'Parent')!;
  const child = store.createFolder('alice', 'Child', parent.id)!;
  const other = store.createFolder('alice', 'Other')!;
  const alice = await h.browser('alice'), phone = await h.browser('alice'), bob = await h.browser('bob');
  const order = (ws: TrackedSocket) => lastTree(ws).filter(f => f.pinnedOrder !== undefined).sort((a, b) => a.pinnedOrder! - b.pinnedOrder!).map(f => f.id);
  send(alice, { type: 'pin_folder', folderId: child.id, pinned: true });
  await waitFor(() => order(phone)[0] === child.id, 'nested folder pin synchronized');
  send(phone, { type: 'pin_folder', folderId: other.id, pinned: true, position: 0 });
  await waitFor(() => order(alice)[0] === other.id, 'pin ordering synchronized');
  assert.equal(lastTree(alice).find(f => f.id === child.id)!.parentId, parent.id);
  send(bob, { type: 'pin_folder', folderId: child.id, pinned: false });
  await waitFor(() => bob.msgs.some(m => m.type === 'folder_error'), 'other user rejected');
  send(alice, { type: 'pin_folder', folderId: other.id, pinned: true, position: -1 });
  await waitFor(() => alice.msgs.some(m => m.code === 'folder_invalid_position'), 'invalid pin position rejected');
  send(alice, { type: 'pin_folder', folderId: child.id, pinned: 'false' });
  send(alice, { type: 'pin_folder', folderId: 123, pinned: false });
  send(alice, { type: 'move_folder', folderId: child.id, parentId: other.id });
  await waitFor(() => lastTree(phone).find(f => f.id === child.id)!.parentId === other.id, 'move retains pin');
  assert.deepEqual(order(phone), [other.id, child.id]);
  await restartRelay();
  const fresh = await h.browser('alice');
  assert.deepEqual(order(fresh), [other.id, child.id]);
  send(fresh, { type: 'pin_folder', folderId: child.id, pinned: false });
  await waitFor(() => order(fresh).length === 1, 'unpin');
  assert.equal(lastTree(fresh).find(f => f.id === child.id)!.parentId, other.id);
  send(fresh, { type: 'delete_folder', folderId: other.id });
  await waitFor(() => !lastTree(fresh).some(f => f.id === other.id), 'delete pin');
  assert.equal(lastTree(fresh).find(f => f.id === child.id)!.parentId, null);
  store.init(h.dataDir);
  assert.equal(store.listFolders('alice').some(f => f.pinnedOrder !== undefined), false);
});

test('failed pin write leaves both devices and disk unchanged', async () => {
  const folder = store.createFolder('alice', 'Project')!;
  const alice = await h.browser('alice'), phone = await h.browser('alice');
  const file = path.join(h.dataDir, store.FILE_NAME), saved = fs.readFileSync(file);
  fs.rmSync(file); fs.mkdirSync(path.join(file, 'occupied'), { recursive: true });
  try {
    send(alice, { type: 'pin_folder', folderId: folder.id, pinned: true });
    await waitFor(() => alice.msgs.some(m => m.code === 'folder_save_failed'), 'failed pin reported');
    assert.equal(store.listFolders('alice')[0].pinnedOrder, undefined);
    assert.equal(lastTree(phone)[0].pinnedOrder, undefined);
  } finally { fs.rmSync(file, { recursive: true }); fs.writeFileSync(file, saved); }
  store.init(h.dataDir);
  assert.equal(store.listFolders('alice')[0].pinnedOrder, undefined);
});

test('v2 migration preserves ordering and launch intents; v3 rejects invalid pin orders before loading', () => {
  const first = store.createFolder('alice', 'First')!;
  const second = store.createFolder('alice', 'Second', first.id)!;
  store.reserveLaunch('alice', 'workbox', 'new-shell', second.id);
  const file = path.join(h.dataDir, store.FILE_NAME);
  const old = JSON.parse(fs.readFileSync(file, 'utf8')); old.version = 2;
  fs.writeFileSync(file, JSON.stringify(old));
  store.init(h.dataDir);
  const migrated = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(migrated, { ...old, version: 6 });
  assert.equal(store.pendingLaunch('workbox', 'new-shell')!.folderId, second.id);
  store.pinFolder('alice', second.id, true);
  store.pinFolder('alice', first.id, true);
  store.pinFolder('alice', second.id, false);
  assert.deepEqual(store.listFolders('alice').map(f => f.id), [first.id, second.id]);
  for (const orders of [[-1, 1], [0, 0], ['0', 1]]) {
    const bad = structuredClone(migrated);
    bad.folders.forEach((f: { pinnedOrder: unknown }, i: number) => { f.pinnedOrder = orders[i]; });
    const raw = JSON.stringify(bad); fs.writeFileSync(file, raw);
    assert.throws(() => store.init(h.dataDir), /置顶顺序/);
    assert.deepEqual(store.listFolders('alice'), []);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
});
