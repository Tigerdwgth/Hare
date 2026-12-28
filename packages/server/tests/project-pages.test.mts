// What a project page keeps on the relay (docs/project-page.md): directories, and the documents of sessions that have ended.
// Real relay, real HTTP, a real database; the machine's end of its connection is played by the test.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import helper from './helpers/task-relay.js';
import * as folders from '../session-folders.mts';
import * as pages from '../project-pages.mts';

let h: Awaited<ReturnType<typeof helper.startTaskRelay>>;
before(async () => {
  h = await helper.startTaskRelay({ users: [['root', 'password', 'admin'], ['alice', 'password'], ['bob', 'password']], machines: ['workbox', 'laptop-a'] });
  folders.init(h.dataDir);
});
after(async () => { await h.stop(); folders._resetForTest(); pages._resetForTest(); });

const url = (id: string) => `/api/project-folders/${id}/page`;
const read = (user: string, id: string) => h.request('GET', url(id), { token: h.jwts[user] });
const edit = (user: string, id: string, body: object) => h.request('POST', url(id), { token: h.jwts[user], body });
const doc = (name: string) => ({ kind: 'md', target: `/work/${name}.md`, title: name });
const titles = (body: { docs: { title: string }[] }) => body.docs.map(d => d.title);

test('directories: one row per machine and path, ten at most, every page of the owner is told', async () => {
  const folder = folders.createFolder('alice', '官网')!, browser = await h.browser('alice'), other = await h.browser('bob');
  assert.ok(browser.msgs.find(m => m.type === 'whoami').features.includes('project-docs/1'));
  assert.deepEqual((await read('alice', folder.id)).body, { roots: [], docs: [], hidden: [], main: null, suggested: [] });
  const added = await edit('alice', folder.id, { action: 'mount', machineId: 'workbox', path: '/home/alice/site/' });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.deepEqual(added.body.roots.map((r: pages.Root) => [r.machineId, r.path]), [['workbox', '/home/alice/site']]);
  await helper.waitFor(() => browser.msgs.find(m => m.type === 'project_page_changed' && m.folderId === folder.id), 'the change');
  assert.equal(other.msgs.find(m => m.type === 'project_page_changed'), undefined);
  assert.equal((await edit('alice', folder.id, { action: 'mount', machineId: 'workbox', path: '/home/alice/x/../site' })).body.roots.length, 1);
  for (let i = 1; i < pages.MAX_ROOTS; i++) await edit('alice', folder.id, { action: 'mount', machineId: 'laptop-a', path: `/w/${i}` });
  const full = await edit('alice', folder.id, { action: 'mount', machineId: 'laptop-a', path: '/one/too/many' });
  assert.deepEqual([full.status, full.body.code, full.body.params], [400, 'too_many_roots', { max: 10 }]);
  const rest = await edit('alice', folder.id, { action: 'unmount', id: added.body.roots[0].id });
  assert.equal(rest.body.roots.length, 9);
  assert.equal((await edit('alice', folder.id, { action: 'unmount', id: added.body.roots[0].id })).body.code, 'folder_item_not_found');
});

test('a page belongs to the owner of its folder, an administrator cannot read it either', async () => {
  const folder = folders.createFolder('alice', '私事')!;
  for (const user of ['bob', 'root']) {
    assert.deepEqual([(await read(user, folder.id)).body.code, (await edit(user, folder.id, { action: 'mount', machineId: 'workbox', path: '/w' })).body.code], ['folder_not_found', 'folder_not_found']);
  }
  assert.equal((await h.request('GET', url(folder.id))).status, 401);
  for (const [body, field] of [[{}, 'action'], [{ action: 'mount', machineId: 'workbox', path: 'w' }, 'path'], [{ action: 'mount', path: '/w' }, 'machineId'],
    [{ action: 'mount', machineId: 'workbox', path: '/w\n/x' }, 'path'], [{ action: 'hide', kind: 'pdf', machineId: 'workbox', target: '/a' }, 'kind']] as const) {
    assert.deepEqual((await edit('alice', folder.id, body)).body.params, { field });
  }
});

test('documents of a session stay when it is stopped or gone, until they are taken off', async () => {
  const folder = folders.createFolder('alice', '短片')!;
  for (const id of ['script', 'cut']) h.owners.claimOwner('workbox', id, 'alice');
  const both = [helper.S('script'), helper.S('cut')];
  const machine = await h.machine('workbox', both, { capabilities: ['show/1', 'stop-result/1'] });
  for (const id of ['script', 'cut']) folders.assignSession('alice', 'workbox', id, folder.id);
  await machine.call('script', 'agent_show', { item: doc('大纲') });
  await machine.call('script', 'agent_show', { item: doc('分镜') });
  await machine.call('cut', 'agent_show', { item: doc('剪辑') });
  assert.deepEqual(titles((await read('alice', folder.id)).body), [], 'the browser knows those of live sessions');

  // Ended by itself: its history is still there
  await machine.sessions([helper.S('script')]);
  assert.deepEqual(titles((await read('alice', folder.id)).body), ['剪辑']);

  // Stopped: the history of the name is cleared, the page has a copy
  const browser = await h.browser('alice');
  browser.send(JSON.stringify({ type: 'stop_terminal', machineId: 'workbox', sessionId: 'script' }));
  await helper.waitFor(() => machine.msgs.find(m => m.type === 'pty_kill'), 'stop request');
  const kill = machine.msgs.find(m => m.type === 'pty_kill');
  machine.send(JSON.stringify({ type: 'pty_killed', sessionId: 'script', requestId: kill.requestId }));
  await machine.sessions([]);
  await helper.waitFor(() => browser.msgs.find(m => m.type === 'project_page_changed' && m.folderId === folder.id), 'the page is told');
  assert.deepEqual(titles((await read('alice', folder.id)).body), ['剪辑', '分镜', '大纲']);
  assert.deepEqual(h.relay.shows.shownIn({ machineId: 'workbox', sessionId: 'script' }), []);

  const hidden = await edit('alice', folder.id, { action: 'hide', ...doc('分镜'), machineId: 'workbox' });
  assert.deepEqual([titles(hidden.body), hidden.body.hidden], [['剪辑', '大纲'], ['workbox\n/work/分镜.md']]);
  // The same name again: a new session that shows the hidden document and stops does not bring it back
  pages.keepDocuments([folder.id], { machineId: 'workbox', sessionId: 'again' }, [{ ...doc('分镜'), kind: 'md', at: Date.now() }]);
  assert.deepEqual(titles((await read('alice', folder.id)).body), ['剪辑', '大纲']);

  // From the disk again, as after a restart
  await pages.init();
  assert.deepEqual(titles((await read('alice', folder.id)).body), ['剪辑', '大纲']);
});

test('the project document: chosen, changed, taken back, kept over a restart and beside the rest of the page', async () => {
  const folder = folders.createFolder('alice', '看板')!, browser = await h.browser('alice');
  assert.ok(browser.msgs.find(m => m.type === 'whoami').features.includes('project-main/1'));
  const plan = { machineId: 'workbox', path: '/home/alice/site/PLAN.md', name: 'PLAN.md' };
  assert.deepEqual((await edit('alice', folder.id, { action: 'main', document: { ...plan, path: '/home/alice/x/../site/PLAN.md', extra: 1 } })).body.main, plan);
  await helper.waitFor(() => browser.msgs.find(m => m.type === 'project_page_changed' && m.folderId === folder.id), 'the change');
  await edit('alice', folder.id, { action: 'mount', machineId: 'workbox', path: '/home/alice/site' });
  await pages.init();   // from the disk again, as after a restart
  await edit('alice', folder.id, { action: 'hide', ...doc('分镜'), machineId: 'workbox' });
  await pages.init();
  const { main, roots, hidden } = (await read('alice', folder.id)).body;
  assert.deepEqual([main, roots.length, hidden.length], [plan, 1, 1]);
  const board = { url: 'https://example.com/board', name: '看板' };
  assert.deepEqual((await edit('alice', folder.id, { action: 'main', document: board })).body.main, board);
  for (const document of [undefined, 'PLAN.md', {}, { ...plan, path: 'PLAN.md' }, { ...plan, machineId: '' }, { url: 'file:///etc/hosts', name: 'x' }]) {
    assert.deepEqual((await edit('alice', folder.id, { action: 'main', document })).body.params, { field: 'document' });
  }
  assert.equal((await edit('bob', folder.id, { action: 'main', document: plan })).body.code, 'folder_not_found');
  assert.deepEqual((await read('alice', folder.id)).body.main, board, 'a refused change changes nothing');
  assert.equal((await edit('alice', folder.id, { action: 'main', document: null })).body.main, null);
});

test('who loses the session loses its documents too', async () => {
  const folder = folders.createFolder('bob', '借来的')!;
  h.owners.claimOwner('laptop-a', 'shared', 'alice');
  h.owners.addShare('laptop-a', 'shared', 'bob');
  folders.assignSession('bob', 'laptop-a', 'shared', folder.id);
  const machine = await h.machine('laptop-a', [helper.S('shared')], { capabilities: ['show/1'] });
  await machine.call('shared', 'agent_show', { item: doc('合同') });
  await machine.sessions([]);
  assert.deepEqual(titles((await read('bob', folder.id)).body), ['合同']);
  pages.keepDocuments([folder.id], { machineId: 'laptop-a', sessionId: 'shared' }, h.relay.shows.shownIn({ machineId: 'laptop-a', sessionId: 'shared' }));
  h.owners.removeShare('laptop-a', 'shared', 'bob');
  assert.deepEqual(titles((await read('bob', folder.id)).body), []);
});

test('a directory gives no new right to comment', async () => {
  const folder = folders.createFolder('bob', '目录')!;
  await edit('bob', folder.id, { action: 'mount', machineId: 'workbox', path: '/home/alice/site' });
  const may = (user: string, role: string) => h.relay.localDocs.canAccess({ user: { username: user, role } }, 'workbox', '/home/alice/site/README.md');
  assert.deepEqual([may('bob', 'user'), may('root', 'admin')], [false, true]);
});

test('deleting the folder deletes its page; a full disk changes nothing', async () => {
  const folder = folders.createFolder('alice', '旧项目')!, browser = await h.browser('alice');
  await edit('alice', folder.id, { action: 'mount', machineId: 'workbox', path: '/w' });
  const rows = async () => (await createRequire(import.meta.url)('../auth.js').getDb()).exec('SELECT data FROM project_pages WHERE folder_id = ?', [folder.id])[0]?.values ?? [];
  const stored = await rows();
  assert.equal(stored.length, 1);
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  try {
    const failed = await edit('alice', folder.id, { action: 'mount', machineId: 'workbox', path: '/x' });
    assert.deepEqual([failed.status, failed.body.code], [500, 'folder_save_failed']);
  } finally { fs.renameSync = rename; }
  assert.deepEqual([await rows(), pages.pageOf(folder.id).roots.length], [stored, 1]);
  browser.send(JSON.stringify({ type: 'delete_folder', folderId: folder.id }));
  await helper.waitFor(() => !folders.ownsFolder('alice', folder.id), 'the folder is gone');
  assert.deepEqual([await rows(), pages.pageOf(folder.id).roots], [[], []]);
});

test('where sessions of the project work: certain ones come by themselves, others are offered, what the user decides stays', async () => {
  const folder = folders.createFolder('alice', '网站')!, browser = await h.browser('alice');
  for (const id of ['build', 'write']) h.owners.claimOwner('workbox', id, 'alice');
  h.owners.claimOwner('workbox', 'his', 'bob');
  folders.assignSession('alice', 'workbox', 'build', folder.id);
  folders.assignSession('alice', 'workbox', 'his', folder.id);   // shared with alice, or claimed since: not hers
  const root = (path: string, level = 'mount') => ({ path, git: true, level });
  const rows = (build: object[], write: object[] = []) => [helper.S('build', { roots: build }), helper.S('write', { roots: write }), helper.S('his', { roots: [root('/w/his')] })];
  const machine = await h.machine('workbox', rows([root('/w/site'), root('/w/ideas', 'suggest'), root('/w/all', 'several'), root('w/odd'), root('/w/a/../b')]));
  const view = async () => { const { body } = await read('alice', folder.id); return [body.roots.map((r: pages.Root) => r.path), body.suggested.map((r: { path: string }) => r.path)]; };
  assert.deepEqual(await view(), [['/w/site'], ['/w/ideas']]);
  await helper.waitFor(() => browser.msgs.some(m => m.type === 'project_page_changed' && m.folderId === folder.id), 'the open page is told');

  // The same report again writes nothing
  const kept = pages.pageOf(folder.id);
  await machine.sessions(rows([root('/w/site')]));
  assert.equal(pages.pageOf(folder.id), kept);

  // One more offer changes nothing that is stored, but the open page has to fetch it
  const told = () => browser.msgs.filter(m => m.type === 'project_page_changed' && m.folderId === folder.id).length;
  await helper.waitFor(() => told() === 2, 'the open page is told that the other offer is gone');
  const before = told();
  await machine.sessions(rows([root('/w/site'), root('/w/new', 'suggest')]));
  await helper.waitFor(() => told() === before + 1, 'the open page is told of the offer');
  await machine.sessions(rows([root('/w/site'), root('/w/new', 'suggest')]));
  assert.deepEqual([await view(), told()], [[['/w/site'], ['/w/new']], before + 1]);
  await machine.sessions(rows([root('/w/site')]));

  // Taken off it stays off; asked for it comes back and is then the user's
  const id = kept.roots[0].id;
  await edit('alice', folder.id, { action: 'unmount', id });
  await edit('alice', folder.id, { action: 'refuse', machineId: 'workbox', path: '/w/ideas' });
  await machine.sessions(rows([root('/w/site'), root('/w/ideas')]));
  assert.deepEqual(await view(), [[], []]);
  await edit('alice', folder.id, { action: 'mount', machineId: 'workbox', path: '/w/site' });
  await machine.sessions(rows([root('/w/site', 'several')]));
  assert.deepEqual(await view(), [['/w/site'], []]);

  // Filing a session brings its directories, three by themselves at most; one that holds several projects leaves again
  await machine.sessions(rows([], ['/w/1', '/w/2', '/w/3', '/w/4'].map(path => root(path))));
  assert.deepEqual(await view(), [['/w/site'], []]);
  browser.send(JSON.stringify({ type: 'move_session', machineId: 'workbox', sessionId: 'write', folderId: folder.id }));
  await helper.waitFor(() => pages.pageOf(folder.id).roots.length === 4, 'the directories of the session');
  assert.deepEqual(await view(), [['/w/site', '/w/1', '/w/2', '/w/3'], ['/w/4']]);
  await machine.sessions(rows([], [root('/w/2', 'several')]));
  assert.deepEqual(await view(), [['/w/site', '/w/1', '/w/3'], []]);
  // The session ends, its directories stay, also over a restart
  await machine.sessions([]);
  await pages.init();
  assert.deepEqual(await view(), [['/w/site', '/w/1', '/w/3'], []]);
  assert.deepEqual(pages.pageOf(folder.id).refused, ['workbox\n/w/ideas']);
});
