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
    { panel: { todos: [], documents: [] }, id: project.id, name: '机械臂', parentId: null },
    { panel: { todos: [], documents: [] }, id: sub.id, name: '训练', parentId: project.id },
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
    ['b', a.id], ['c', null], ['a', c.id],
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

test('会话改名到一个以前用过的名字：以旧名的完整状态替换新名，新名上残留的归属（旧名没归类也一样）清掉', () => {
  const fa = createFolder('alice', 'a');
  const fb = createFolder('bob', 'b');
  // 以前叫 build 的会话退出了，两个人当时的归类都还留着
  store.assignSession('alice', 'm1', 'build', fa.id);
  store.assignSession('bob', 'm1', 'build', fb.id);
  // alice 把另一个会话（她放在 a 里，bob 没归过类）改成 build
  store.assignSession('alice', 'm1', 'scratch', fa.id);
  assert.deepEqual(store.renameSession('m1', 'scratch', 'build').sort(), ['alice', 'bob']);
  assert.equal(store.folderOf('alice', 'm1', 'build'), fa.id);
  assert.equal(store.folderOf('bob', 'm1', 'build'), null, 'bob 当年的归类不能套到改名后的会话上');
  assert.equal(store.folderOf('alice', 'm1', 'scratch'), null);
  // 旧名谁都没归过类时同样清掉新名上的残留
  store.assignSession('bob', 'm1', 'old-name', fb.id);
  assert.deepEqual(store.renameSession('m1', 'plain', 'old-name'), ['bob']);
  assert.equal(store.folderOf('bob', 'm1', 'old-name'), null);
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

test('文件夹内置顶：每个文件夹一个，置顶另一个就换掉；没归类的不能置顶；改名、迁移跟着走，离开文件夹、停掉、删文件夹时取消', () => {
  const project = createFolder('alice', '机械臂');
  const other = createFolder('alice', '别的');
  store.assignSession('alice', 'laptop-a', 'web', project.id);
  store.assignSession('alice', 'gpubox1', 'train', project.id);
  store.assignSession('alice', 'laptop-a', 'notes', other.id);
  assert.equal(store.pinInFolder('alice', 'laptop-a', 'loose', true), false, '没归类的会话没有文件夹可置顶');
  assert.equal(store.pinInFolder('bob', 'laptop-a', 'web', true), false, '别人眼里它没归类');
  assert.equal(store.pinInFolder('alice', 'laptop-a', 'web', true), true);
  assert.equal(store.pinInFolder('alice', 'laptop-a', 'web', true), false, '已经置顶');
  assert.equal(store.pinInFolder('alice', 'laptop-a', 'notes', true), true, '别的文件夹各有各的');
  assert.equal(store.pinInFolder('alice', 'gpubox1', 'train', true), true);
  assert.equal(store.pinnedInFolder('alice', 'laptop-a', 'web'), false, '同一个文件夹只置顶一个');
  assert.equal(store.pinnedInFolder('alice', 'gpubox1', 'train'), true);
  assert.equal(store.pinnedInFolder('alice', 'laptop-a', 'notes'), true);

  store.assignSession('alice', 'gpubox1', 'train', project.id, 1);
  assert.equal(store.pinnedInFolder('alice', 'gpubox1', 'train'), true, '在同一个文件夹里换位置不取消');
  store.renameSession('gpubox1', 'train', 'train-2');
  assert.equal(store.pinnedInFolder('alice', 'gpubox1', 'train-2'), true, '改名后还是它');
  store.transferSession({ machineId: 'gpubox1', sessionId: 'train-2' }, { machineId: 'workbox', sessionId: 'train-2' }, 'mg-pin0000001');
  assert.equal(store.pinnedInFolder('alice', 'workbox', 'train-2'), true, '迁到别的机器后还是它');
  store.assignSession('alice', 'workbox', 'train-2', other.id);
  assert.equal(store.pinnedInFolder('alice', 'workbox', 'train-2'), false, '挪去别的文件夹不带置顶');
  assert.equal(store.pinnedInFolder('alice', 'laptop-a', 'notes'), true, '也不顶掉那个文件夹原来的置顶');
  store.assignSession('alice', 'workbox', 'train-2', project.id);
  assert.equal(store.pinnedInFolder('alice', 'workbox', 'train-2'), false, '挪回来也不会恢复');

  assert.equal(store.pinInFolder('alice', 'laptop-a', 'web', true), true);
  store.removeSession('laptop-a', 'web');
  store.assignSession('alice', 'laptop-a', 'web', project.id);
  assert.equal(store.pinnedInFolder('alice', 'laptop-a', 'web'), false, '停掉后再出现的同名会话不是置顶的');
  assert.equal(store.pinInFolder('alice', 'laptop-a', 'notes', false), true);
  assert.equal(store.pinnedInFolder('alice', 'laptop-a', 'notes'), false);

  const parent = createFolder('alice', '上层');
  const child = createFolder('alice', '下层', parent.id);
  store.assignSession('alice', 'laptop-a', 'deep', child.id);
  store.pinInFolder('alice', 'laptop-a', 'deep', true);
  store.deleteFolder('alice', child.id);
  assert.equal(store.folderOf('alice', 'laptop-a', 'deep'), parent.id);
  assert.equal(store.pinnedInFolder('alice', 'laptop-a', 'deep'), false, '提到上一层的会话不带走置顶');
});

test('文件夹内置顶经 relay：列表里带 folderPinned，同一个人的页面都跟上，别人看不到；没归类的置顶请求不生效', () => {
  const relay = new RelayServer();
  owners.setOwner('laptop-a', 'web', 'alice');
  owners.setOwner('laptop-a', 'notes', 'alice');
  fakeMachine(relay, 'laptop-a', [{ sessionId: 'web' }, { sessionId: 'notes' }]);
  const alice = fakeBrowser(relay, ALICE);
  const phone = fakeBrowser(relay, ALICE);
  const admin = fakeBrowser(relay, ADMIN);
  const project = createFolder('alice', '机械臂');
  alice.send({ type: 'move_session', machineId: 'laptop-a', sessionId: 'web', folderId: project.id });
  alice.send({ type: 'move_session', machineId: 'laptop-a', sessionId: 'notes', folderId: project.id });
  const pinned = (browser: Browser) => Object.fromEntries((browser.messages.filter(m => m.type === 'active_sessions' && m.machineId === 'laptop-a').at(-1)?.sessions ?? [])
    .map(s => [s.sessionId, Boolean((s as SessionRow & { folderPinned?: boolean }).folderPinned)]));

  alice.send({ type: 'pin_in_folder', machineId: 'laptop-a', sessionId: 'notes', pinned: true });
  assert.deepEqual(pinned(alice), { web: false, notes: true });
  assert.deepEqual(pinned(phone), { web: false, notes: true }, '手机版同时收到');
  assert.equal(alice.messages.at(-1)?.type, 'session_action_succeeded');
  const before = admin.messages.length;
  relay.handleMachineMessage('laptop-a', JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'web' }, { sessionId: 'notes' }, { sessionId: 'tmp' }] }));
  assert.ok(admin.messages.slice(before).some(m => m.type === 'active_sessions'), '开发机重报后管理员也收到新列表');
  assert.deepEqual(pinned(admin), { web: false, notes: false, tmp: false }, '置顶是 alice 自己的整理');
  assert.equal(pinned(alice).notes, true);

  alice.send({ type: 'pin_in_folder', machineId: 'laptop-a', sessionId: 'web', pinned: true });
  assert.deepEqual(pinned(alice), { web: true, notes: false }, '换成另一个');
  alice.send({ type: 'pin_in_folder', machineId: 'laptop-a', sessionId: 'web', pinned: 'yes' });
  assert.equal(store.pinnedInFolder('alice', 'laptop-a', 'web'), true, 'pinned 不是布尔值的请求丢掉');
  alice.send({ type: 'move_session', machineId: 'laptop-a', sessionId: 'web', folderId: null });
  assert.deepEqual(pinned(alice), { web: false, notes: false }, '拿出文件夹就不再置顶');
  alice.send({ type: 'pin_in_folder', machineId: 'laptop-a', sessionId: 'web', pinned: true });
  assert.equal(store.pinnedInFolder('alice', 'laptop-a', 'web'), false);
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

test('旧文件夹晚导入：用户在那之前亲手「放进又移出」过的会话，导入后不会被旧归属塞回去', () => {
  const mine = createFolder('alice', '新建的');
  // 旧文件夹 w-ai 暂时无主，没导；用户先把会话放进自己的新文件夹，又明确移出
  store.importLegacyFolders('workbox', LEGACY_WORKBOX, () => null);
  const report = [{ sessionId: 'now', folderId: 'w-ai' }];
  assert.deepEqual(store.importLegacyAssignments('workbox', report), []);
  store.assignSession('alice', 'workbox', 'now', mine.id);
  store.assignSession('alice', 'workbox', 'now', null);
  // 之后机器配了默认主人，旧树导进 alice 的树
  store.importLegacyFolders('workbox', LEGACY_WORKBOX, allAlice);
  assert.deepEqual(store.importLegacyAssignments('workbox', report), []);
  assert.equal(store.folderOf('alice', 'workbox', 'now'), null, '明确移出的不被旧数据改回去');
  // 别人整理过不算数：bob 动的是他自己的树，旧归属照样进文件夹主人 alice 的树
  store.assignSession('bob', 'workbox', 'other', createFolder('bob', 'bob的').id);
  assert.deepEqual(store.importLegacyAssignments('workbox', [{ sessionId: 'other', folderId: 'w-ai' }]), ['alice']);
});

test('导入不受手动新建的上限限制（存量全保留）；超过上限的人只是不能再新建', () => {
  const many = Array.from({ length: store.MAX_FOLDERS_PER_USER + 20 }, (_, i) => ({ id: `w${i}`, name: `旧${i}`, parentId: null }));
  store.importLegacyFolders('workbox', many, allAlice);
  assert.equal(store.listFolders('alice').length, store.MAX_FOLDERS_PER_USER + 20);
  assert.equal(store.createFolder('alice', '再建一个'), null);
});

test('同名根级文件夹的原名已经很长：先截原名、给机器后缀留位置，导进来的两个仍然分得开', () => {
  const long = '长'.repeat(80);
  store.importLegacyFolders('workbox', [{ id: 'w-long', name: long, parentId: null }], allAlice);
  store.importLegacyFolders('laptop-a.tailnet-example.ts.net', [{ id: 'l-long', name: long, parentId: null }], allAlice);
  const names = store.listFolders('alice').map(f => f.name);
  assert.equal(names[0], long);
  assert.equal(Array.from(names[1]).length, 80);
  assert.ok(names[1].endsWith('（laptop-a）'), names[1]);
  assert.notEqual(names[0], names[1]);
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
  fakeMachine(relay, 'laptop-a', []);
  store.createFolder('alice', '机械臂');
  const alice = fakeBrowser(relay, ALICE);
  const bob = fakeBrowser(relay, BOB);
  assert.deepEqual(lastTree(alice).map(f => f.name), ['机械臂']);
  assert.deepEqual(lastTree(bob), []);
  const types = alice.messages.map(m => m.type);
  assert.ok(types.indexOf('project_folders') < types.indexOf('active_sessions'));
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
    // 拒绝之后把权威的树（归类请求还有那台机器的会话）重推一次：页面上先改了的那一下靠它改回去
    const resync = msg.type === 'move_session' ? ['project_folders', 'active_sessions'] : ['project_folders'];
    assert.deepEqual(bob.messages.map(m => m.type), ['folder_error', ...resync], `${msg.type} 应回一条 folder_error 并重推`);
    assert.deepEqual(lastTree(bob), [{ panel: { todos: [], documents: [] }, id: bobs.id, name: 'bob的', parentId: null }]);
  }
  assert.deepEqual(store.listFolders('alice'), [{ panel: { todos: [], documents: [] }, id: alices.id, name: 'alice的', parentId: null }]);
  assert.deepEqual(store.listFolders('bob'), [{ panel: { todos: [], documents: [] }, id: bobs.id, name: 'bob的', parentId: null }]);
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
  const errors = bob.messages.filter(m => m.type === 'folder_error');
  assert.equal(errors.length, 2);
  assert.equal(errors[0].error, errors[1].error);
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

  admin.messages.length = 0;
  admin.send({ type: 'rename_folder', folderId: byName(alice, 'alice的').id, newName: '管理员改的' });
  assert.equal(admin.messages[0]?.type, 'folder_error');
  assert.equal(byName(alice, 'alice的').name, 'alice的');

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

test('会话改名后仍在原来的文件夹里（sessionId 就是 zmx 名，改名后它会变）', () => {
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

test('停掉会话会清掉归属：开发机确认它没了（列表里消失）才清，以后再建同名会话不会一出现就躺在那个文件夹里', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'main', 'alice');
  const machine = fakeMachine(relay, 'workbox', [{ sessionId: 'main' }]);
  const alice = fakeBrowser(relay, ALICE);
  alice.send({ type: 'create_folder', name: '机械臂' });
  const folder = byName(alice, '机械臂');
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: folder.id });
  alice.send({ type: 'stop_terminal', machineId: 'workbox', sessionId: 'main' });
  assert.equal(machine.sent.at(-1)?.type, 'pty_kill');
  // pty_kill 没有回执：kill 之前就扫好的那一轮列表里它还在，这时不清
  machine.report({ type: 'active_sessions', sessions: [{ sessionId: 'main' }] });
  assert.equal(store.folderOf('alice', 'workbox', 'main'), folder.id);
  machine.report({ type: 'active_sessions', sessions: [] });
  assert.equal(store.folderOf('alice', 'workbox', 'main'), null);
  machine.report({ type: 'active_sessions', sessions: [{ sessionId: 'main' }] });
  assert.deepEqual(filing(alice, 'workbox'), { main: null });
});

test('停止没发出去（确认框开着时机器下线了）：回一条错误，所有人的归类原样留着', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'main', 'alice');
  const ws = { readyState: 1, send: () => {} };
  relay.registerMachine('workbox', ws);
  relay.handleMachineMessage('workbox', JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'main' }] }));
  const alice = fakeBrowser(relay, ALICE);
  alice.send({ type: 'create_folder', name: '机械臂' });
  const folder = byName(alice, '机械臂');
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: folder.id });
  relay._handleMachineClose('workbox', ws);
  alice.messages.length = 0;
  alice.send({ type: 'stop_terminal', machineId: 'workbox', sessionId: 'main' });
  assert.deepEqual(alice.messages.map(m => [m.type, m.error]), [['pty_error', 'Machine unavailable']]);
  assert.equal(store.folderOf('alice', 'workbox', 'main'), folder.id);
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
  owners.setFolderOwners([{ machineId: 'workbox', id: 'loose', owner: 'alice' }]);
  machine.report(legacy);
  assert.deepEqual(lastTree(alice).map(f => f.name), ['游离空文件夹']);
});

// ── 落盘 ────────────────────────────────────────────────────

test('写进 users.db 同目录的 project-folders.json：重新载入后树、归属、导入台账都还在', () => {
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
  assert.equal(onDisk().version, 6);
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

  store.pinInFolder('alice', 'laptop-a', 'web', true);
  store._resetForTest();
  store.init(tempDir);
  assert.equal(store.pinnedInFolder('alice', 'laptop-a', 'web'), true, '文件夹内置顶也落盘');

  store.renameSession('laptop-a', 'web', 'site');
  store.removeSession('gpubox1', 'train');
  store.deleteFolder('alice', sub.id);
  assert.deepEqual(onDisk().assignments, [{ owner: 'alice', machineId: 'laptop-a', sessionId: 'site', folderId: project.id, order: 0 }]);
  assert.deepEqual(onDisk().folders.map(f => f.name).sort(), ['bob的', '旧分组', '机械臂'].sort());
});

test('数据文件坏了直接报错，不当成空的继续跑（否则下一次写入就把所有人的文件夹覆盖没了）', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'broken-'));
  fs.writeFileSync(path.join(dir, store.FILE_NAME), '{"version":1,"folders":[');
  assert.throws(() => store.init(dir), /不是合法的 JSON/);
  assert.equal(fs.readFileSync(path.join(dir, store.FILE_NAME), 'utf8'), '{"version":1,"folders":[', '坏文件原样留着');
  // 没载入成功就不绑定数据文件：之后的改动不会把坏文件覆盖掉
  createFolder('alice', '启动失败之后');
  assert.equal(fs.readFileSync(path.join(dir, store.FILE_NAME), 'utf8'), '{"version":1,"folders":[');
});

/** 写一份数据文件；data 里没给的部分用一份合法的空骨架补齐。 */
function writeDataFile(dir: string, data: Record<string, unknown>): void {
  const base = { version: 1, folders: [], assignments: [], organized: [], imported: { folders: [], sessions: [] } };
  fs.writeFileSync(path.join(dir, store.FILE_NAME), JSON.stringify({ ...base, ...data }));
}
const folderRow = (id: string, owner: string, parentId: string | null = null) => ({ id, owner, name: id, parentId, createdAt: 1 });

test('能解析、但内容坏了的数据文件同样拒绝载入：版本不认识、id 重复、归属指向别人的文件夹、父级不存在或成环', () => {
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ['版本', { version: 7 }, /不认识的版本 7/],
    ['重复 id', { folders: [folderRow('f1', 'alice'), folderRow('f1', 'bob')] }, /文件夹 id 重复：f1/],
    ['跨主人归属', {
      folders: [folderRow('f1', 'alice')],
      assignments: [{ owner: 'bob', machineId: 'workbox', sessionId: 'main', folderId: 'f1' }],
    }, /bob 的归属指向不存在或别人的文件夹 f1/],
    ['归属重复', {
      folders: [folderRow('f1', 'alice'), folderRow('f2', 'alice')],
      assignments: [
        { owner: 'alice', machineId: 'workbox', sessionId: 'main', folderId: 'f1' },
        { owner: 'alice', machineId: 'workbox', sessionId: 'main', folderId: 'f2' },
      ],
    }, /归属重复/],
    ['父级不存在', { folders: [folderRow('f1', 'alice', 'gone')] }, /父级 gone 不存在/],
    ['父级是别人的', { folders: [folderRow('f1', 'alice'), folderRow('f2', 'bob', 'f1')] }, /不是同一个人的/],
    ['成环', { folders: [folderRow('f1', 'alice', 'f2'), folderRow('f2', 'alice', 'f1')] }, /成环/],
    ['缺 organized', { organized: undefined }, /organized 不是数组/],
    ['旧版本带文件夹内置顶', { folders: [{ ...folderRow('f1', 'alice'), pinnedSession: { machineId: 'workbox', sessionId: 'main' } }] }, /文件夹内置顶的会话无效/],
    ['置顶的会话不在文件夹里', {
      version: 6, launches: [], transferReceipts: [],
      folders: [{ ...folderRow('f1', 'alice'), order: 0, panel: { todos: [], documents: [] }, pinnedSession: { machineId: 'workbox', sessionId: 'main' } }],
      assignments: [{ owner: 'alice', machineId: 'workbox', sessionId: 'other', folderId: 'f1', order: 0 }],
    }, /置顶的会话不在这个文件夹里/],
  ];
  for (const [what, data, error] of cases) {
    const dir = fs.mkdtempSync(path.join(tempDir, 'invalid-'));
    writeDataFile(dir, data);
    const before = fs.readFileSync(path.join(dir, store.FILE_NAME), 'utf8');
    assert.throws(() => store.init(dir), error, what);
    assert.deepEqual(store.listFolders('alice'), [], `${what}：坏数据一条都没装进内存`);
    createFolder('alice', '之后的改动');
    assert.equal(fs.readFileSync(path.join(dir, store.FILE_NAME), 'utf8'), before, `${what}：坏文件原样留着`);
    store._resetForTest();
  }
});

test('同目录下开发机格式的旧 session-folders.json（DB_PATH 指进 ~/.hare 时会这样）：relay 不读它、不动它', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'shared-home-'));
  const daemonFile = path.join(dir, 'session-folders.json');
  const daemonData = JSON.stringify({ folders: [{ id: 'd1', name: '开发机的', parentId: null }], assignments: { main: 'd1' } });
  fs.writeFileSync(daemonFile, daemonData);
  assert.notEqual(store.FILE_NAME, 'session-folders.json');
  assert.deepEqual(store.init(dir), { folders: 0, assignments: 0 });
  const folder = createFolder('alice', 'relay 的');
  store.assignSession('alice', 'workbox', 'main', folder.id);
  assert.equal(fs.readFileSync(daemonFile, 'utf8'), daemonData);
  store._resetForTest();
  assert.deepEqual(store.init(dir), { folders: 1, assignments: 1 });
  assert.deepEqual(store.listFolders('alice').map(f => f.name), ['relay 的']);
});

/** 让数据文件再也写不进去：换成一个非空目录（rename 到它上面必定失败，root 也一样）。 */
function breakDataFile(dir: string): void {
  const file = path.join(dir, store.FILE_NAME);
  fs.rmSync(file, { force: true });
  fs.mkdirSync(path.join(file, 'occupied'), { recursive: true });
}
function repairDataFile(dir: string): void {
  fs.rmSync(path.join(dir, store.FILE_NAME), { recursive: true, force: true });
}

test('落盘失败：内存退回改动之前、异常抛给调用方；修好之后重试同一个操作照常生效并落盘', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'readonly-'));
  store.init(dir);
  const project = createFolder('alice', '机械臂');
  const other = createFolder('alice', '官网');
  store.assignSession('alice', 'workbox', 'main', project.id);
  store.importLegacyFolders('workbox', [{ id: 'w1', name: '旧分组', parentId: null }], allAlice);
  breakDataFile(dir);

  assert.throws(() => store.assignSession('alice', 'workbox', 'main', other.id));
  assert.equal(store.folderOf('alice', 'workbox', 'main'), project.id, '移动没生效');
  assert.throws(() => store.assignSession('alice', 'workbox', 'main', null));
  assert.throws(() => store.createFolder('alice', '建不出来'));
  assert.throws(() => store.renameFolder('alice', project.id, '改不了'));
  assert.throws(() => store.deleteFolder('alice', project.id));
  assert.deepEqual(store.listFolders('alice').map(f => f.name), ['机械臂', '官网', '旧分组']);
  assert.equal(store.folderOf('alice', 'workbox', 'main'), project.id, '删除没生效，会话还在原来的文件夹里');
  // 导入台账同样没记上：修好之后下一次上报照样导
  assert.throws(() => store.importLegacyAssignments('workbox', [{ sessionId: 'old', folderId: 'w1' }]));
  assert.equal(store.folderOf('alice', 'workbox', 'old'), null);
  assert.throws(() => store.importLegacyFolders('laptop-a', [{ id: 'l1', name: '新机器的', parentId: null }], allAlice));

  repairDataFile(dir);
  assert.equal(store.assignSession('alice', 'workbox', 'main', other.id), true, '重试不会被当成「已经在那个文件夹里」跳过');
  assert.deepEqual(store.importLegacyAssignments('workbox', [{ sessionId: 'old', folderId: 'w1' }]), ['alice']);
  assert.deepEqual(store.importLegacyFolders('laptop-a', [{ id: 'l1', name: '新机器的', parentId: null }], allAlice), ['alice']);
  store._resetForTest();
  store.init(dir);
  assert.equal(store.folderOf('alice', 'workbox', 'main'), other.id);
  assert.equal(store.folderOf('alice', 'workbox', 'old'), named(store.listFolders('alice'), '旧分组').id);
});

test('relay：浏览器的文件夹改动落盘失败时，发起的页面收到 folder_error 和权威状态，先改了的本地状态被纠正', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'readonly-relay-'));
  store.init(dir);
  const relay = new RelayServer();
  owners.setOwner('workbox', 'main', 'alice');
  fakeMachine(relay, 'workbox', [{ sessionId: 'main' }]);
  const alice = fakeBrowser(relay, ALICE);
  const phone = fakeBrowser(relay, ALICE);
  alice.send({ type: 'create_folder', name: '机械臂' });
  alice.send({ type: 'create_folder', name: '官网' });
  const project = byName(alice, '机械臂');
  const site = byName(phone, '官网');
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: project.id });
  breakDataFile(dir);

  alice.messages.length = 0;
  phone.messages.length = 0;
  alice.send({ type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: site.id });
  assert.deepEqual(alice.messages.map(m => m.type), ['folder_error', 'project_folders', 'active_sessions']);
  assert.match(alice.messages[0].error ?? '', /保存失败，改动没有生效/);
  assert.deepEqual(filing(alice, 'workbox'), { main: project.id });
  assert.deepEqual(phone.messages, [], '没改成，别的页面不用动');

  alice.send({ type: 'rename_folder', folderId: project.id, newName: '改不了' });
  assert.equal(byName(alice, '机械臂').id, project.id);
  repairDataFile(dir);
});

test('改动被拒（目标文件夹刚在另一个页面被删了）：发起的页面收到权威的树和会话，原本在别的文件夹里的会话不会显示成没归类', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'main', 'alice');
  fakeMachine(relay, 'workbox', [{ sessionId: 'main' }]);
  const desktop = fakeBrowser(relay, ALICE);
  const phone = fakeBrowser(relay, ALICE);
  desktop.send({ type: 'create_folder', name: '机械臂' });
  desktop.send({ type: 'create_folder', name: '要删的' });
  const project = byName(desktop, '机械臂');
  const doomed = byName(desktop, '要删的');
  desktop.send({ type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: project.id });
  phone.send({ type: 'delete_folder', folderId: doomed.id });

  desktop.messages.length = 0;
  desktop.send({ type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: doomed.id });
  assert.deepEqual(desktop.messages.map(m => m.type), ['folder_error', 'project_folders', 'active_sessions']);
  assert.deepEqual(lastTree(desktop).map(f => f.name), ['机械臂']);
  assert.deepEqual(filing(desktop, 'workbox'), { main: project.id });
});

test('改名成「cc-」开头的名字：relay 不转给开发机，回一条改名失败（扫描会把前缀去掉，改名回执和列表对不上）', () => {
  const relay = new RelayServer();
  owners.setOwner('workbox', 'api', 'alice');
  const machine = fakeMachine(relay, 'workbox', [{ sessionId: 'api' }]);
  const alice = fakeBrowser(relay, ALICE);
  for (const newName of ['cc-review', '  cc-review', '-cc-review', 'cc.review', 'cc:review']) {
    alice.messages.length = 0;
    const before = machine.sent.length;
    alice.send({ type: 'rename_session', machineId: 'workbox', sessionId: 'api', newName });
    assert.equal(machine.sent.length, before, `${JSON.stringify(newName)} 不转给开发机`);
    assert.deepEqual(alice.messages.map(m => m.type), ['rename_error'], JSON.stringify(newName));
    assert.match(alice.messages[0].error ?? '', /cc-/);
  }
  // 别的名字照常转（开头不是 cc- 的，含 cc 也行）
  alice.send({ type: 'rename_session', machineId: 'workbox', sessionId: 'api', newName: 'review-cc-x' });
  assert.equal(machine.sent.at(-1)?.type, 'rename_session');
});

test('v1 migrates once to persisted v2 display order; v2 order survives rename, reload and failed writes', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'order-'));
  const file = path.join(dir, store.FILE_NAME);
  const old = {
    version: 1,
    folders: [
      { id: 'z', owner: 'alice', name: 'Z', parentId: null, createdAt: 1 },
      { id: 'a', owner: 'alice', name: 'A', parentId: null, createdAt: 2 },
    ],
    assignments: [
      { owner: 'alice', machineId: 'workbox', sessionId: 'main', folderId: 'z' },
      { owner: 'alice', machineId: 'gpubox1', sessionId: 'main', folderId: 'z' },
    ], organized: [], imported: { folders: [], sessions: [] },
  };
  fs.writeFileSync(file, JSON.stringify(old));
  store.init(dir);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 6);
  assert.deepEqual(store.listFolders('alice').map(f => f.id), ['a', 'z']);
  assert.equal(store.orderOf('alice', 'gpubox1', 'main'), 0);
  store.moveFolder('alice', 'z', null, 0);
  store.assignSession('alice', 'workbox', 'main', 'z', 0);
  store.renameSession('workbox', 'main', 'renamed');
  assert.equal(store.orderOf('alice', 'workbox', 'renamed'), 0);
  store.init(dir);
  assert.deepEqual(store.listFolders('alice').map(f => f.id), ['z', 'a']);
  assert.equal(store.orderOf('alice', 'workbox', 'renamed'), 0);
  breakDataFile(dir);
  assert.throws(() => store.moveFolder('alice', 'z', null, 1));
  assert.throws(() => store.assignSession('alice', 'workbox', 'renamed', 'z', 1));
  assert.deepEqual(store.listFolders('alice').map(f => f.id), ['z', 'a']);
  assert.equal(store.orderOf('alice', 'workbox', 'renamed'), 0);
});

test('v2 rejects missing, invalid and duplicate ordering before loading any state', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'bad-order-'));
  store.init(dir);
  const first = createFolder('alice', 'A'); createFolder('alice', 'B');
  store.assignSession('alice', 'workbox', 'main', first.id);
  store.assignSession('alice', 'gpubox1', 'main', first.id);
  const file = path.join(dir, store.FILE_NAME);
  const original = fs.readFileSync(file, 'utf8');
  for (const [kind, value] of [['folders', -1], ['assignments', '1'], ['folders', null], ['assignments', 0]] as const) {
    const bad = JSON.parse(original);
    bad[kind][1].order = value;
    const raw = JSON.stringify(bad);
    fs.writeFileSync(file, raw);
    assert.throws(() => store.init(dir), /order/);
    assert.deepEqual(store.listFolders('alice'), []);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
});

test('confirmed migration preserves each user’s folder and order across machine identity changes', () => {
  const a = createFolder('alice', 'A'), b = createFolder('bob', 'B');
  store.assignSession('alice', 'workbox', 'main', a.id);
  store.assignSession('alice', 'laptop-a', 'main', a.id);
  store.assignSession('bob', 'workbox', 'main', b.id);
  const from = { machineId: 'workbox', sessionId: 'main' }, to = { machineId: 'gpubox1', sessionId: 'main' };
  assert.deepEqual(store.transferSession(from, to, 'mg-abc1234567'), ['alice', 'bob']);
  assert.equal(store.folderOf('alice', 'workbox', 'main'), null);
  assert.equal(store.folderOf('alice', 'gpubox1', 'main'), a.id);
  assert.equal(store.folderOf('bob', 'gpubox1', 'main'), b.id);
  assert.equal(store.folderOf('alice', 'laptop-a', 'main'), a.id);
  assert.equal(store.orderOf('alice', 'gpubox1', 'main'), 0);
});


test('migration replaces stale target assignments for source-only, target-only and shared users on disk', () => {
  const dir = fs.mkdtempSync(path.join(tempDir, 'transfer-replace-'));
  store.init(dir);
  const a = createFolder('alice', 'Old project'), b = createFolder('bob', 'Current project');
  const k = createFolder('kai', 'Current project'), old = createFolder('kai', 'Old project');
  store.assignSession('alice', 'gpubox1', 'main', a.id);
  store.assignSession('bob', 'workbox', 'main', b.id);
  store.assignSession('kai', 'workbox', 'main', k.id);
  store.assignSession('kai', 'laptop-a', 'main', k.id);
  store.assignSession('kai', 'gpubox1', 'main', old.id);
  const source = { machineId: 'workbox', sessionId: 'main' }, target = { machineId: 'gpubox1', sessionId: 'main' };
  assert.deepEqual(store.transferSession(source, target, 'mg-abc1234567'), ['alice', 'bob', 'kai']);
  store.init(dir);
  assert.equal(store.folderOf('alice', 'gpubox1', 'main'), null);
  assert.equal(store.folderOf('bob', 'gpubox1', 'main'), b.id);
  assert.equal(store.folderOf('kai', 'gpubox1', 'main'), k.id);
  assert.equal(store.orderOf('kai', 'gpubox1', 'main'), 0);
  assert.equal(store.orderOf('kai', 'laptop-a', 'main'), 1);
  for (const owner of ['alice', 'bob', 'kai']) {
    assert.equal(store.folderOf(owner, 'workbox', 'main'), null);
  }
  const saved = JSON.parse(fs.readFileSync(path.join(dir, store.FILE_NAME), 'utf8'));
  for (const owner of ['alice', 'bob', 'kai']) for (const ref of [source, target]) {
    assert.ok(saved.organized.some((row: { owner: string; machineId: string; sessionId: string }) => row.owner === owner && row.machineId === ref.machineId && row.sessionId === ref.sessionId));
  }
});
