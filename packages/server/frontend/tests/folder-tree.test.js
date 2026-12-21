import { test } from 'vitest';
import assert from 'node:assert/strict';
import { buildSessionTree, flattenFolderPaths, isDescendant, needsYouSessions } from '../src/folder-tree.js';

test('空 folders：会话全进 rootSessions', () => {
  const { rootFolders, rootSessions } = buildSessionTree([], [{ sessionId: 's1', folderId: null }]);
  assert.equal(rootFolders.length, 0);
  assert.equal(rootSessions.length, 1);
});

test('单层：会话按 folderId 分配到对应文件夹', () => {
  const folders = [{ id: 'f1', name: 'A', parentId: null }];
  const sessions = [{ sessionId: 's1', folderId: 'f1' }, { sessionId: 's2', folderId: null }];
  const { rootFolders, rootSessions } = buildSessionTree(folders, sessions);
  assert.equal(rootFolders.length, 1);
  assert.equal(rootFolders[0].sessions.length, 1);
  assert.equal(rootFolders[0].sessions[0].sessionId, 's1');
  assert.equal(rootSessions.length, 1);
  assert.equal(rootSessions[0].sessionId, 's2');
});

test('3 层嵌套结构正确', () => {
  const folders = [
    { id: 'a', name: 'a', parentId: null },
    { id: 'b', name: 'b', parentId: 'a' },
    { id: 'c', name: 'c', parentId: 'b' },
  ];
  const { rootFolders } = buildSessionTree(folders, []);
  assert.equal(rootFolders.length, 1);
  assert.equal(rootFolders[0].id, 'a');
  assert.equal(rootFolders[0].children[0].id, 'b');
  assert.equal(rootFolders[0].children[0].children[0].id, 'c');
});

test('folderId 指向已删文件夹 → 降级到根（不丢失会话）', () => {
  const { rootSessions } = buildSessionTree([], [{ sessionId: 's1', folderId: 'ghost' }]);
  assert.equal(rootSessions.length, 1);
  assert.equal(rootSessions[0].sessionId, 's1');
});

test('parentId 指向不存在的父 → 当根级', () => {
  const folders = [{ id: 'x', name: 'x', parentId: 'ghost' }];
  const { rootFolders } = buildSessionTree(folders, []);
  assert.equal(rootFolders.length, 1);
  assert.equal(rootFolders[0].id, 'x');
});

test('防环：a.parent=b 且 b.parent=a 不爆栈', () => {
  const folders = [
    { id: 'a', name: 'a', parentId: 'b' },
    { id: 'b', name: 'b', parentId: 'a' },
  ];
  const { rootFolders } = buildSessionTree(folders, []);
  // 不抛错；环被打断，两者都降级为根级
  assert.equal(rootFolders.length, 2);
});

test('flattenFolderPaths 生成带层级路径的 label', () => {
  const folders = [
    { id: 'a', name: 'a', parentId: null },
    { id: 'b', name: 'b', parentId: 'a' },
    { id: 'c', name: 'c', parentId: 'b' },
  ];
  const flat = flattenFolderPaths(folders);
  assert.equal(flat.find(f => f.id === 'a').label, 'a');
  assert.equal(flat.find(f => f.id === 'b').label, 'a / b');
  assert.equal(flat.find(f => f.id === 'c').label, 'a / b / c');
});

test('isDescendant 判定后代关系', () => {
  const folders = [
    { id: 'a', name: 'a', parentId: null },
    { id: 'b', name: 'b', parentId: 'a' },
    { id: 'c', name: 'c', parentId: 'b' },
  ];
  assert.equal(isDescendant(folders, 'c', 'a'), true);
  assert.equal(isDescendant(folders, 'b', 'a'), true);
  assert.equal(isDescendant(folders, 'a', 'c'), false);
  assert.equal(isDescendant(folders, 'a', 'a'), false);
});

// ── 按归属人分组 ──────────────────────────────────────────────
import { partitionByOwner, sortOwnerKeys, shouldGroupByOwner, groupRunningByOwner, UNOWNED_OWNER_KEY } from '../src/folder-tree.js';

test('partitionByOwner：会话按归属人切开，无主的单独一组，组内保持原顺序', () => {
  const sessions = [
    { sessionId: 'a1', owner: 'admin' },
    { sessionId: 'l1', owner: 'carol' },
    { sessionId: 'u1', owner: null },
    { sessionId: 'l2', owner: 'carol' },
  ];
  const parts = partitionByOwner(sessions);
  assert.deepEqual([...parts.keys()], ['admin', 'carol', UNOWNED_OWNER_KEY]);
  assert.deepEqual(parts.get('carol').map(s => s.sessionId), ['l1', 'l2']);
  assert.deepEqual(parts.get(UNOWNED_OWNER_KEY).map(s => s.sessionId), ['u1']);
});

test('sortOwnerKeys：自己在前，其他人按名字，无主垫底', () => {
  assert.deepEqual(
    sortOwnerKeys([UNOWNED_OWNER_KEY, 'zed', 'admin', 'bob'], 'admin'),
    ['admin', 'bob', 'zed', UNOWNED_OWNER_KEY],
  );
});

test('shouldGroupByOwner：没有归属字段或只有自己时不分组', () => {
  assert.equal(shouldGroupByOwner(['admin'], [{ sessionId: 's' }], 'admin'), false);
  assert.equal(shouldGroupByOwner(['admin'], [{ sessionId: 's', owner: 'admin' }], 'admin'), false);
  assert.equal(shouldGroupByOwner(['admin', 'carol'], [{ sessionId: 's', owner: 'carol' }], 'admin'), true);
  assert.equal(shouldGroupByOwner([UNOWNED_OWNER_KEY], [{ sessionId: 's', owner: null }], 'admin'), true);
});

test('groupRunningByOwner：按人平铺，同一个人跨机器聚在一组', () => {
  const sessions = [
    { machineId: 'm1', sessionId: 'a', owner: 'admin' },
    { machineId: 'm1', sessionId: 'b', owner: 'carol' },
    { machineId: 'm2', sessionId: 'c', owner: 'carol' },
  ];
  const groups = groupRunningByOwner(sessions, 'admin');
  assert.deepEqual(groups.map(g => g.owner), ['admin', 'carol']);
  assert.deepEqual(groups[1].sessions.map(s => [s.machineId, s.sessionId]), [['m1', 'b'], ['m2', 'c']]);
  assert.equal(groupRunningByOwner(sessions.map(({ owner, ...s }) => s), 'admin'), null);
});

// ── 跨开发机的项目文件夹 ──────────────────────────────────────
import { buildProjectTree, resolveDrop, foldersByMachine, placementAt, dropHint } from '../src/folder-tree.js';

const PROJECT_FOLDERS = [
  { id: 'arm', name: '机械臂', parentId: null },
  { id: 'train', name: '训练', parentId: 'arm' },
  { id: 'site', name: '官网', parentId: null },
  { id: 'empty', name: '空着的', parentId: null },
];
const PROJECT_SESSIONS = [
  { machineId: 'gpubox1', sessionId: 'sweep', folderId: 'train' },
  { machineId: 'gpubox1', sessionId: 'main', folderId: null },
  { machineId: 'laptop-a', sessionId: 'main', folderId: 'arm' },
  { machineId: 'laptop-a', sessionId: 'web', folderId: 'site' },
  { machineId: 'workbox', sessionId: 'eval', folderId: 'train' },
  { machineId: 'workbox', sessionId: 'stale', folderId: 'deleted-folder' },
];
const ids = (list) => list.map(s => `${s.machineId}/${s.sessionId}`);
const nodeOf = (tree, id) => {
  const walk = (nodes) => nodes.flatMap(n => [n, ...walk(n.children)]);
  return walk(tree.rootFolders).find(n => n.id === id);
};

test('buildProjectTree：一个文件夹里放着几台开发机的会话；没归类的（含指向已删文件夹的）在未归类列表平铺', () => {
  const tree = buildProjectTree(PROJECT_FOLDERS, PROJECT_SESSIONS);
  assert.deepEqual(tree.rootFolders.map(n => n.name), ['机械臂', '官网', '空着的']);
  assert.deepEqual(ids(nodeOf(tree, 'train').sessions), ['gpubox1/sweep', 'workbox/eval']);
  assert.deepEqual(ids(nodeOf(tree, 'arm').sessions), ['laptop-a/main']);
  assert.deepEqual(ids(tree.unfiled), ['gpubox1/main', 'workbox/stale']);
  assert.equal(tree.shown.length, 4);
});

test('resolveDrop：任何开发机上的会话都能拖进任何文件夹；已经在那个文件夹里就不动', () => {
  const fromGpu = { kind: 'session', machineId: 'gpubox1', id: 'main', folderId: null };
  const fromLaptop = { kind: 'session', machineId: 'laptop-a', id: 'main', folderId: 'arm' };
  assert.deepEqual(resolveDrop(fromGpu, { kind: 'folder', folderId: 'arm' }, PROJECT_FOLDERS),
    { type: 'move_session', machineId: 'gpubox1', sessionId: 'main', folderId: 'arm' });
  assert.deepEqual(resolveDrop(fromLaptop, { kind: 'folder', folderId: 'train' }, PROJECT_FOLDERS),
    { type: 'move_session', machineId: 'laptop-a', sessionId: 'main', folderId: 'train' });
  assert.equal(resolveDrop(fromLaptop, { kind: 'folder', folderId: 'arm' }, PROJECT_FOLDERS), null);
});

test('resolveDrop：把文件夹里的会话拖到未归类列表 / 「移出文件夹」条上 = 拿出来；本来就没归类的不动', () => {
  const filed = { kind: 'session', machineId: 'laptop-a', id: 'main', folderId: 'arm' };
  const loose = { kind: 'session', machineId: 'gpubox1', id: 'main', folderId: null };
  assert.deepEqual(resolveDrop(filed, { kind: 'unfile' }, PROJECT_FOLDERS),
    { type: 'move_session', machineId: 'laptop-a', sessionId: 'main', folderId: null });
  assert.equal(resolveDrop(loose, { kind: 'unfile' }, PROJECT_FOLDERS), null);
  assert.deepEqual(resolveDrop({ ...loose, pinned: true }, { kind: 'unfile' }, PROJECT_FOLDERS),
    { type: 'move_session', machineId: 'gpubox1', sessionId: 'main', folderId: null });
  // 会话放不到项目文件夹的根上：移出会话使用未归类列表
  assert.equal(resolveDrop(filed, { kind: 'root' }, PROJECT_FOLDERS), null);
  assert.equal(resolveDrop(loose, { kind: 'root' }, PROJECT_FOLDERS), null);
});

test('resolveDrop：文件夹可以嵌进别的文件夹、挪回根级；不能进自己或自己的子树，原地放下不发请求', () => {
  const drag = (id) => ({ kind: 'folder', id });
  assert.deepEqual(resolveDrop(drag('site'), { kind: 'folder', folderId: 'train' }, PROJECT_FOLDERS),
    { type: 'move_folder', folderId: 'site', parentId: 'train' });
  assert.deepEqual(resolveDrop(drag('train'), { kind: 'root' }, PROJECT_FOLDERS),
    { type: 'move_folder', folderId: 'train', parentId: null });
  assert.equal(resolveDrop(drag('arm'), { kind: 'folder', folderId: 'arm' }, PROJECT_FOLDERS), null);
  assert.equal(resolveDrop(drag('arm'), { kind: 'folder', folderId: 'train' }, PROJECT_FOLDERS), null, '拖进自己的子树会成环');
  assert.equal(resolveDrop(drag('train'), { kind: 'folder', folderId: 'arm' }, PROJECT_FOLDERS), null, '本来就在它下面');
  assert.equal(resolveDrop(drag('arm'), { kind: 'root' }, PROJECT_FOLDERS), null, '本来就在根级');
  assert.equal(resolveDrop(drag('arm'), { kind: 'unfile' }, PROJECT_FOLDERS), null);
});

test('resolveDrop：没放到任何目标上什么都不做', () => {
  assert.equal(resolveDrop({ kind: 'session', machineId: 'm', id: 's', folderId: 'arm' }, undefined, PROJECT_FOLDERS), null);
  assert.equal(resolveDrop(undefined, { kind: 'root' }, PROJECT_FOLDERS), null);
});

test('foldersByMachine：每台机器只取装着它的会话的文件夹，连同祖先链（像素小镇按机器画房间）', () => {
  const map = foldersByMachine(PROJECT_FOLDERS, PROJECT_SESSIONS);
  assert.deepEqual(map.gpubox1.map(f => f.id), ['arm', 'train']);
  assert.deepEqual(map['laptop-a'].map(f => f.id), ['arm', 'site']);
  assert.deepEqual(map.workbox.map(f => f.id), ['arm', 'train'], '指向已删文件夹的会话不带出任何文件夹');
  assert.deepEqual(foldersByMachine(null, PROJECT_SESSIONS), {});
});

test('保存的顺序优先于名字、机器和传入会话的次序', () => {
  const folders = [{ id: 'z', name: 'Z', parentId: null }, { id: 'a', name: 'A', parentId: null }];
  const sessions = [
    { machineId: 'gpubox1', sessionId: 'main', folderId: 'z', folderOrder: 9 },
    { machineId: 'workbox', sessionId: 'main', folderId: 'z', folderOrder: 2 },
  ];
  const tree = buildProjectTree(folders, sessions);
  assert.deepEqual(tree.rootFolders.map(f => f.id), ['z', 'a']);
  assert.deepEqual(tree.shown.map(s => s.machineId), ['workbox', 'gpubox1']);
});

test('跨机同名会话排序用完整身份与全局位置，跳过隐藏记录仍落在目标前后', () => {
  const drag = { kind: 'session', machineId: 'workbox', id: 'main', folderId: 'arm', index: 2 };
  const drop = { kind: 'session', machineId: 'gpubox1', id: 'main', folderId: 'train', index: 8 };
  assert.deepEqual(resolveDrop(drag, drop, PROJECT_FOLDERS, 'before'), {
    type: 'move_session', machineId: 'workbox', sessionId: 'main', folderId: 'train', position: 7,
  });
  assert.equal(resolveDrop(drag, drop, PROJECT_FOLDERS, 'after').position, 8);
  assert.equal(resolveDrop({ ...drag, index: 10 }, drop, PROJECT_FOLDERS, 'before').position, 8);
});

test('placementAt：文件夹上下各 25% 是排到前 / 后、中间是放进去；会话行上下各半', () => {
  const rect = { top: 100, height: 40 };
  assert.deepEqual([101, 109, 111, 129, 131, 139].map(y => placementAt('folder', y, rect)),
    ['before', 'before', 'inside', 'inside', 'after', 'after']);
  assert.deepEqual([101, 119, 121, 139].map(y => placementAt('session', y, rect)), ['before', 'before', 'after', 'after']);
});

test('dropHint：画出来的就是松手会做的 —— 会话行画插入线；会话拖到文件夹上不论哪一段都是放进去；拖到自己身上、拖进自己子树什么都不画', () => {
  const session = { kind: 'session', machineId: 'workbox', id: 'eval', folderId: 'train', index: 1 };
  const row = { kind: 'session', machineId: 'gpubox1', id: 'sweep', folderId: 'train', index: 0 };
  assert.equal(dropHint(session, row, PROJECT_FOLDERS, 'before'), 'before');
  assert.equal(dropHint(session, row, PROJECT_FOLDERS, 'after'), 'after');
  assert.equal(dropHint(session, { ...row, machineId: 'workbox', id: 'eval' }, PROJECT_FOLDERS, 'after'), null);
  for (const placement of ['before', 'inside', 'after']) {
    assert.equal(dropHint(session, { kind: 'folder', folderId: 'site' }, PROJECT_FOLDERS, placement), 'inside');
  }
  assert.equal(dropHint(session, { kind: 'folder', folderId: 'train' }, PROJECT_FOLDERS, 'inside'), null, '已经在这个文件夹里');
  const folder = { kind: 'folder', id: 'site' };
  assert.equal(dropHint(folder, { kind: 'folder', folderId: 'arm' }, PROJECT_FOLDERS, 'before'), 'before');
  assert.equal(dropHint(folder, { kind: 'folder', folderId: 'arm' }, PROJECT_FOLDERS, 'inside'), 'inside');
  assert.equal(dropHint({ kind: 'folder', id: 'arm' }, { kind: 'folder', folderId: 'train' }, PROJECT_FOLDERS, 'inside'), null, '不能进自己的子树');
  assert.equal(dropHint(session, null, PROJECT_FOLDERS, 'inside'), null);
});

test('launchDefaultFolder：选中会话所在的文件夹（带完整路径）；没选中、没归类、文件夹已删、relay 不支持文件夹时为 null', async () => {
  const { launchDefaultFolder } = await import('../src/folder-tree.js');
  assert.deepEqual(launchDefaultFolder(PROJECT_FOLDERS, { machineId: 'workbox', sessionId: 'eval', folderId: 'train' }), { id: 'train', label: '机械臂 / 训练' });
  assert.equal(launchDefaultFolder(PROJECT_FOLDERS, undefined), null);
  assert.equal(launchDefaultFolder(PROJECT_FOLDERS, { machineId: 'gpubox1', sessionId: 'main', folderId: null }), null);
  assert.equal(launchDefaultFolder(PROJECT_FOLDERS, { machineId: 'workbox', sessionId: 'stale', folderId: 'deleted-folder' }), null);
  assert.equal(launchDefaultFolder(null, { machineId: 'workbox', sessionId: 'eval', folderId: 'train' }), null);
});

test('searchFolders：按名字命中、按树的顺序，count 是整棵子树的会话数；关键词带「/」按完整路径匹配（「/」两边空格可有可无）', async () => {
  const { searchFolders } = await import('../src/folder-tree.js');
  // 「机械臂」只命中它自己，不连带名字里没有「机械臂」的子文件夹；子树里 sweep、eval（训练）+ laptop-a/main = 3
  assert.deepEqual(searchFolders(PROJECT_FOLDERS, PROJECT_SESSIONS, ' 机械臂 '), [{ id: 'arm', label: '机械臂', count: 3 }]);
  assert.deepEqual(searchFolders(PROJECT_FOLDERS, PROJECT_SESSIONS, '机械臂 / 训'), [{ id: 'train', label: '机械臂 / 训练', count: 2 }]);
  assert.deepEqual(searchFolders(PROJECT_FOLDERS, PROJECT_SESSIONS, '机械臂/训练'), [{ id: 'train', label: '机械臂 / 训练', count: 2 }]);
  assert.deepEqual(searchFolders(PROJECT_FOLDERS, PROJECT_SESSIONS, '机械臂/ 训'), [{ id: 'train', label: '机械臂 / 训练', count: 2 }]);
  assert.deepEqual(searchFolders(PROJECT_FOLDERS, PROJECT_SESSIONS, '空着'), [{ id: 'empty', label: '空着的', count: 0 }]);
  assert.deepEqual(searchFolders(PROJECT_FOLDERS, PROJECT_SESSIONS, 'sweep'), []);
  assert.deepEqual(searchFolders(null, PROJECT_SESSIONS, '机械臂'), []);
});

test('folderAncestry 给从根到自己的 id 链；folderPathMap 给每个文件夹的完整路径', async () => {
  const { folderAncestry, folderPathMap } = await import('../src/folder-tree.js');
  assert.deepEqual(folderAncestry(PROJECT_FOLDERS, 'train'), ['arm', 'train']);
  assert.deepEqual(folderAncestry(PROJECT_FOLDERS, 'site'), ['site']);
  assert.deepEqual(folderAncestry(PROJECT_FOLDERS, 'deleted-folder'), []);
  assert.equal(folderPathMap(PROJECT_FOLDERS).get('train'), '机械臂 / 训练');
  assert.equal(folderPathMap(null).size, 0);
});

test('需要你处理：管理员视图只放自己名下、共享给自己和无主的会话', () => {
  const row = (sessionId, extra) => ({ machineId: 'workbox', sessionId, statusPhase: 'done', completionUnread: true, statusAt: 1, ...extra });
  const sessions = [
    row('mine', { owner: 'alice' }),
    row('bobs', { owner: 'bob' }),
    row('shared-to-me', { owner: 'bob', sharedBy: 'bob' }),
    row('unowned', {}),
    row('bob-waiting', { owner: 'bob', statusPhase: 'permission', completionUnread: false }),
    row('mine-hidden', { owner: 'alice', hideFromNeedsYou: true }),
    row('mine-read', { owner: 'alice', completionUnread: false }),
  ];
  assert.deepEqual(needsYouSessions(sessions, 'alice').map(s => s.sessionId).sort(), ['mine', 'shared-to-me', 'unowned']);
});

test('需要你处理：普通用户的会话行没有 owner 字段，全部照常判断', () => {
  const sessions = [
    { machineId: 'workbox', sessionId: 'a', statusPhase: 'question', statusAt: 2 },
    { machineId: 'workbox', sessionId: 'b', statusPhase: 'done', completionUnread: true, statusAt: 1 },
    { machineId: 'workbox', sessionId: 'c', statusPhase: 'working', statusAt: 3 },
  ];
  assert.deepEqual(needsYouSessions(sessions, 'kai').map(s => s.sessionId), ['a', 'b']);
});
