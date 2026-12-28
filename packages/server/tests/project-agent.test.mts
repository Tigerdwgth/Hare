// What a session is told about its project (docs/project-page.md): agent_project over real connections, with a real database.
// The machine's end is played by the test: it answers read_file as a daemon does.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import helper from './helpers/task-relay.js';
import * as folders from '../session-folders.mts';
import * as pages from '../project-pages.mts';

const { S } = helper;
type Machine = Awaited<ReturnType<typeof h.machine>>;
let h: Awaited<ReturnType<typeof helper.startTaskRelay>>, workbox: Machine, laptop: Machine, site: string;
const files: Record<string, object> = {}, reads: string[] = [];
const CAPS = { capabilities: ['messaging/1', 'tasks/1', 'titles/1', 'file-read-id/1'] };

/** Answers read_file with what `files` has for "machine path"; nothing there: stays silent. */
function serve(machine: Machine) {
  machine.on('message', raw => {
    const { type, path, requestId } = JSON.parse(String(raw));
    if (type !== 'read_file') return;
    reads.push(`${machine.machineId} ${path}`);
    const answer = files[`${machine.machineId} ${path}`];
    if (answer) machine.send(JSON.stringify({ type: 'file_content', path, requestId, ...answer }));
  });
  return machine;
}
const ask = (machine: Machine, sessionId: string) => machine.call(sessionId, 'agent_project').then(answer => { assert.equal(answer.error, undefined, JSON.stringify(answer.error)); return answer.result; });
const choose = (path: string, machineId = 'workbox') => pages.editPage(site, { action: 'main', document: { machineId, path, name: path.split('/').pop()! } });

before(async () => {
  h = await helper.startTaskRelay({ users: [['root', 'password', 'admin'], ['alice', 'password'], ['bob', 'password']], machines: ['workbox', 'laptop-a'] });
  folders.init(h.dataDir);
  for (const [machineId, id, owner] of [['workbox', '设计', 'alice'], ['workbox', '散工', 'alice'], ['laptop-a', '前端', 'alice'], ['laptop-a', '借来的', 'bob']]) h.owners.setOwner(machineId, id, owner);
  site = folders.createFolder('alice', '官网')!.id;
  folders.assignSession('alice', 'workbox', '设计', site);
  folders.assignSession('alice', 'laptop-a', '前端', site);
  workbox = serve(await h.machine('workbox', [S('设计', { title: '画首页', phase: 'running' }), S('散工')], CAPS));
  laptop = serve(await h.machine('laptop-a', [S('前端', { title: '搭骨架' })], CAPS));
});
after(async () => { await h.stop(); folders._resetForTest(); pages._resetForTest(); });

test('a session in no project is told so, and nothing else', async () => {
  assert.deepEqual(await ask(workbox, '散工'), { project: null });
});

test('the project, what is still to be done, and who does what', async () => {
  const page = await h.browser('alice');
  const make = async (body: object) => (await page.req('create_task', body)).task;
  const open = await make({ title: '画定价页', folderId: site }), done = await make({ title: '旧的', folderId: site });
  await make({ title: '别处的', folderId: null });
  await page.req('update_task', { taskId: done.id, ifVersion: done.version, status: 'canceled' });
  folders.updatePanel('alice', site, { collection: 'todos', action: 'add', text: '写更新日志' });
  pages.editPage(site, { action: 'mount', machineId: 'workbox', path: '/w/site' });
  const { project, document, tasks, todos, sessions, directories } = await ask(workbox, '设计');
  assert.deepEqual([project, document], [{ name: '官网' }, null]);
  assert.deepEqual(tasks, [{ id: open.id, title: '画定价页', status: open.status, assignee: null }]);
  assert.deepEqual([todos, directories], [['写更新日志'], [{ machine: 'workbox', path: '/w/site' }]]);
  assert.deepEqual(sessions.map((s: { ref: string; title: string; phase: string; self?: true }) => [s.ref, s.title, s.phase, !!s.self]).sort(), [
    ['laptop-a/前端', '搭骨架', 'idle', false], ['workbox/设计', '画首页', 'running', true]]);
});

test('its document: with its text, cut when it is long, from the machine it is on', async () => {
  choose('/w/site/PROJECT.md');
  files['workbox /w/site/PROJECT.md'] = { content: '# 官网\n\n## 现状\n\n刚开始。\n', mtime: 5 };
  assert.deepEqual((await ask(workbox, '设计')).document, { machine: 'workbox', path: '/w/site/PROJECT.md', here: true, changedAt: 5, text: '# 官网\n\n## 现状\n\n刚开始。\n' });
  // The user has chosen it, so the session on the other machine gets it as well
  assert.deepEqual([(await ask(laptop, '前端')).document.here, (await ask(laptop, '前端')).document.text.includes('刚开始')], [false, true]);
  files['workbox /w/site/PROJECT.md'] = { content: '字'.repeat(9000), mtime: 6 };
  const long = (await ask(workbox, '设计')).document;
  assert.deepEqual([long.text.length, long.truncated], [8000, true]);
});

test('its document: a page, a link, a file that is not there, a machine that refuses, is silent or away', async () => {
  choose('/w/site/board.html');
  files['workbox /w/site/board.html'] = { content: '<h1>x</h1>', mtime: 7 };
  assert.deepEqual((await ask(workbox, '设计')).document, { machine: 'workbox', path: '/w/site/board.html', here: true, changedAt: 7 });
  pages.editPage(site, { action: 'main', document: { url: 'https://example.com/plan', name: '计划' } });
  assert.deepEqual((await ask(workbox, '设计')).document, { url: 'https://example.com/plan', name: '计划' });
  for (const [path, answer, problem] of [['/w/none.md', { error: 'ENOENT', code: 'file_not_found' }, 'file_not_found'], ['/w/.ssh/x.md', { error: 'Access denied', code: 'access_denied' }, 'access_denied'], ['/w/old.md', { error: 'ENOENT: gone' }, 'ENOENT: gone']] as const) {
    choose(path);
    files[`workbox ${path}`] = answer;
    assert.deepEqual((await ask(workbox, '设计')).document, { machine: 'workbox', path, here: true, problem });
  }
  choose('/w/silent.md');
  workbox.send(JSON.stringify({ type: 'agent_project', requestId: 'silent', fromSessionId: '设计' }));
  const late = await helper.waitFor(() => workbox.msgs.find(m => m.requestId === 'silent'), 'the answer without the text', 8000);
  assert.equal(late.result.document.problem, 'file_no_response');
  choose('/w/away.md', 'nowhere');
  assert.equal((await ask(workbox, '设计')).document.problem, 'machine_offline');
});

test('an account several people share gets nothing from other machines; nobody gets the project of another', async () => {
  choose('/w/site/PROJECT.md');
  files['workbox /w/site/PROJECT.md'] = { content: '内部资料', mtime: 8 };
  await laptop.sessions([S('前端'), S('借来的')]);   // bob works there too now
  reads.length = 0;
  const { document, sessions, directories } = await ask(laptop, '前端');
  assert.equal(document.elsewhere, true);
  assert.doesNotMatch(JSON.stringify(document), /内部资料|\/w\/site/);
  const told = await ask(laptop, '前端');
  assert.deepEqual([told.todos, told.sharedAccount], [undefined, true], 'withheld, and said so');
  pages.editPage(site, { action: 'main', document: { url: 'https://example.com/plan', name: '计划' } });
  assert.doesNotMatch(JSON.stringify(await ask(laptop, '前端')), /example\.com|写更新日志/);
  assert.deepEqual([reads, directories, sessions.map((s: { ref: string }) => s.ref)], [[], [], ['laptop-a/前端']]);
  assert.deepEqual(await ask(laptop, '借来的'), { project: null });
  // Shared with bob, the session is still in the project of alice only
  h.owners.addShare('workbox', '设计', 'bob');
  const own = folders.createFolder('bob', '我的')!.id;
  folders.assignSession('bob', 'workbox', '设计', own);
  assert.equal((await ask(workbox, '设计')).project.name, '官网');
  h.owners.setOwner('workbox', '设计', 'bob');
  const theirs = await ask(workbox, '设计');
  assert.deepEqual([theirs.project.name, theirs.document, theirs.tasks, theirs.todos], ['我的', null, [], undefined]);
});

test('a folder inside a project is a project of its own, as on its page', async () => {
  const inner = folders.createFolder('alice', '落地页', site)!.id;
  folders.assignSession('alice', 'workbox', '散工', inner);
  const { project, document, sessions } = await ask(workbox, '散工');
  assert.deepEqual([project, document, sessions.map((s: { ref: string }) => s.ref)], [{ name: '落地页' }, null, ['workbox/散工']]);
  folders.assignSession('alice', 'workbox', '散工', null);
});

test('a daemon too old to number its answers is not asked: a page may be reading the same file from it', async () => {
  const old = serve(await h.machine('workbox', [S('散工')], { capabilities: ['messaging/1'] }));
  const shed = folders.createFolder('alice', '仓库')!.id;
  folders.assignSession('alice', 'workbox', '散工', shed);
  pages.editPage(shed, { action: 'main', document: { machineId: 'workbox', path: '/w/site/PROJECT.md', name: 'PROJECT.md' } });
  reads.length = 0;
  assert.deepEqual([(await ask(old, '散工')).document.problem, reads], ['machine_upgrade', []]);
});
