import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as folders from '../session-folders.mts';
import { emptyPanel } from '../folder-panel.mts';
import helper from './helpers/task-relay.js';
let h: Awaited<ReturnType<typeof helper.startTaskRelay>>;
before(async () => { h = await helper.startTaskRelay({ users: [['alice', 'password'], ['bob', 'password'], ['kai', 'password', 'admin']], machines: [] }); folders.init(h.dataDir); });
after(async () => { await h.stop(); folders._resetForTest(); });
const edit = (folderId: string, body: object, owner = 'alice') => h.request('POST', `/api/project-folders/${folderId}/items`, { token: h.jwts[owner], body });
test('real relay: concurrent browser edits sync privately, timestamps, ordering, links and deletion persist', async () => {
  const project = folders.createFolder('alice', 'Project')!;
  const child = folders.createFolder('alice', 'Child', project.id)!;
  const a = await h.browser('alice'), b = await h.browser('alice'), other = await h.browser('bob'), admin = await h.browser('kai');
  const latest = (ws: typeof a) => ws.msgs.filter(m => m.type === 'project_folders').at(-1).folders;
  const changes = await Promise.all([edit(project.id, { collection: 'todos', action: 'add', text: 'First' }), edit(project.id, { collection: 'todos', action: 'add', text: 'Second' })]);
  assert.ok(changes.every(r => r.status === 200));
  await helper.waitFor(() => latest(a)[0].panel.todos.length === 2 && latest(b)[0].panel.todos.length === 2, 'both browsers updated');
  assert.deepEqual(latest(a), latest(b));
  assert.deepEqual(latest(other), []); assert.deepEqual(latest(admin), []);
  for (const owner of ['bob', 'kai']) {
    assert.equal((await edit(project.id, { collection: 'todos', action: 'add', text: 'Unauthorized' }, owner)).body.code, 'folder_not_found');
    assert.equal((await h.request('POST', `/api/project-folders/${project.id}/documents`, { token: h.jwts[owner], body: {} })).body.code, 'folder_not_found');
  }
  const [first, second] = folders.listFolders('alice')[0].panel.todos;
  assert.equal(first.completedAt, null);
  await edit(project.id, { collection: 'todos', action: 'edit', id: first.id, completed: true });
  assert.ok(folders.listFolders('alice')[0].panel.todos[0].completedAt! >= first.createdAt);
  await edit(project.id, { collection: 'todos', action: 'edit', id: first.id, text: 'Renamed', completed: false });
  await edit(project.id, { collection: 'todos', action: 'move', id: second.id, position: 0 });
  const todos = folders.listFolders('alice')[0].panel.todos;
  assert.deepEqual(todos.map(t => t.text), ['Second', 'Renamed']);
  assert.equal(todos[1].createdAt, first.createdAt); assert.equal(todos[1].completedAt, null);
  for (const url of ['https://workbox.feishu.cn/docx/ABC', 'https://workbox.feishu.cn/wiki/XYZ', 'https://workbox.larksuite.com/docx/DEF']) assert.equal((await edit(project.id, { collection: 'documents', action: 'add', url, name: '' })).status, 200);
  const docs = folders.listFolders('alice')[0].panel.documents;
  await edit(project.id, { collection: 'documents', action: 'edit', id: docs[0].id, name: 'Notes' });
  await edit(project.id, { collection: 'documents', action: 'move', id: docs[2].id, position: 0 });
  await edit(project.id, { collection: 'documents', action: 'delete', id: docs[1].id });
  const saved = folders.listFolders('alice');
  await h.restart(); folders.init(h.dataDir); assert.deepEqual(folders.listFolders('alice'), saved);
  await edit(child.id, { collection: 'todos', action: 'add', text: 'Keep child list' });
  const again = await h.browser('alice'); again.send(JSON.stringify({ type: 'delete_folder', folderId: project.id }));
  await helper.waitFor(() => folders.listFolders('alice').length === 1, 'folder deleted');
  assert.equal(folders.listFolders('alice')[0].parentId, null);
  assert.deepEqual(folders.listFolders('alice')[0].panel.todos.map(t => t.text), ['Keep child list']);
  folders.init(h.dataDir); assert.equal(folders.listFolders('alice').length, 1);
});
test('real HTTP: boundary rejects malformed items; no text or list truncation; failed writes leave authoritative state', async () => {
  const project = folders.createFolder('alice', 'Validation')!;
  for (const body of [null, {}, { collection: 'todos', action: 'add', text: 1 }, { collection: 'todos', action: 'add', text: 'two\nlines' }, { collection: 'todos', action: 'add', text: '' }, { collection: 'documents', action: 'add', kind: 'feishu', url: 'https://relay.example.com/docx/ABC', name: '' }, { collection: 'documents', action: 'add', url: 'relay.example.com', name: '' }, { collection: 'todos', action: 'move', id: 'missing', position: -1 }]) {
    assert.equal((await h.request('POST', `/api/project-folders/${project.id}/items`, { token: h.jwts.alice, body })).status, 400);
  }
  const long = 'a'.repeat(100000);
  assert.equal((await edit(project.id, { collection: 'todos', action: 'add', text: long })).status, 200);
  assert.equal(folders.listFolders('alice').find(f => f.id === project.id)!.panel.todos[0].text, long);
  const file = path.join(h.dataDir, folders.FILE_NAME), backup = file + '.saved';
  fs.renameSync(file, backup); fs.mkdirSync(file);
  try {
    const response = await edit(project.id, { collection: 'todos', action: 'add', text: 'Failed' });
    assert.equal(response.body.code, 'folder_save_failed');
    assert.equal(folders.listFolders('alice').find(f => f.id === project.id)!.panel.todos.length, 1);
  } finally { fs.rmdirSync(file); fs.renameSync(backup, file); }
  assert.equal((await edit(project.id, { collection: 'todos', action: 'add', text: 'Retry' })).status, 200);
});
test('a shared web presentation can be filed and survives a folder reload', async () => {
  const folder = folders.createFolder('alice', 'Links')!;
  const doc = { collection: 'documents', action: 'add', kind: 'web', url: 'https://relay.example.com/report', name: 'Report' };
  assert.equal((await edit(folder.id, doc)).status, 200);
  assert.equal((await edit(folder.id, { ...doc, url: 'data:text/html,hello' })).status, 400);
  folders.init(h.dataDir);
  const saved = folders.listFolders('alice').find(f => f.id === folder.id)!.panel.documents[0];
  assert.deepEqual(saved, { id: saved.id, kind: 'web', url: doc.url, name: doc.name });
});
test('a pasted link without a kind is filed as a Feishu document or a web page', async () => {
  const folder = folders.createFolder('alice', 'Pasted')!;
  const urls = { 'https://workbox.feishu.cn/wiki/ABC': 'feishu', 'https://workbox.feishu.cn/base/ABC': 'web', 'https://relay.example.com/docx/ABC': 'web', 'http://relay.example.com:8080/board?run=1#loss': 'web' };
  for (const url of Object.keys(urls)) assert.equal((await edit(folder.id, { collection: 'documents', action: 'add', url, name: '' })).status, 200);
  folders.init(h.dataDir);
  const saved = folders.listFolders('alice').find(f => f.id === folder.id)!.panel.documents;
  assert.deepEqual(Object.fromEntries(saved.map(d => [d.kind === 'local' ? d.path : d.url, d.kind])), urls);
});
test('v3 migration preserves pins; malformed panels reject complete load and leave the source intact', () => {
  const dir = fs.mkdtempSync(path.join(h.dataDir, 'migration-')), file = path.join(dir, folders.FILE_NAME);
  const old = { version: 3, folders: [{ id: 'project', owner: 'alice', name: 'Project', parentId: null, createdAt: 1, order: 0, pinnedOrder: 0 }], assignments: [], launches: [], organized: [], imported: { folders: [], sessions: [] } };
  fs.writeFileSync(file, JSON.stringify(old)); folders.init(dir);
  const migrated = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(migrated.version, 6); assert.equal(migrated.folders[0].pinnedOrder, 0); assert.deepEqual(migrated.folders[0].panel, emptyPanel());
  for (const panel of [{ todos: [], documents: null }, { todos: [{ id: 'one', text: 'Task', createdAt: 2, completedAt: 1 }], documents: [] }, { todos: [{ id: 'one', text: 'Task', createdAt: 1, completedAt: null }, { id: 'one', text: 'Duplicate', createdAt: 1, completedAt: null }], documents: [] }, { todos: [], documents: [{ id: 'doc', url: 'javascript:alert(1)', name: '', documentId: null }] }]) {
    const raw = JSON.stringify({ ...migrated, folders: [{ ...migrated.folders[0], panel }] });
    fs.writeFileSync(file, raw); assert.throws(() => folders.init(dir), /损坏/); assert.deepEqual(folders.listFolders('alice'), []); assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
  folders.init(h.dataDir);
});

test('checking a todo after a clock rollback persists a reloadable completion', async () => {
  const project = folders.createFolder('alice', 'Clock')!;
  await edit(project.id, { collection: 'todos', action: 'add', text: 'Review' });
  const file = path.join(h.dataDir, folders.FILE_NAME);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const todo = data.folders.find((f: { id: string }) => f.id === project.id).panel.todos[0];
  todo.createdAt = Date.now() + 60_000;
  fs.writeFileSync(file, JSON.stringify(data));
  folders.init(h.dataDir);
  assert.equal((await edit(project.id, { collection: 'todos', action: 'edit', id: todo.id, completed: true })).status, 200);
  folders.init(h.dataDir);
  assert.equal(folders.listFolders('alice').find(f => f.id === project.id)!.panel.todos[0].completedAt, todo.createdAt);
});

test('v4 and v5 folder files retain completed todos when the clock ran backwards', () => {
  for (const version of [4, 5]) {
    const dir = fs.mkdtempSync(path.join(h.dataDir, 'clock-'));
    const file = path.join(dir, folders.FILE_NAME);
    const todo = { id: 'task', text: 'Review', createdAt: 20, completedAt: 10 };
    const folder = { id: 'project', owner: 'alice', name: 'Project', parentId: null, order: 0, createdAt: 1, panel: { todos: [todo], documents: [] } };
    fs.writeFileSync(file, JSON.stringify({ version, folders: [folder], assignments: [], launches: [], organized: [], imported: { folders: [], sessions: [] } }));
    folders.init(dir);
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).folders[0].panel.todos, [{ ...todo, completedAt: 20 }]);
    folders.init(dir);
    assert.deepEqual(folders.listFolders('alice')[0].panel.todos, [{ ...todo, completedAt: 20 }]);
  }
  folders.init(h.dataDir);
});
