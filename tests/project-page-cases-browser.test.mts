// tests/project-page-cases-browser.test.mts — the project page (docs/project-page.md) when something is missing or goes wrong:
// a session cannot be told anything, a message may or may not have got through, the relay cannot save, the connection drops. Real Chrome on desktop and phone, real relay; the machines are connections with their own tokens.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import projectDocs from '../lib/project-docs.js';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import { assignSession, createFolder, init as initFolders, listFolders, updatePanel } from '../packages/server/session-folders.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { eventually } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { pageDriver } from './helpers/project-page.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const { S, waitFor } = taskRelay;
const NOW = Date.now(), HOUR = 3_600_000;
const CAPS = { capabilities: ['messaging/1', 'stats/1', 'titles/1', 'msg-push/1', 'local-docs/1'] };
const WAITING = 'section[aria-label="要你处理"]', TODOS = 'section[aria-label="待办"]';

describe('a project page when something is missing or goes wrong', { skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let h: Awaited<ReturnType<typeof taskRelay.startRelay>>, browser: Awaited<ReturnType<typeof cdp.launch>>, site: string, mobile: string;
  let workbox: Awaited<ReturnType<typeof h.machine>>, laptop: typeof workbox;
  const rows = [
    S('统筹', { mtime: NOW, phase: 'waiting' }), S('设计', { mtime: NOW }), S('文案', { mtime: NOW }), S('前端', { mtime: NOW, phase: 'running' }),
    S('链接', { mtime: NOW - HOUR }), S('导航', { mtime: NOW }),
    S('移动端导航', { mtime: NOW, phase: 'waiting' }), S('移动端样式', { mtime: NOW }),
  ];

  before(async () => {
    h = await taskRelay.startRelay({ users: [['alice', 'password', 'user'], ['kai', 'password', 'admin']], machines: ['workbox', 'laptop-a', 'gpubox1'] });
    cleanup.defer(() => h.stop());
    initFolders(h.dataDir);
    site = createFolder('alice', '官网改版')!.id;
    mobile = createFolder('alice', '移动端', site)!.id;
    await serveFrontend(h.server, h.dataDir);
    for (const { sessionId } of rows) {
      h.owners.setOwner('workbox', sessionId, 'alice');
      assignSession('alice', 'workbox', sessionId, site);
    }
    h.owners.setOwner('laptop-a', '远端', 'alice');
    assignSession('alice', 'laptop-a', '远端', site);
    workbox = await h.machine('workbox', rows, CAPS);
    laptop = await h.machine('laptop-a', [S('远端', { mtime: NOW })], CAPS);
    const old = await h.machine('gpubox1', [S('旧版', { mtime: NOW })], { capabilities: ['stats/1'] });
    cleanup.defer(() => old.terminate());
    h.owners.setOwner('gpubox1', '旧版', 'alice');
    for (const s of ['移动端导航', '移动端样式']) assignSession('alice', 'workbox', s, mobile);
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  const open = (t: TestContext, phone = false, extra: Partial<Parameters<typeof pageDriver>[2]> = {}) =>
    pageDriver(t, browser, { origin: `http://127.0.0.1:${h.port}`, token: h.jwts.alice, phone, folder: '官网改版', ...extra });

  /** Changes the text of the open layer to these words */
  const write = async (on: Awaited<ReturnType<typeof open>>, text: string) => {
    await on.page.waitForEl('.pp-layer textarea');
    await on.page.evaluate("document.querySelector('.pp-layer textarea').select()");
    await on.type('.pp-layer textarea', text);
  };
  const written = (on: Awaited<ReturnType<typeof open>>) => on.page.evaluate("document.querySelector('.pp-layer textarea')?.value");
  const sent = (text: string) => workbox.msgs.filter(m => m.type === 'msg_deliver' && m.text.includes(text));

  test('a todo for a machine whose Hare is too old: it says so, and another session can have the same words', async t => {
    updatePanel('alice', site, { collection: 'todos', action: 'add', text: '写更新日志' });
    const on = await open(t);
    await on.openPage();
    await on.press(TODOS, '写更新日志', '交给会话');
    await write(on, '写更新日志，只写一屏');
    await on.choose('旧版');
    await on.reads('.pp-layer [role="alert"]', /那台机器上的 Hare 太旧，收不了/);
    await on.shot('cases-too-old');
    assert.equal(await written(on), '写更新日志，只写一屏', 'nothing typed is lost');
    await on.choose('文案');
    const message = await workbox.deliver(m => m.sessionId === '文案' && m.text.includes('只写一屏'));
    workbox.receipt('msg_delivered', message.messageId);
    await on.reads(TODOS, /发给 文案 了，做完了再打勾/);
    await on.shot('cases-given');
    // The relay cannot save: the tick does not stay, and the page says so
    fs.chmodSync(h.dataDir, 0o555);
    try {
      await on.click('input[aria-label="做完了: 写更新日志"]', null);
      await on.page.waitForEl('.project-page [role="alert"]');
      assert.equal(await on.page.evaluate("document.querySelector('input[aria-label=\"做完了: 写更新日志\"]').checked"), false);
    } finally { fs.chmodSync(h.dataDir, 0o755); }
    await on.click('input[aria-label="做完了: 写更新日志"]', null);
    await waitFor(() => listFolders('alice').find(f => f.id === site)!.panel!.todos[0].completedAt, 'the todo is done');
    await on.finish();
  });

  test('work from a document: a lost answer does not send it twice, offline it says so; an answer after leaving closes nothing', async t => {
    updatePanel('alice', site, { collection: 'documents', action: 'add', kind: 'web', url: 'https://example.com/plan', name: '发布计划' });
    const on = await open(t);
    /** The relay takes the next message; its answer waits for `answer` */
    const holdAnswer = () => {
      const answer = Promise.withResolvers<'send' | 'cut'>(), taken = Promise.withResolvers<void>();
      h.server.prependListener('request', function hold(req: IncomingMessage, res: ServerResponse) {
        if (req.url !== '/api/messages/send') return;
        h.server.off('request', hold);
        const end = res.end;
        res.end = function (...of: unknown[]) {
          void answer.promise.then(how => { if (how === 'cut') req.socket.destroy(); else Reflect.apply(end, res, of); });
          taken.resolve();
          return res;
        } as typeof res.end;
      });
      return { taken: taken.promise, answer: answer.resolve };
    };
    const begin = async (text: string) => { await on.menu('发布计划', '按这份做…'); await write(on, text); };
    await on.openPage();
    const lost = holdAnswer();
    await begin('先发内测版');
    await on.choose('文案');
    await lost.taken;
    lost.answer('cut');
    // Chrome sends such a request again by itself: the session still gets it once
    await t.waitFor(async () => assert.equal(await on.page.evaluate("!!document.querySelector('.pp-layer')"), false), { timeout: 10_000 });
    await waitFor(() => sent('先发内测版').length, 'the message is with the session');
    assert.equal(sent('先发内测版').length, 1);

    // Offline it is not known whether it went. The words stay, and the same press later sends them once
    await begin('改一下标题');
    await on.page.s('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await on.choose('文案');
    await on.reads('.pp-layer [role="alert"]', /不知道发出去没有/);
    assert.equal(await written(on), '改一下标题');
    await on.shot('cases-work-unsure');
    await on.page.s('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await on.choose('文案');
    await waitFor(() => sent('改一下标题').length === 1, 'the message');

    // Left while it is on its way: whatever is open by then stays open
    const late = holdAnswer();
    await begin('再写公告');
    await on.choose('设计');
    await late.taken;
    await on.click('.pp-layer .pp-more', '');
    await begin('下一件');
    late.answer('send');
    await cdp.sleep(500);
    assert.equal(await written(on), '下一件');
    assert.equal(sent('再写公告').length, 1);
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

  test('a layer takes the keyboard and gives it back', async t => {
    const on = await open(t), focus = () => on.page.evaluate("(el => el.closest('.pp-layer') ? 'layer' : el.className || el.tagName)(document.activeElement)");
    await on.openPage();
    await on.page.waitForEl('.pp-add button');
    await on.page.evaluate("[...document.querySelectorAll('.pp-add button')].find(el => el.innerText === '选目录…').focus()");
    await on.enter();
    await on.page.waitForEl('.pp-layer');
    for (let i = 0; i < 4; i++) {
      assert.notEqual(await on.page.evaluate("!!document.activeElement.closest('.project-page > :is(.pp-head, .pp-scroll)')"), true, 'never on what is covered');
      await on.key('Tab', 9);
    }
    await on.page.evaluate("document.querySelector('.pp-layer').focus()");
    await on.key('Escape', 27);
    await eventually(t, async () => assert.equal(await on.page.evaluate('document.activeElement.innerText'), '选目录…'));
    await on.menu('发布计划', '按这份做…');
    await on.page.waitForEl('.pp-layer');
    assert.equal(await focus(), 'layer');
    await on.key('Escape', 27);
    await eventually(t, async () => assert.equal(await focus(), 'pp-more'));
    await on.finish();
  });

  test('phone: folded folders count what they hide, and a terminal leads back to the page', async t => {
    const on = await open(t, true), { page } = on, count = (id: string) => page.evaluate(`Number(document.querySelector('[data-folder-id="${id}"] [data-waiting]')?.dataset.waiting ?? 0)`);
    await page.waitForEl(`[data-folder-id="${mobile}"] [data-waiting]`);
    const [own, below] = [await count(site), await count(mobile)];
    assert.equal(below, 1);
    await on.click('button', '', `[document.querySelector('[data-folder-id="${site}"]')].map(el => ({ querySelectorAll: () => [el.querySelector('button')] }))`);
    await eventually(t, async () => assert.equal(await count(site), own + below));
    await on.shot('cases-phone-folded');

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
    await phone.reads('.pp-fold > button', /文档 11/);   // with the directory just added
    await phone.reads('section[aria-label="docs"]', /看板\.md/);
    await phone.finish();
  });

  test('an administrator sees whose session a row is', async t => {
    h.owners.setOwner('laptop-a', '远端', 'alice');
    const on = await open(t, false, { token: h.jwts.kai, storage: { hideOthers: 'false' } });
    await on.click('button[data-unfiled]', '未归类');
    await on.rowReads('统筹', /workbox · alice 的会话/);
    await on.finish();
  });
});
