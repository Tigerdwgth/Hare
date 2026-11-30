// packages/server/tests/session-folders.test.mts
// 项目文件夹：存储语义（session-folders.mts）+ 旧文件夹导入 + relay 上的鉴权、按人投影、跨连接同步 + 真文件落盘。
// 真 HTTP / WebSocket / 重启的那一半在 session-folders-relay.test.mts。
import assert from 'node:assert/strict';
import { test, before, beforeEach, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../session-folders.mts';
import type { FolderView } from '../session-folders.mts';
import { named, lastTreeIn, filingIn } from './helpers/folder-wire.mts';
import type { SessionRow, WireMessage, Filing } from './helpers/folder-wire.mts';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-folders-'));
process.env.DB_PATH = path.join(tempDir, 'users.db');
after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

// 服务端的旧模块一加载就读 DB_PATH（auth.js）。静态 import 会先于上面那一行执行，
// 所以它们要等 DB_PATH 设好之后在 before() 里动态加载；类型用 typeof import(...) 取，不触发加载。
type RelayModule = typeof import('../relay.js');
type Relay = InstanceType<RelayModule['RelayServer']>;
let RelayServer: RelayModule['RelayServer'];
let pins: typeof import('../session-pins.js');
let owners: typeof import('../session-owners.js');

before(async () => {
  ({ RelayServer } = (await import('../relay.js')).default);
  pins = (await import('../session-pins.js')).default;
  owners = (await import('../session-owners.js')).default;
});

interface User {
  username: string;
  role: 'admin' | 'user';
}

const ADMIN: User = { username: 'admin', role: 'admin' };
const ALICE: User = { username: 'alice', role: 'user' };
const BOB: User = { username: 'bob', role: 'user' };

beforeEach(() => { store._resetForTest(); pins._resetForTest(); owners._resetForTest(); });

function fakeBrowser(relay: Relay, user: User, ownOnly = false) {
  const messages: WireMessage[] = [];
  const ws = { readyState: 1, send: (payload: string) => { messages.push(JSON.parse(payload)); } };
  const id = relay._addBrowser(ws, user, ownOnly);
  return { id, messages, send: (msg: object) => relay.handleBrowserMessage(id, JSON.stringify(msg)) };
}
type Browser = ReturnType<typeof fakeBrowser>;

function fakeMachine(relay: Relay, machineId: string, sessions: SessionRow[]) {
  const sent: WireMessage[] = [];
  relay.registerMachine(machineId, { readyState: 1, send: (raw: string) => { sent.push(JSON.parse(raw)); } });
  relay.handleMachineMessage(machineId, JSON.stringify({ type: 'active_sessions', sessions }));
  const report = (msg: object) => relay.handleMachineMessage(machineId, JSON.stringify(msg));
  return { sent, report };
}

/** 建一个文件夹并断言建成了（「到上限建不出来」那条用例之外，建不出来就是用例的前提不成立）。 */
function createFolder(owner: string, name: string, parentId: string | null = null): FolderView {
  const folder = store.createFolder(owner, name, parentId);
  assert.ok(folder, `没建出文件夹「${name}」`);
  return folder;
}

/** 这个浏览器最近一次收到的文件夹树。 */
function lastTree(browser: Browser): FolderView[] {
  const tree = lastTreeIn(browser.messages);
  assert.ok(tree, '还没收到过 project_folders');
  return tree;
}
/** 这个人眼里某台机器上每个会话在哪个文件夹（null = 没归类）。 */
function filing(browser: Browser, machineId: string): Filing {
  const filed = filingIn(browser.messages, machineId);
  assert.ok(filed, `还没收到过 ${machineId} 的 active_sessions`);
  return filed;
}
const byName = (browser: Browser, name: string) => named(lastTree(browser), name);

// ── 存储：文件夹树 ──────────────────────────────────────────

test('新建 / 嵌套 / 改名：每个人只有自己的树', () => {
  const project = createFolder('alice', '  机械臂  ');
  const sub = createFolder('alice', '训练', project.id);
  store.createFolder('bob', '机械臂');
  assert.deepEqual(store.listFolders('alice'), [
    { id: project.id, name: '机械臂', parentId: null },
    { id: sub.id, name: '训练', parentId: project.id },
  ]);
  assert.equal(store.listFolders('bob').length, 1);
  assert.equal(store.ownsFolder('alice', project.id), true);
  assert.equal(store.ownsFolder('bob', project.id), false);

  assert.equal(store.renameFolder('alice', sub.id, '评测'), true);
  assert.equal(store.renameFolder('alice', sub.id, '评测'), false, '名字没变不算改动');
  assert.equal(store.renameFolder('alice', sub.id, '   '), false, '空名字不改');
  assert.equal(store.renameFolder('bob', sub.id, '抢过来'), false, '别人的文件夹改不了');
  assert.equal(store.listFolders('alice')[1].name, '评测');
});

test('名字为空用默认名，过长截断', () => {
  assert.equal(createFolder('alice', '').name, '新文件夹');
  assert.equal(Array.from(createFolder('alice', '长'.repeat(300)).name).length, 80);
});

test('父级不是自己的文件夹时建在根级', () => {
  const bobs = createFolder('bob', 'bob的');
  assert.equal(createFolder('alice', '子', bobs.id).parentId, null);
});

test('每人的文件夹数有上限，到了就不再建', () => {
  for (let i = 0; i < store.MAX_FOLDERS_PER_USER; i++) assert.ok(store.createFolder('alice', `f${i}`));
  assert.equal(store.createFolder('alice', '多出来的'), null);
  assert.ok(store.createFolder('bob', '别人不受影响'));
});

test('挪动文件夹：不能挪到自己下面、自己的子树里、别人的文件夹里', () => {
  const a = createFolder('alice', 'a');
  const b = createFolder('alice', 'b', a.id);
  const c = createFolder('alice', 'c', b.id);
  const bobs = createFolder('bob', 'bob的');
  assert.equal(store.moveFolder('alice', a.id, a.id), false);
  assert.equal(store.moveFolder('alice', a.id, c.id), false, '挪进自己的子树会成环');
  assert.equal(store.moveFolder('alice', a.id, bobs.id), false);
  assert.equal(store.moveFolder('alice', c.id, null), true);
  assert.equal(store.moveFolder('alice', c.id, null), false, '位置没变不算改动');
  assert.equal(store.moveFolder('alice', a.id, c.id), true, 'c 挪出去之后就可以了');
  assert.deepEqual(store.listFolders('alice').map(f => [f.name, f.parentId]), [
    ['a', c.id], ['b', a.id], ['c', null],
  ]);
});

// ── 存储：会话归属 ──────────────────────────────────────────

test('一个文件夹里放几台开发机的会话；同名会话按机器区分；各人的归属互不相干', () => {
  const project = createFolder('alice', '机械臂');
  assert.equal(store.assignSession('alice', 'laptop-a', 'main', project.id), true);
  assert.equal(store.assignSession('alice', 'gpubox1', 'main', project.id), true);
  assert.equal(store.assignSession('alice', 'gpubox1', 'main', project.id), false, '已经在里面');
  assert.equal(store.folderOf('alice', 'laptop-a', 'main'), project.id);
  assert.equal(store.folderOf('alice', 'gpubox1', 'main'), project.id);
  assert.equal(store.folderOf('alice', 'workbox', 'main'), null);
  assert.equal(store.folderOf('bob', 'laptop-a', 'main'), null);

  assert.equal(store.assignSession('alice', 'laptop-a', 'main', null), true);
  assert.equal(store.assignSession('alice', 'laptop-a', 'main', null), false, '本来就没归类');
  assert.equal(store.folderOf('alice', 'laptop-a', 'main'), null);
});

test('不能把会话放进别人的或不存在的文件夹', () => {
  const bobs = createFolder('bob', 'bob的');
  assert.equal(store.assignSession('alice', 'm1', 's1', bobs.id), false);
  assert.equal(store.assignSession('alice', 'm1', 's1', 'no-such-folder'), false);
  assert.equal(store.folderOf('alice', 'm1', 's1'), null);
});

test('会话名带冒号也认得准', () => {
  const f = createFolder('alice', 'f');
  store.assignSession('alice', 'm1', 'a:b', f.id);
  assert.equal(store.folderOf('alice', 'm1', 'a:b'), f.id);
  assert.equal(store.folderOf('alice', 'm1:a', 'b'), null);
});

test('删除文件夹：子文件夹与会话提到上一层；删的是根级文件夹时会话变回没归类', () => {
  const root = createFolder('alice', '根');
  const mid = createFolder('alice', '中', root.id);
  store.createFolder('alice', '叶', mid.id);
  store.assignSession('alice', 'laptop-a', 'in-mid', mid.id);
  store.assignSession('alice', 'gpubox1', 'in-mid-too', mid.id);
  store.assignSession('alice', 'laptop-a', 'in-root', root.id);

  assert.deepEqual(store.deleteFolder('alice', mid.id)?.sort(), ['gpubox1', 'laptop-a']);
  assert.equal(store.folderOf('alice', 'laptop-a', 'in-mid'), root.id);
  assert.equal(store.folderOf('alice', 'gpubox1', 'in-mid-too'), root.id);
  assert.deepEqual(store.listFolders('alice').map(f => [f.name, f.parentId]), [['根', null], ['叶', root.id]]);

  assert.deepEqual(store.deleteFolder('alice', root.id)?.sort(), ['gpubox1', 'laptop-a']);
  assert.equal(store.folderOf('alice', 'laptop-a', 'in-root'), null);
  assert.equal(store.folderOf('alice', 'laptop-a', 'in-mid'), null);
  assert.deepEqual(store.listFolders('alice').map(f => [f.name, f.parentId]), [['叶', null]]);
});

test('删别人的文件夹什么都不发生', () => {
  const bobs = createFolder('bob', 'bob的');
  assert.equal(store.deleteFolder('alice', bobs.id), null);
  assert.equal(store.listFolders('bob').length, 1);
});

test('会话改名：所有人的归属跟到新名字上；另一台机器上的同名会话不受影响', () => {
  const fa = createFolder('alice', 'a');
  const fb = createFolder('bob', 'b');
  store.assignSession('alice', 'm1', 'old', fa.id);
  store.assignSession('bob', 'm1', 'old', fb.id);
  store.assignSession('bob', 'm2', 'old', fb.id);
  assert.deepEqual(store.renameSession('m1', 'old', 'new').sort(), ['alice', 'bob']);
  assert.equal(store.folderOf('alice', 'm1', 'new'), fa.id);
  assert.equal(store.folderOf('bob', 'm1', 'new'), fb.id);
  assert.equal(store.folderOf('alice', 'm1', 'old'), null);
  assert.equal(store.folderOf('bob', 'm2', 'old'), fb.id);
});

test('会话没了：所有人对它的归属一起清掉，别的会话不动', () => {
  const fa = createFolder('alice', 'a');
  const fb = createFolder('bob', 'b');
  store.assignSession('alice', 'm1', 'gone', fa.id);
  store.assignSession('bob', 'm1', 'gone', fb.id);
  store.assignSession('bob', 'm1', 'kept', fb.id);
  assert.deepEqual(store.removeSession('m1', 'gone').sort(), ['alice', 'bob']);
  assert.equal(store.folderOf('alice', 'm1', 'gone'), null);
  assert.equal(store.folderOf('bob', 'm1', 'kept'), fb.id);
});

// ── 存储：旧文件夹导入 ──────────────────────────────────────

const LEGACY_WORKBOX = [
  { id: 'w-ai', name: 'AI', parentId: null },
  { id: 'w-train', name: '训练', parentId: 'w-ai' },
  { id: 'w-misc', name: '杂项', parentId: null },
];
const allAlice = () => 'alice';

test('导入：树形照搬（父级排在子级后面也行），旧会话归属跟过来', () => {
  const shuffled = [LEGACY_WORKBOX[1], LEGACY_WORKBOX[2], LEGACY_WORKBOX[0]];
  assert.deepEqual(store.importLegacyFolders('workbox', shuffled, allAlice), ['alice']);
  const tree = store.listFolders('alice');
  const ai = named(tree, 'AI');
  assert.deepEqual(tree.map(f => [f.name, f.parentId]).sort(), [['AI', null], ['杂项', null], ['训练', ai.id]].sort());
  assert.ok(!tree.some(f => f.id.startsWith('w-')), '新文件夹用新 id，不沿用开发机上的');

  const sessions = [{ sessionId: 's-train', folderId: 'w-train' }, { sessionId: 's-loose', folderId: null }];
  assert.deepEqual(store.importLegacyAssignments('workbox', sessions), ['alice']);
  assert.equal(store.folderOf('alice', 'workbox', 's-train'), named(tree, '训练').id);
  assert.equal(store.folderOf('alice', 'workbox', 's-loose'), null);
});

test('导入是幂等的：同一批旧文件夹再报多少次都只导一次', () => {
  store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice);
  const before = JSON.stringify(store.listFolders('alice'));
  assert.deepEqual(store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice), []);
  assert.deepEqual(store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice), []);
  assert.equal(JSON.stringify(store.listFolders('alice')), before);
});

test('导入后用户删掉的文件夹不会被再导回来', () => {
  store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice);
  const misc = named(store.listFolders('alice'), '杂项');
  store.deleteFolder('alice', misc.id);
  assert.deepEqual(store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice), []);
  assert.equal(store.listFolders('alice').some(f => f.name === '杂项'), false);
  // 它的旧会话归属也只是记为「处理过」，不会凭空落到别处
  assert.deepEqual(store.importLegacyAssignments('workbox', [{ sessionId: 's', folderId: 'w-misc' }]), []);
  assert.equal(store.folderOf('alice', 'workbox', 's'), null);
});

test('两台机器上同名的根级文件夹不合并：各留一份，后导入的加机器短名区分；不重名的原样导入', () => {
  store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice);
  store.importLegacyFolders('laptop-a.tailnet-example.ts.net', [
    { id: 'l-ai', name: 'AI', parentId: null },
    { id: 'l-train', name: '训练', parentId: 'l-ai' },
    { id: 'l-docs', name: '文档', parentId: null },
  ], allAlice);
  const tree = store.listFolders('alice');
  assert.deepEqual(tree.filter(f => f.parentId == null).map(f => f.name).sort(),
    ['AI', 'AI（laptop-a）', '文档', '杂项'].sort());
  // 子文件夹跟着各自的父级，名字不动
  const second = named(tree, 'AI（laptop-a）');
  assert.deepEqual(tree.filter(f => f.name === '训练').map(f => f.parentId).sort(),
    [named(tree, 'AI').id, second.id].sort());
});

test('同一台机器上本来就重名的两个根级文件夹照原样导入（加机器名也分不开它们）', () => {
  store.importLegacyFolders('workbox', [
    { id: 'x1', name: '临时', parentId: null }, { id: 'x2', name: '临时', parentId: null },
  ], allAlice);
  assert.deepEqual(store.listFolders('alice').map(f => f.name), ['临时', '临时']);
});

test('判不出主人的旧文件夹先不导，有了主人之后下一次上报时补上；它里面的会话也等到那时', () => {
  const ownerOf = (owner: string | null) => (id: string) => (id === 'w-misc' ? owner : 'alice');
  store.importLegacyFolders('workbox', LEGACY_WORKBOX, ownerOf(null));
  assert.equal(store.listFolders('alice').some(f => f.name === '杂项'), false);
  const sessions = [{ sessionId: 's-misc', folderId: 'w-misc' }];
  assert.deepEqual(store.importLegacyAssignments('workbox', sessions), []);

  assert.deepEqual(store.importLegacyFolders('workbox', LEGACY_WORKBOX, ownerOf('bob')), ['bob']);
  assert.deepEqual(store.listFolders('bob').map(f => f.name), ['杂项']);
  assert.deepEqual(store.importLegacyAssignments('workbox', sessions), ['bob']);
  assert.equal(store.folderOf('bob', 'workbox', 's-misc'), named(store.listFolders('bob'), '杂项').id);
});

test('父子不同主人的旧文件夹各进各的树，子文件夹落在根级', () => {
  const ownerOf = (id: string) => (id === 'w-train' ? 'bob' : 'alice');
  assert.deepEqual(store.importLegacyFolders('workbox', LEGACY_WORKBOX, ownerOf).sort(), ['alice', 'bob']);
  assert.deepEqual(store.listFolders('bob').map(f => [f.name, f.parentId]), [['训练', null]]);
  assert.equal(store.listFolders('alice').some(f => f.name === '训练'), false);
});

test('旧数据里父子互指（成环）：导进来不成环', () => {
  store.importLegacyFolders('workbox', [
    { id: 'p', name: '甲', parentId: 'q' }, { id: 'q', name: '乙', parentId: 'p' },
  ], allAlice);
  const tree = store.listFolders('alice');
  assert.equal(tree.filter(f => f.parentId == null).length, 1, '环被打断，留一个根');
});

test('旧归属按会话各处理一次：用户挪走之后不会被旧数据改回去；后来才出现的会话（崩溃恢复）照样归位', () => {
  store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice);
  const ai = named(store.listFolders('alice'), 'AI').id;
  const report = [{ sessionId: 'now', folderId: 'w-ai' }];
  store.importLegacyAssignments('workbox', report);
  assert.equal(store.folderOf('alice', 'workbox', 'now'), ai);

  store.assignSession('alice', 'workbox', 'now', null);
  assert.deepEqual(store.importLegacyAssignments('workbox', report), []);
  assert.equal(store.folderOf('alice', 'workbox', 'now'), null, '拖出来的不再被塞回去');

  const later = [...report, { sessionId: 'restored', folderId: 'w-ai' }];
  assert.deepEqual(store.importLegacyAssignments('workbox', later), ['alice']);
  assert.equal(store.folderOf('alice', 'workbox', 'restored'), ai);
});

test('用户先自己归了类的会话，旧归属不覆盖', () => {
  store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice);
  const mine = createFolder('alice', '我新建的');
  store.assignSession('alice', 'workbox', 's', mine.id);
  assert.deepEqual(store.importLegacyAssignments('workbox', [{ sessionId: 's', folderId: 'w-ai' }]), []);
  assert.equal(store.folderOf('alice', 'workbox', 's'), mine.id);
});

test('会话改名后「处理过」的标记跟着走：开发机上的旧归属也改了名，不能被当成新的再导一遍', () => {
  store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice);
  store.importLegacyAssignments('workbox', [{ sessionId: 'old', folderId: 'w-ai' }]);
  store.assignSession('alice', 'workbox', 'old', null);
  store.renameSession('workbox', 'old', 'new');
  assert.deepEqual(store.importLegacyAssignments('workbox', [{ sessionId: 'new', folderId: 'w-ai' }]), []);
  assert.equal(store.folderOf('alice', 'workbox', 'new'), null);
});

// ── relay：投影与同步 ────────────────────────────────────────

test('连上就收到自己的文件夹树（空的也发），排在会话列表前面', () => {
  const relay = new RelayServer();
  store.createFolder('alice', '机械臂');
  const alice = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  assert.deepEqual(lastTree(alice).map(f => f.name), ['机械臂']);
  assert.deepEqual(lastTree(bob), []);
  const types = alice.messages.map(m => m.type);
  assert.ok(types.indexOf('project_folders') < types.indexOf('session_list'));
});

test('建文件夹、把两台开发机的会话放进去：列表里那几条带上 folderId', () => {
  const relay = new RelayServer();
  owners.setOwner('laptop-a', 'web', 'alice');
  owners.setOwner('laptop-a', 'notes', 'alice');
  owners.setOwner('gpubox1', 'train', 'alice');
  const laptop = fakeMachine(relay, 'laptop-a', [{ sessionId: 'web' }, { sessionId: 'notes' }]);
  const gpu = fakeMachine(relay, 'gpubox1', [{ sessionId: 'train' }]);
  const alice = fakeBrowser(relay, ALICE);

  alice.send({ type: 'create_folder', name: '机械臂', parentId: null });
  const project = byName(alice, '机械臂');
  alice.send({ type: 'move_session', machineId: 'laptop-a', sessionId: 'web', folderId: project.id });
  alice.send({ type: 'move_session', machineId: 'gpubox1', sessionId: 'train', folderId: project.id });

  assert.deepEqual(filing(alice, 'laptop-a'), { web: project.id, notes: null });
  assert.deepEqual(filing(alice, 'gpubox1'), { train: project.id });
  assert.deepEqual(laptop.sent.concat(gpu.sent).filter(m => /folder|move_session/.test(m.type)), [],
    '文件夹操作由 relay 自己处理，不再转给开发机');

  alice.send({ type: 'move_session', machineId: 'laptop-a', sessionId: 'web', folderId: null });
  assert.deepEqual(filing(alice, 'laptop-a'), { web: null, notes: null });
});

test('开发机报上来的旧 folderId 不下发：没归类的会话就是 null', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 's', 'alice');
  fakeMachine(relay, 'workbox', [{ sessionId: 's', folderId: 'legacy-not-imported' }]);
  const alice = fakeBrowser(relay, ALICE);
  relay.handleMachineMessage('workbox', JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 's', folderId: 'legacy-not-imported' }] }));
  assert.deepEqual(filing(alice, 'workbox'), { s: null });
});

test('同一个人的另一个页面（手机版）立刻收到同一份树和归属；别人的页面不受打扰', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'web', 'alice');
  owners.setOwner('workbox', 'bobs', 'bob');
  fakeMachine(relay, 'workbox', [{ sessionId: 'web' }, { sessionId: 'bobs' }]);
  const desktop = fakeBrowser(relay, ALICE);
  const phone = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  const bobBefore = bob.messages.length;

  desktop.send({ type: 'create_folder', name: '机械臂' });
  const project = byName(phone, '机械臂');
  assert.ok(project, '手机版收到了新建的文件夹');
  desktop.send({ type: 'move_session', machineId: 'workbox', sessionId: 'web', folderId: project.id });
  assert.deepEqual(filing(phone, 'workbox'), { web: project.id });
  desktop.send({ type: 'rename_folder', folderId: project.id, newName: '机械臂二期' });
  assert.deepEqual(lastTree(phone).map(f => f.name), ['机械臂二期']);

  assert.equal(bob.messages.length, bobBefore, 'bob 的连接一条消息都没多');
});

test('嵌套、挪动、删除走完整条链路：删除时里面的会话提到上一层', () => {
  const relay = new RelayServer();
  owners.setOwner('laptop-a', 'web', 'alice');
  owners.setOwner('gpubox1', 'train', 'alice');
  fakeMachine(relay, 'laptop-a', [{ sessionId: 'web' }]);
  fakeMachine(relay, 'gpubox1', [{ sessionId: 'train' }]);
  const alice = fakeBrowser(relay, ALICE);
  alice.send({ type: 'create_folder', name: '机械臂' });
  const root = byName(alice, '机械臂');
  alice.send({ type: 'create_folder', name: '训练', parentId: root.id });
  const sub = byName(alice, '训练');
  assert.equal(sub.parentId, root.id);
  alice.send({ type: 'move_session', machineId: 'laptop-a', sessionId: 'web', folderId: sub.id });
  alice.send({ type: 'move_session', machineId: 'gpubox1', sessionId: 'train', folderId: sub.id });

  alice.send({ type: 'move_folder', folderId: sub.id, parentId: null });
  assert.equal(byName(alice, '训练').parentId, null);
  alice.send({ type: 'move_folder', folderId: sub.id, parentId: root.id });
  // 成环的挪动被拒，树原样重推一次（前端先改了本地，靠这一发改回来）
  const before = alice.messages.length;
  alice.send({ type: 'move_folder', folderId: root.id, parentId: sub.id });
  assert.equal(alice.messages.length, before + 1);
  assert.equal(byName(alice, '机械臂').parentId, null);

  alice.send({ type: 'delete_folder', folderId: sub.id });
  assert.deepEqual(lastTree(alice).map(f => f.name), ['机械臂']);
  assert.deepEqual(filing(alice, 'laptop-a'), { web: root.id });
  assert.deepEqual(filing(alice, 'gpubox1'), { train: root.id });
  alice.send({ type: 'delete_folder', folderId: root.id });
  assert.deepEqual(lastTree(alice), []);
  assert.deepEqual(filing(alice, 'laptop-a'), { web: null });
});

// ── relay：权限 ──────────────────────────────────────────────

test('两个用户互不可见：树各是各的，别人的文件夹改不了、删不了、挂不进去、放不进会话', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'bobs', 'bob');
  fakeMachine(relay, 'workbox', [{ sessionId: 'bobs' }]);
  const alice = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  alice.send({ type: 'create_folder', name: 'alice的' });
  bob.send({ type: 'create_folder', name: 'bob的' });
  const alices = byName(alice, 'alice的');
  const bobs = byName(bob, 'bob的');
  assert.deepEqual(lastTree(bob).map(f => f.name), ['bob的']);

  for (const msg of [
    { type: 'rename_folder', folderId: alices.id, newName: '抢过来' },
    { type: 'delete_folder', folderId: alices.id },
    { type: 'move_folder', folderId: alices.id, parentId: null },
    { type: 'move_folder', folderId: bobs.id, parentId: alices.id },
    { type: 'create_folder', name: '子', parentId: alices.id },
    { type: 'move_session', machineId: 'workbox', sessionId: 'bobs', folderId: alices.id },
  ]) {
    bob.messages.length = 0;
    bob.send(msg);
    assert.deepEqual(bob.messages.map(m => m.type), ['folder_error'], `${msg.type} 应只回一条 folder_error`);
  }
  assert.deepEqual(store.listFolders('alice'), [{ id: alices.id, name: 'alice的', parentId: null }]);
  assert.deepEqual(store.listFolders('bob'), [{ id: bobs.id, name: 'bob的', parentId: null }]);
  assert.equal(store.folderOf('bob', 'workbox', 'bobs'), null);
});

test('别人的文件夹与不存在的文件夹回同一句，不透露 id 是否存在', () => {
  const relay = new RelayServer();
  const alice = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  alice.send({ type: 'create_folder', name: 'alice的' });
  bob.messages.length = 0;
  bob.send({ type: 'rename_folder', folderId: byName(alice, 'alice的').id, newName: 'x' });
  bob.send({ type: 'rename_folder', folderId: 'no-such-folder', newName: 'x' });
  assert.equal(bob.messages[0].error, bob.messages[1].error);
});

test('不能归类看不见的会话：不登记，回一条拒绝', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'bobs', 'bob');
  fakeMachine(relay, 'workbox', [{ sessionId: 'bobs' }]);
  const alice = fakeBrowser(relay, ALICE);
  alice.send({ type: 'create_folder', name: 'alice的' });
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 'bobs', folderId: byName(alice, 'alice的').id });
  assert.equal(store.folderOf('alice', 'workbox', 'bobs'), null);
  assert.equal(alice.messages.at(-1)?.type, 'pty_error');
});

test('管理员也只有自己的树：看不到别人的文件夹；能把别人的会话放进自己的文件夹，会话主人那边不变', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'web', 'alice');
  fakeMachine(relay, 'workbox', [{ sessionId: 'web' }]);
  const admin = fakeBrowser(relay, ADMIN);
  const alice = fakeBrowser(relay, ALICE);
  alice.send({ type: 'create_folder', name: 'alice的' });
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 'web', folderId: byName(alice, 'alice的').id });
  assert.deepEqual(lastTree(admin), [], '管理员收不到别人的树');
  relay.handleMachineMessage('workbox', JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'web' }] }));
  assert.deepEqual(filing(admin, 'workbox'), { web: null }, '别人的归类不进管理员的列表');

  admin.send({ type: 'rename_folder', folderId: byName(alice, 'alice的').id, newName: '管理员改的' });
  assert.equal(admin.messages.at(-1)?.type, 'folder_error');

  admin.send({ type: 'create_folder', name: '巡检' });
  admin.send({ type: 'move_session', machineId: 'workbox', sessionId: 'web', folderId: byName(admin, '巡检').id });
  assert.deepEqual(filing(admin, 'workbox'), { web: byName(admin, '巡检').id });
  relay.handleMachineMessage('workbox', JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'web' }] }));
  assert.deepEqual(filing(alice, 'workbox'), { web: byName(alice, 'alice的').id });
});

test('管理员开着「隐藏他人会话」时，放在自己文件夹里的别人的会话一样被藏起来；关掉后还在原来的文件夹里', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'web', 'alice');
  owners.setOwner('workbox', 'mine', 'admin');
  fakeMachine(relay, 'workbox', [{ sessionId: 'web' }, { sessionId: 'mine' }]);
  const admin = fakeBrowser(relay, ADMIN);
  admin.send({ type: 'create_folder', name: '巡检' });
  const folder = byName(admin, '巡检');
  admin.send({ type: 'move_session', machineId: 'workbox', sessionId: 'web', folderId: folder.id });
  admin.send({ type: 'move_session', machineId: 'workbox', sessionId: 'mine', folderId: folder.id });

  admin.send({ type: 'set_visibility_scope', ownOnly: true });
  assert.deepEqual(filing(admin, 'workbox'), { mine: folder.id });
  admin.send({ type: 'set_visibility_scope', ownOnly: false });
  assert.deepEqual(filing(admin, 'workbox'), { web: folder.id, mine: folder.id });
});

test('共享进来的会话可以放进自己的文件夹，主人那边不受影响；共享撤回就看不见，再共享回来还在那个文件夹里', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'bobs', 'bob');
  owners.addShare('workbox', 'bobs', 'alice');
  fakeMachine(relay, 'workbox', [{ sessionId: 'bobs' }]);
  const alice = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  alice.send({ type: 'create_folder', name: '协作' });
  const folder = byName(alice, '协作');
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 'bobs', folderId: folder.id });
  assert.deepEqual(filing(alice, 'workbox'), { bobs: folder.id });
  relay.refreshSessionLists();
  assert.deepEqual(filing(bob, 'workbox'), { bobs: null });

  owners.removeShare('workbox', 'bobs', 'alice');
  relay.refreshSessionLists();
  assert.deepEqual(filing(alice, 'workbox'), {});
  owners.addShare('workbox', 'bobs', 'alice');
  relay.refreshSessionLists();
  assert.deepEqual(filing(alice, 'workbox'), { bobs: folder.id });
});

// ── relay：会话的生命周期 ────────────────────────────────────

test('会话改名后仍在原来的文件夹里（sessionId 就是 tmux 名，改名后它会变）', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'old', 'alice');
  const machine = fakeMachine(relay, 'workbox', [{ sessionId: 'old' }]);
  const alice = fakeBrowser(relay, ALICE);
  alice.send({ type: 'create_folder', name: '机械臂' });
  const folder = byName(alice, '机械臂');
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 'old', folderId: folder.id });

  machine.report({ type: 'session_renamed', oldSessionId: 'old', newSessionId: 'new' });
  machine.report({ type: 'active_sessions', sessions: [{ sessionId: 'new' }] });
  assert.deepEqual(filing(alice, 'workbox'), { new: folder.id });
});

test('停掉会话会清掉归属：以后再建同名会话不会一出现就躺在那个文件夹里', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'main', 'alice');
  const machine = fakeMachine(relay, 'workbox', [{ sessionId: 'main' }]);
  const alice = fakeBrowser(relay, ALICE);
  alice.send({ type: 'create_folder', name: '机械臂' });
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: byName(alice, '机械臂').id });
  alice.send({ type: 'stop_terminal', machineId: 'workbox', sessionId: 'main' });
  assert.equal(store.folderOf('alice', 'workbox', 'main'), null);
  machine.report({ type: 'active_sessions', sessions: [{ sessionId: 'main' }] });
  assert.deepEqual(filing(alice, 'workbox'), { main: null });
});

test('开发机下线再上线：归属留着，会话回来时还在原来的文件夹里；不在线时也能归类', () => {
  const relay = new RelayServer();
  owners.setOwner('gpubox1', 'train', 'alice');
  owners.setOwner('gpubox1', 'eval', 'alice');
  const ws = { readyState: 1, send: () => {} };
  relay.registerMachine('gpubox1', ws);
  relay.handleMachineMessage('gpubox1', JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'train' }, { sessionId: 'eval' }] }));
  const alice = fakeBrowser(relay, ALICE);
  alice.send({ type: 'create_folder', name: '机械臂' });
  const folder = byName(alice, '机械臂');
  alice.send({ type: 'move_session', machineId: 'gpubox1', sessionId: 'train', folderId: folder.id });

  relay._handleMachineClose('gpubox1', ws);
  assert.equal(relay.machines.has('gpubox1'), false);
  assert.equal(store.folderOf('alice', 'gpubox1', 'train'), folder.id, '下线不清归属');
  alice.send({ type: 'move_session', machineId: 'gpubox1', sessionId: 'eval', folderId: folder.id });

  fakeMachine(relay, 'gpubox1', [{ sessionId: 'train' }, { sessionId: 'eval' }]);
  assert.deepEqual(filing(alice, 'gpubox1'), { train: folder.id, eval: folder.id });
});

// ── relay：旧文件夹导入 ──────────────────────────────────────

test('开发机上报旧文件夹：导进主人的树并推给他，旧树本身不再下发给任何浏览器', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'a-sess', 'alice');
  owners.setOwner('workbox', 'b-sess', 'bob');
  const sessions = [{ sessionId: 'a-sess', folderId: 'fa' }, { sessionId: 'b-sess', folderId: 'fb' }];
  const machine = fakeMachine(relay, 'workbox', sessions);
  const alice = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  const admin = fakeBrowser(relay, ADMIN);

  machine.report({ type: 'folders', folders: [
    { id: 'fa', name: 'alice的', parentId: null },
    { id: 'fb', name: 'bob的', parentId: null },
    { id: 'fc', name: '没人认领的空文件夹', parentId: null },
  ] });

  for (const b of [alice, bob, admin]) assert.equal(b.messages.some(m => m.type === 'folders'), false);
  assert.deepEqual(lastTree(alice).map(f => f.name), ['alice的']);
  assert.deepEqual(lastTree(bob).map(f => f.name), ['bob的']);
  assert.deepEqual(lastTree(admin), [], '无主的旧文件夹不进任何人的树');
  assert.deepEqual(filing(alice, 'workbox'), { 'a-sess': byName(alice, 'alice的').id });
  assert.deepEqual(filing(bob, 'workbox'), { 'b-sess': byName(bob, 'bob的').id });
});

test('导入幂等：开发机每轮扫描都重报 folders，机器断线重连、relay 重新收到同一批，都不会多出文件夹', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 's', 'alice');
  const legacy = { type: 'folders', folders: [{ id: 'fa', name: '旧分组', parentId: null }] };
  const sessions = [{ sessionId: 's', folderId: 'fa' }];
  const first = fakeMachine(relay, 'workbox', sessions);
  const alice = fakeBrowser(relay, ALICE);
  first.report(legacy);
  first.report(legacy);
  const treePushes = alice.messages.filter(m => m.type === 'project_folders').length;

  const again = fakeMachine(relay, 'workbox', sessions);   // 同名机器重连，顶掉旧连接
  again.report(legacy);
  again.report({ type: 'active_sessions', sessions });
  again.report(legacy);

  assert.deepEqual(store.listFolders('alice').map(f => f.name), ['旧分组']);
  assert.equal(alice.messages.filter(m => m.type === 'project_folders').length, treePushes, '没有变化就不重推树');
  assert.deepEqual(filing(alice, 'workbox'), { s: byName(alice, '旧分组').id });
});

test('旧文件夹导入后用户把会话拖出来：开发机继续报旧的 folderId，也不会被塞回去', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 's', 'alice');
  const sessions = [{ sessionId: 's', folderId: 'fa' }];
  const machine = fakeMachine(relay, 'workbox', sessions);
  const alice = fakeBrowser(relay, ALICE);
  machine.report({ type: 'folders', folders: [{ id: 'fa', name: '旧分组', parentId: null }] });
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 's', folderId: null });
  machine.report({ type: 'active_sessions', sessions });
  machine.report({ type: 'folders', folders: [{ id: 'fa', name: '旧分组', parentId: null }] });
  assert.deepEqual(filing(alice, 'workbox'), { s: null });
});

test('旧文件夹导入时没在跑、后来才出现的会话，出现的那一轮就落在导入后的文件夹里', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'early', 'alice');
  owners.setOwner('workbox', 'late', 'alice');
  const machine = fakeMachine(relay, 'workbox', [{ sessionId: 'early', folderId: 'fa' }]);
  const alice = fakeBrowser(relay, ALICE);
  machine.report({ type: 'folders', folders: [{ id: 'fa', name: '旧分组', parentId: null }] });
  machine.report({ type: 'active_sessions', sessions: [{ sessionId: 'early', folderId: 'fa' }, { sessionId: 'late', folderId: 'fa' }] });
  const id = byName(alice, '旧分组').id;
  assert.deepEqual(filing(alice, 'workbox'), { early: id, late: id });
});

test('无主的旧文件夹：之后台账里有了主人，这台机器下一次上报时导入', () => {
  const relay = new RelayServer();
  const machine = fakeMachine(relay, 'workbox', []);
  const alice = fakeBrowser(relay, ALICE);
  const legacy = { type: 'folders', folders: [{ id: 'loose', name: '游离空文件夹', parentId: null }] };
  machine.report(legacy);
  assert.deepEqual(lastTree(alice), []);
  owners.setFolderOwner('workbox', 'loose', 'alice');
  machine.report(legacy);
  assert.deepEqual(lastTree(alice).map(f => f.name), ['游离空文件夹']);
});

// ── 落盘 ────────────────────────────────────────────────────

test('写进 users.db 同目录的 session-folders.json：重新载入后树、归属、导入台账都还在', () => {
  const file = path.join(tempDir, store.FILE_NAME);
  /** 数据文件里这条用例要核对的部分。 */
  interface OnDisk {
    version: number;
    folders: { name: string }[];
    assignments: { owner: string; machineId: string; sessionId: string; folderId: string }[];
  }
  const onDisk = (): OnDisk => JSON.parse(fs.readFileSync(file, 'utf8'));

  assert.deepEqual(store.init(tempDir), { folders: 0, assignments: 0 });
  assert.equal(fs.existsSync(file), false, '没有改动就不建文件');
  const project = createFolder('alice', '机械臂');
  const sub = createFolder('alice', '训练', project.id);
  store.createFolder('bob', 'bob的');
  store.assignSession('alice', 'laptop-a', 'web', project.id);
  store.assignSession('alice', 'gpubox1', 'train', sub.id);
  store.importLegacyFolders('workbox', [{ id: 'w1', name: '旧分组', parentId: null }], () => 'alice');
  store.importLegacyAssignments('workbox', [{ sessionId: 'old-s', folderId: 'w1' }]);
  assert.equal(onDisk().version, 1);
  assert.equal(onDisk().folders.length, 4);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  store._resetForTest();
  assert.equal(store.folderOf('alice', 'laptop-a', 'web'), null);
  assert.deepEqual(store.init(tempDir), { folders: 4, assignments: 3 });
  assert.equal(store.folderOf('alice', 'laptop-a', 'web'), project.id);
  assert.equal(store.folderOf('alice', 'gpubox1', 'train'), sub.id);
  assert.deepEqual(store.listFolders('bob').map(f => f.name), ['bob的']);
  // 导入台账也回来了：同一批旧文件夹不会再导一遍，拖出来的会话不会被塞回去
  assert.deepEqual(store.importLegacyFolders('workbox', [{ id: 'w1', name: '旧分组', parentId: null }], () => 'alice'), []);
  store.assignSession('alice', 'workbox', 'old-s', null);
  store._resetForTest();
  store.init(tempDir);
  assert.deepEqual(store.importLegacyAssignments('workbox', [{ sessionId: 'old-s', folderId: 'w1' }]), []);
  assert.equal(store.folderOf('alice', 'workbox', 'old-s'), null);

  store.renameSession('laptop-a', 'web', 'site');
  store.removeSession('gpubox1', 'train');
  store.deleteFolder('alice', sub.id);
  assert.deepEqual(onDisk().assignments, [{ owner: 'alice', machineId: 'laptop-a', sessionId: 'site', folderId: project.id }]);
  assert.deepEqual(onDisk().folders.map(f => f.name).sort(), ['bob的', '旧分组', '机械臂'].sort());
});

test('数据文件坏了直接报错，不当成空的继续跑（否则下一次写入就把所有人的文件夹覆盖没了）', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'broken-'));
  fs.writeFileSync(path.join(dir, store.FILE_NAME), '{"version":1,"folders":[');
  assert.throws(() => store.init(dir), SyntaxError);
  assert.equal(fs.readFileSync(path.join(dir, store.FILE_NAME), 'utf8'), '{"version":1,"folders":[', '坏文件原样留着');
});
