// tests/project-page-cases-browser.test.mts — the project page (docs/project-page.md) when something is missing or goes wrong:
// nobody has a task, a reviewer has ended, a part was closed, a message or an answer did not get through, the relay cannot save,
// the connection drops. Real Chrome on desktop and phone, real relay; the machines are connections with their own tokens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import projectDocs from '../lib/project-docs.js';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import { assignSession, createFolder, init as initFolders, listFolders, updatePanel } from '../packages/server/session-folders.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { eventually } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { pageDriver, record } from './helpers/project-page.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const { S, waitFor } = taskRelay;
const NOW = Date.now(), HOUR = 3_600_000;
const at = (sessionId: string, machineId = 'workbox') => ({ machineId, sessionId });
const CAPS = { capabilities: ['messaging/1', 'tasks/1', 'stats/1', 'titles/1', 'msg-push/1', 'local-docs/1'] };
const WAITING = 'section[aria-label="要你处理"]', WORK = 'section[aria-label="谁在做什么"]', TODOS = 'section[aria-label="待办"]';
const DIALOG = '[role="alertdialog"], [role="dialog"]';
type Stored = { id: string; title: string; status: string; parentId: string | null; folderId: string | null };

describe('a project page when something is missing or goes wrong', { skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let h: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>, browser: Awaited<ReturnType<typeof cdp.launch>>, site: string, mobile: string;
  let workbox: Awaited<ReturnType<typeof h.machine>>, laptop: typeof workbox;
  const answers: string[] = [];
  const rows = [
    S('统筹', { mtime: NOW, phase: 'running' }), S('设计', { mtime: NOW }), S('文案', { mtime: NOW }), S('前端', { mtime: NOW, phase: 'running' }),
    S('链接', { mtime: NOW - HOUR }), S('导航', { mtime: NOW }),
  ];
  const stored = (title: string) => (h.relay as unknown as { _tasks: { store: { all(): Stored[] } } })._tasks.store.all().filter(task => task.title === title);

  before(async () => {
    h = await taskRelay.startTaskRelay({ users: [['alice', 'password', 'user'], ['kai', 'password', 'admin']], machines: ['workbox', 'laptop-a'] });
    cleanup.defer(() => h.stop());
    initFolders(h.dataDir);
    site = createFolder('alice', '官网改版')!.id;
    mobile = createFolder('alice', '移动端', site)!.id;
    const review = (n: number, title: string, worker: string | null, extra: object = {}) => record(n, 'in_review', 0.1, {
      title, folderId: site, assignee: worker && at(worker), assigneeTitle: worker, ...extra });
    fs.writeFileSync(path.join(h.dataDir, 'tasks.jsonl'), [
      record(1, 'in_review', 9, { title: '旧的没人接', folderId: site }),
      review(2, '没写谁来审', '设计', { reviewer: null, events: [{ at: NOW - HOUR, actor: 'alice@workbox/设计', kind: 'review_requested', text: '3 个版式都画完了，第 2 个和旧版最像' }] }),
      review(3, '审的人不在了', '文案', { reviewer: at('审稿人') }),
      record(4, 'in_progress', 0.1, { title: '没有人接的活', folderId: site }),
      review(5, '帮助页', '设计'), record(6, 'canceled', 0.1, { title: '帮助页配图', parentId: 'T-5' }),
      review(7, '搭定价页', null, { assignee: at('远端', 'laptop-a'), assigneeTitle: '远端' }),
      review(8, '给统筹看的活', '前端', { reviewer: at('统筹') }),
      record(9, 'done', 1, { title: '以前做完的' }),
      review(10, '页脚交付', '临时工', { latestReport: '坏的链接都换掉了' }),
      review(11, '移动端导航', '设计', { folderId: mobile }),
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    await h.restart();
    await serveFrontend(h.server, h.dataDir);
    for (const { sessionId } of rows) {
      h.owners.setOwner('workbox', sessionId, 'alice');
      assignSession('alice', 'workbox', sessionId, site);
    }
    h.owners.setOwner('laptop-a', '远端', 'alice');
    assignSession('alice', 'laptop-a', '远端', site);
    workbox = await h.machine('workbox', rows, CAPS);
    laptop = await h.machine('laptop-a', [S('远端', { mtime: NOW })], CAPS);
    for (const question of ['现在就把旧首页删掉？', '新首页先上线？']) {
      workbox.call('统筹', 'agent_ask', { question, options: ['是', '否'], timeoutMs: 600_000 }).catch(() => {});
      await workbox.sessions(rows);
    }
    const said = await workbox.call('统筹', 'agent_send', { to: [at('链接')], text: '请把页脚链接全部点一遍，坏的列出来' });
    assert.equal(said.error, undefined);
    workbox.receipt('msg_undeliverable', (await workbox.deliver(m => m.sessionId === '链接')).messageId, { reason: 'paste_failed' });
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  const open = (t: TestContext, phone = false, extra: Partial<Parameters<typeof pageDriver>[2]> = {}) =>
    pageDriver(t, browser, { origin: `http://127.0.0.1:${h.port}`, token: h.jwts.alice, phone, folder: '官网改版', ...extra });

  test('tasks without a worker or a reviewer, a reviewer that has ended, work another session looks at', async t => {
    const on = await open(t);
    await on.openPage();
    await on.rowReads('没写谁来审', /做完了，等你点头 · workbox \/ 设计/);
    await on.reads(WAITING, /最后说：3 个版式都画完了，第 2 个和旧版最像/);
    await on.rowReads('审的人不在了', /做完了，该看它的 审稿人 已经不在了，你来定 · workbox \/ 文案/);
    await on.rowReads('页脚交付', /做完了，等你点头 · .*接手的 临时工 已经不在了/);
    await on.reads(WAITING, /最后说：坏的链接都换掉了/);
    await on.click('button', '逐件看');
    await on.rowReads('旧的没人接', /你交办/);
    await on.rowReads('没有人接的活', /没有人在做/);
    await on.rowReads('给统筹看的活', /做完了，等 统筹 看 · workbox \/ 前端/);
    await on.rowReads('前端', /在做 · workbox/);
    await on.press(WAITING, '审的人不在了', '通过');
    await waitFor(() => stored('审的人不在了')[0].status === 'done', 'approved');
    await on.shot('cases-desktop');
    await on.press(WORK, '没有人接的活', '交给会话');
    await on.choose('文案');
    await waitFor(() => stored('没有人接的活')[0].status === 'todo', 'given');
    await on.finish();
  });

  test('two questions of one session each have their own buttons', async t => {
    const on = await open(t), asks = `[...document.querySelectorAll(${JSON.stringify(WAITING + ' .pp-ask')})]`;
    await on.openPage();
    await on.reads(WAITING, /现在就把旧首页删掉？\s*是\s*否\s*写一句…\s*新首页先上线？\s*是\s*否\s*写一句…/);
    await on.shot('cases-questions');
    await on.click('button', '是', `${asks}.filter(el => el.innerText.includes('新首页'))`);
    const answer = await waitFor(() => workbox.msgs.find(m => m.type === 'agent_result' && m.result?.status === 'answered'), 'the answer');
    answers.push(answer.result.question.question, answer.result.question.answer);
    assert.deepEqual(answers, ['新首页先上线？', '是']);
    await on.reads(WAITING, /现在就把旧首页删掉？/);
    await on.finish();
  });

  test('a message that did not arrive says so, and when it was sent', async t => {
    const on = await open(t);
    await on.openPage();
    await on.reads(WORK, /(刚刚|分钟前|秒前).*统筹 要对 链接 说，没送到：请把页脚链接全部点一遍/);
    await on.click('.pp-said', null, `[...document.querySelectorAll(${JSON.stringify(WORK + ' article')})].filter(el => el.querySelector('.pp-title').innerText === '链接')`);
    await on.reads('.pp-layer', /没送到[\s\S]*请把页脚链接全部点一遍/);
    await on.shot('cases-exchange');
    await on.finish();
  });

  test('a closed part can leave, then the whole can be approved, once', async t => {
    const on = await open(t);
    await on.openPage();
    await on.reads(WAITING, /「帮助页配图」已经关掉了，但还算在这件里，所以不能通过/);
    await on.press(WAITING, '帮助页', '从这件里去掉');
    await waitFor(() => stored('帮助页配图')[0].parentId === null, 'the part has left');
    // Two clicks in one go ask once: the second would come back as a failure, or approve the row that has moved up
    await on.reads(WAITING, /帮助页[\s\S]*?通过[\s\S]*?搭定价页/);
    await cdp.sleep(600);   // the press before this one was not part of the double click
    // The next row is pressed at once too: how soon it moves up depends on the machine, and a double click does not wait
    await on.page.evaluate(`(() => {
      const row = title => [...document.querySelectorAll('${WAITING} article')].find(el => el.querySelector('.pp-title').innerText === title);
      const approve = title => [...row(title).querySelectorAll('button')].find(el => el.innerText === '通过').click();
      approve('帮助页'); approve('帮助页'); approve('搭定价页');
    })()`);
    await waitFor(() => stored('帮助页')[0].status === 'done', 'approved');
    await cdp.sleep(300);
    assert.doesNotMatch(await on.page.evaluate('document.body.innerText'), /通过失败/);
    assert.equal(stored('搭定价页')[0].status, 'in_review', 'the next task was not approved by the second click');

    // The question before closing says what follows for the whole, and that the session goes on
    const page = await h.browser('alice');
    const make = async (body: object) => (await page.req('create_task', body)).task;
    const whole = await make({ title: '下载页', folderId: site }), part = await make({ title: '下载页图标', parentId: whole.id, folderId: site, assign: at('导航') });
    workbox.receipt('msg_delivered', (await workbox.deliver(m => m.taskId === part.id)).messageId);
    await on.rowReads('下载页图标', /workbox \/ 导航/);
    await on.menu('下载页图标', '关掉…');
    await on.reads(DIALOG, /导航 还在做，它不会收到通知，会接着做。\s*它是「下载页」的一部分/);
    await on.shot('cases-close');
    await on.finish();
  });

  test('what to change is kept until the relay has it, and waits for a machine that is away', async t => {
    laptop.terminate();
    const on = await open(t);
    await on.openPage();
    await on.press(WAITING, '搭定价页', '退回…');
    await on.reads('.pp-layer', /laptop-a 没连上，等它连上再发给 远端；24 小时还没连上就不发了/);
    await on.shot('cases-send-back');
    await on.type('.pp-layer textarea', '第二屏太挤');
    await on.offline(h.relay.browsers as never);
    await on.press('.pp-layer', null, '退回');
    assert.equal(await on.page.evaluate("document.querySelector('.pp-layer textarea').value"), '第二屏太挤', 'nothing typed is lost');
    await on.online();
    await t.waitFor(async () => {
      if (await on.page.evaluate("!!document.querySelector('.pp-layer')")) await on.press('.pp-layer', null, '退回');
      assert.equal(stored('搭定价页')[0].status, 'in_progress');
    }, { timeout: 10_000, interval: 300 });
    await on.rowReads('搭定价页', /laptop-a 没连上，看不到进展 · laptop-a \/ 远端 · 你交办 · 要改的还没送到/);
    laptop = await h.machine('laptop-a', [S('远端', { mtime: NOW })], CAPS);
    const sent = await laptop.deliver(m => m.taskKind === 'changes');
    assert.match(sent.text, /第二屏太挤/);
    laptop.receipt('msg_delivered', sent.messageId);
    await t.waitFor(async () => assert.doesNotMatch(await on.page.evaluate("document.querySelector('.project-page').innerText"), /要改的还没送到/), { timeout: 10_000 });
    await on.finish();
  });

  test('a todo the relay cannot delete after the hand-over is not handed over twice', async t => {
    updatePanel('alice', site, { collection: 'todos', action: 'add', text: '写更新日志' });
    const on = await open(t), todos = () => listFolders('alice').find(f => f.id === site)!.panel!.todos.map(todo => todo.text);
    await on.openPage();
    await on.press(TODOS, '写更新日志', '交给会话');
    fs.chmodSync(h.dataDir, 0o555);   // tasks.jsonl is open and still grows; project-folders.json cannot be replaced
    try {
      await on.choose('文案');
      await on.reads(TODOS, /已经交给会话了，只是这条待办没删掉/);
      await on.shot('cases-given');
    } finally { fs.chmodSync(h.dataDir, 0o755); }
    assert.deepEqual([stored('写更新日志').length, todos()], [1, ['写更新日志']]);
    await on.press(TODOS, '写更新日志', '删除');
    await waitFor(() => !todos().length, 'the todo is gone');
    assert.equal(stored('写更新日志').length, 1);
    await on.finish();
  });

  test('work from a document: when the answer is lost it says so before a second press; an answer after leaving closes nothing', async t => {
    updatePanel('alice', site, { collection: 'documents', action: 'add', kind: 'web', url: 'https://example.com/plan', name: '发布计划' });
    const on = await open(t), relay = h.relay as unknown as { _sendTo(to: { ws: { terminate(): void } }, message: { type: string }): void }, send = relay._sendTo;
    const begin = async (text: string) => {
      await on.menu('发布计划', '按这份做…');
      await on.page.waitForEl('.pp-layer textarea');
      await on.page.evaluate("document.querySelector('.pp-layer textarea').select()");
      await on.type('.pp-layer textarea', text);
    };
    await on.openPage();
    try {
      // The relay takes the task, and the connection ends before it can say so
      relay._sendTo = function (to, message) { if (message.type === 'task_result') to.ws.terminate(); else send.call(this, to, message); };
      await begin('先发内测版');
      await on.choose('文案');
      await on.reads('.pp-layer [role="alert"]', /不知道交出去没有/);
      assert.equal(await on.page.evaluate("document.querySelector('.pp-layer textarea').value"), '先发内测版');
      await on.shot('cases-work-unsure');
      relay._sendTo = send;
      await on.click('.pp-layer .pp-more', '');
      await on.reads('.project-page', /先发内测版/);
      assert.equal(stored('先发内测版').length, 1);

      // Left while it is on its way: whatever is open by then stays open
      let late = () => {};
      relay._sendTo = function (to, message) { if (message.type === 'task_result') late = () => send.call(this, to, message); else send.call(this, to, message); };
      await begin('再写公告');
      await on.choose('设计');
      await waitFor(() => stored('再写公告').length === 1, 'the task');
      await on.click('.pp-layer .pp-more', '');
      await begin('下一件');
      late();
      await cdp.sleep(500);
      assert.equal(await on.page.evaluate("document.querySelector('.pp-layer textarea')?.value"), '下一件');
    } finally { relay._sendTo = send; }
    await on.finish();
  });

  test('an open document of a session stays as it is while the connection drops', async t => {
    const url = 'https://example.com/outline';
    assert.equal((await workbox.call('文案', 'agent_show', { item: { target: url, title: '改版大纲', kind: 'web' } })).error, undefined);
    const on = await open(t);
    await on.openPage();
    await on.reads('section[aria-label="文档"]', /改版大纲\s*来自会话 文案/);
    await on.click('a.pp-doc', '改版大纲');
    const viewer = '[data-folder-project-panel] iframe';
    await on.page.waitForEl(viewer);
    await on.page.evaluate(`document.querySelector('${viewer}').dataset.kept = 'yes'`);
    await on.offline(h.relay.browsers as never);
    await on.online();
    await on.page.waitForEl('[data-waiting]');
    await cdp.sleep(500);
    assert.equal(await on.page.evaluate(`document.querySelector('${viewer}')?.dataset.kept`), 'yes');
    await on.finish();
  });

  test('details show the suggested sessions as soon as the relay has worked them out', async t => {
    const page = await h.browser('alice');
    await page.req('create_task', { title: '找谁来做', folderId: site });
    const on = await open(t);
    await on.openPage();
    await on.menu('找谁来做', '看详情');
    await on.reads('.pp-layer', /创建/);   // the history has come: nothing else about the task is on its way
    await cdp.sleep(300);
    await on.click('.pp-layer button', '指派…');
    await on.click('.pp-layer button', '推荐');
    await on.reads('[aria-label="推荐结果"]', /workbox\/(设计|文案|链接)/);
    await on.finish();
  });

  test('a layer takes the keyboard and gives it back', async t => {
    const on = await open(t), focus = () => on.page.evaluate("(el => el.closest('.pp-layer') ? 'layer' : el.className || el.tagName)(document.activeElement)");
    await on.openPage();
    await on.page.waitForEl('.pp-said');
    await on.page.evaluate("document.querySelector('.pp-said').focus()");
    await on.enter();
    await on.page.waitForEl('.pp-layer');
    for (let i = 0; i < 4; i++) {
      assert.notEqual(await on.page.evaluate("!!document.activeElement.closest('.project-page > :is(.pp-head, .pp-scroll)')"), true, 'never on what is covered');
      await on.key('Tab', 9);
    }
    await on.page.evaluate("document.querySelector('.pp-layer').focus()");
    await on.key('Escape', 27);
    await eventually(t, async () => assert.equal(await focus(), 'pp-said'));
    await on.menu('没写谁来审', '来往');
    await on.page.waitForEl('.pp-layer');
    assert.equal(await focus(), 'layer');
    await on.key('Escape', 27);
    await eventually(t, async () => assert.equal(await focus(), 'pp-more'));
    await on.finish();
  });

  test('phone: folded folders count what they hide, 未归类 can always be opened, and a terminal leads back to the page', async t => {
    const on = await open(t, true), { page } = on, count = (id: string) => page.evaluate(`Number(document.querySelector('[data-folder-id="${id}"] [data-waiting]')?.dataset.waiting ?? 0)`);
    await page.waitForEl(`[data-folder-id="${mobile}"] [data-waiting]`);
    const [own, below] = [await count(site), await count(mobile)];
    assert.equal(below, 1);
    await on.click('button', '', `[document.querySelector('[data-folder-id="${site}"]')].map(el => ({ querySelectorAll: () => [el.querySelector('button')] }))`);
    await eventually(t, async () => assert.equal(await count(site), own + below));
    await on.shot('cases-phone-folded');

    // Every session is in a folder; only a finished task is not
    await on.click('button[data-unfiled]', '未归类');
    await on.click('.pp-fold > button', '做完的 1');
    await on.reads('.project-page', /以前做完的/);
    await on.click('.pp-head .pp-more', '');

    await on.openPage();
    await on.reads(WAITING, /统筹/);
    await on.shot('cases-phone');
    assert.deepEqual(await on.small(), []);
    await on.press('.project-page', '统筹', '统筹');
    await page.waitForEl('.xterm');
    await on.click('button[aria-label="会话列表"]', null);
    await on.reads('.pp-head', /官网改版/);
    await on.click('.pp-head .pp-more', '');
    await page.waitForEl('.mobile-session-list');
    assert.equal(await page.evaluate("!!document.querySelector('.project-page')"), false, 'the arrow leads to the list');
    await on.finish();
  });

  test('a double click answers one question, not the one that moves up as well', async t => {
    const on = await open(t);
    workbox.call('统筹', 'agent_ask', { question: '旧链接都跳到首页？', options: ['是', '否'], timeoutMs: 600_000 }).catch(() => {});
    await on.openPage();
    await on.reads(WAITING, /现在就把旧首页删掉？[\s\S]*旧链接都跳到首页？/);
    // Neither answer is the one to press: both are outlined
    assert.equal(await on.page.evaluate(`[...document.querySelectorAll('${WAITING} .pp-ask button')].filter(el => ['是', '否'].includes(el.innerText)).every(el => getComputedStyle(el).backgroundColor !== getComputedStyle(document.querySelector('.pp-act[data-main=true]')).backgroundColor)`), true);
    // The second press comes at once: how soon the next question moves up depends on the machine, and a double click does not wait
    await on.page.evaluate(`for (const question of ['现在就把旧首页删掉？', '旧链接都跳到首页？'])
      [...[...document.querySelectorAll('${WAITING} .pp-ask')].find(el => el.innerText.includes(question)).querySelectorAll('button')].find(el => el.innerText === '是').click()`);
    const waiting = () => on.page.evaluate(`document.querySelector('${WAITING}').innerText`);
    await eventually(t, async () => assert.doesNotMatch(await waiting(), /现在就把旧首页删掉？/));
    await cdp.sleep(500);
    assert.match(await waiting(), /旧链接都跳到首页？/, 'the second question is still open');
    await on.finish();
  });

  test('directories and old documents of someone who is no administrator: the machine of the session, home, long lists, no comments', async t => {
    // The machine answers with real files, through the code of the daemon
    const repo = path.join(fs.realpathSync(h.dataDir), 'site');
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    for (const name of ['README.md', 'docs/看板.md']) fs.writeFileSync(path.join(repo, name), `# ${name}\n\n只给自己看。\n`);
    laptop.on('message', raw => {
      const msg = JSON.parse(String(raw)), reply = (body: object) => laptop.send(JSON.stringify({ requestId: msg.requestId, ...body }));
      if (msg.type === 'list_dir') reply({ type: 'dir_entries', path: msg.path, directory: msg.path, entries: [] });
      if (msg.type === 'list_project_docs') void projectDocs.listProjectDocs({ root: msg.cwd, git: false }).then((list: object) => reply({ type: 'project_docs', cwd: msg.cwd, ...list }));
      if (msg.type === 'read_file') {
        const { mtimeMs, size } = fs.statSync(msg.path);
        reply({ type: 'file_content', path: msg.path, content: fs.readFileSync(msg.path, 'utf8'), mtime: mtimeMs, size, realPath: msg.path, projectRoot: repo });
      }
      if (msg.type === 'local_doc_check') reply({ type: 'local_doc_checked', path: msg.path, realPath: msg.path });
    });
    const remote = S('远端', { mtime: NOW, cwd: repo }), old = S('写稿', { mtime: NOW });
    h.owners.setOwner('laptop-a', '写稿', 'alice');
    assignSession('alice', 'laptop-a', '写稿', site);
    await laptop.sessions([remote, old]);
    for (let i = 1; i <= 7; i++) await laptop.call('写稿', 'agent_show', { item: { kind: 'md', target: i === 7 ? path.join(repo, 'README.md') : `/w/${i}.md`, title: `稿子 ${i}` } });
    await laptop.sessions([remote]);
    const DOCS = 'section[aria-label="文档"]';
    const noComments = async (on: Awaited<ReturnType<typeof open>>) => {
      await on.reads('.folder-doc-viewer .md-body', /只给自己看/);
      await eventually(t, async () => assert.equal(await on.page.evaluate("document.querySelector('.annotation-list')?.innerText ?? null"), null));
      assert.doesNotMatch(await on.page.evaluate("document.querySelector('.folder-doc-viewer').innerText"), /无权/);
      await on.click('.folder-doc-viewer button[aria-label="返回列表"]', null);
    };

    const on = await open(t);
    await on.openPage();
    // Of a session that has ended: the newest five, the rest at a press
    await on.reads(DOCS, /稿子 7[^]*稿子 3[^]*再看 3 个/);
    assert.doesNotMatch(await on.page.evaluate(`document.querySelector('${DOCS}').innerText`), /稿子 2/);
    await on.click(DOCS + ' .pp-all', '再看 3 个');
    await on.reads(DOCS, /稿子 1/);

    // The session works on a machine that is not the one new sessions start on
    await on.press('.pp-add', null, '选目录…');
    assert.equal(await on.page.evaluate("document.querySelector('.pp-layer select').value"), 'workbox');
    await on.reads('.pp-layer', /这个项目的会话在用\s*site[^]*laptop-a/);
    await on.choose('site');
    await on.reads('section[aria-label="site"]', /README\.md[^]*看板\.md|看板\.md[^]*README\.md/);

    await laptop.sessions([S('远端', { mtime: NOW })]);   // nothing of alice's works there any more
    await on.click('section[aria-label="site"] .pp-child > span', '看板.md docs');
    await noComments(on);
    await on.click(DOCS + ' .pp-title', '稿子 7');
    await noComments(on);
    await on.finish();

    // Phone: two presses as well, and a home directory is refused
    const phone = await open(t, true);
    await phone.openPage();
    await phone.click('.pp-foot button', '添加');
    await phone.press('.pp-foot', null, '选目录…');
    await phone.page.evaluate("(el => { el.value = 'laptop-a'; el.dispatchEvent(new Event('change', { bubbles: true })); })(document.querySelector('.pp-layer select'))");
    await phone.page.evaluate("document.querySelector('.pp-path-row input').select()");
    await phone.type('.pp-path-row input', '/home/alice');
    await phone.enter();
    await phone.reads('.pp-layer', /主目录太大/);
    assert.equal(await phone.page.evaluate("document.querySelector('.pp-add-directory button').disabled"), true);
    await phone.click('.pp-layer .pp-more', '', "[document.querySelector('.pp-layer > header')]");
    await laptop.sessions([S('远端', { mtime: NOW, cwd: path.join(repo, 'docs') })]);
    await phone.press('.pp-foot', null, '选目录…');
    await phone.choose('docs');
    await phone.click('.pp-fold > button', '文档 11');   // with the directory just added
    await phone.reads('section[aria-label="docs"]', /看板\.md/);
    await phone.finish();
  });

  test('an administrator sees whose session a row is', async t => {
    h.owners.setOwner('laptop-a', '远端', 'alice');
    const on = await open(t, false, { token: h.jwts.kai, storage: { hideOthers: 'false' } });
    await on.click('button[data-unfiled]', '未归类');
    await on.rowReads('链接', /workbox · alice 的会话/);
    await on.finish();
  });
});
