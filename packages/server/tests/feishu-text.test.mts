// Reading a Feishu document for the project page and for sessions (docs/project-page.md). The blocks have the form in which
// the block list of the official API gives them; the queue of document operations is the one the live adapter answers.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import helper from './helpers/test-relay.js';
import * as folders from '../session-folders.mts';
import * as pages from '../project-pages.mts';
import { blocksToMarkdown, type Block } from '../feishu-blocks.mts';
import type { FeishuSync } from '../feishu-sync.mts';
import type { FeishuStore } from '../feishu-store.mts';

const URL_1 = 'https://example.feishu.cn/docx/Plan', URL_2 = 'https://example.feishu.cn/wiki/Node', { S } = helper;
let h: Awaited<ReturnType<typeof helper.startRelay>>, sync: FeishuSync, store: FeishuStore, site: string;
const connect = (user: string) => store.connect(user, { access: 'a', refresh: 'r', expiresAt: Date.now() + 3600000, refreshExpiresAt: Date.now() + 7200000 });
const read = async (user = 'alice', folder = site) => h.request('GET', `/api/project-folders/${folder}/main`, { token: h.jwts[user] });
const choose = (document: object) => h.request('POST', `/api/project-folders/${site}/page`, { token: h.jwts.alice, body: { action: 'main', document } });
/** The next thing asked of Feishu, answered. */
async function answer(link: string, known: number | null, text: { revision: number; changedAt?: number; markdown: string } | null) {
  const asked = await sync.documents.next();
  assert.ok(asked.kind === 'text');
  assert.deepEqual([asked.link, asked.known?.revision ?? null], [link, known]);
  asked.accept(text && { id: 'Plan', title: '方案', ...text });
}
/** As if a minute had passed. */
const later = () => { for (const kept of sync.texts.kept.values()) kept.at -= 61_000; };

before(async () => {
  h = await helper.startRelay({ users: [['alice', 'password'], ['bob', 'password']], machines: ['workbox', 'laptop-a'] });
  folders.init(h.dataDir);
  const { FeishuSync } = await import('../feishu-sync.mts'), { FeishuStore } = await import('../feishu-store.mts'), auth = await import('../auth.js');
  store = new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens'));
  sync = new FeishuSync(h.relay, store, { appId: 'example', appSecret: 'example', domain: 'feishu' });
  h.relay.feishu = sync;
  site = folders.createFolder('alice', '官网')!.id;
});
after(async () => { sync.close(); await h.stop(); folders._resetForTest(); pages._resetForTest(); });

test('what Markdown cannot say is left out when reading, and still refused when a file is written from it', () => {
  const run = (content: string) => ({ text_run: { content } });
  const blocks = [
    { block_id: 'Plan', block_type: 1, children: ['h', 'who', 'pic', 'table', 'sheet', 'odd', 'gone'] },
    { block_id: 'h', block_type: 4, heading2: { elements: [run('1. 现状')] } },
    { block_id: 'who', block_type: 2, text: { elements: [{ mention_user: { user_id: 'ou_x' } }, run(' 在排版，'), { reminder: { expire_time: '1798387200000', is_whole_day: true } }, run(' 交')] } },
    { block_id: 'pic', block_type: 27, image: { token: 't' } },
    { block_id: 'table', block_type: 31, table: { property: { row_size: 1, column_size: 2 }, cells: ['c1', 'c2'] } },
    { block_id: 'c1', block_type: 32, children: ['t1'] }, { block_id: 'c2', block_type: 32, children: [] },
    { block_id: 't1', block_type: 2, text: { elements: [run('甲')] } },
    { block_id: 'sheet', block_type: 30 }, { block_id: 'odd', block_type: 777 },
  ] as Block[];
  assert.equal(blocksToMarkdown(blocks, 'Plan', null), '## 1\\. 现状\n\n@… 在排版，2026-12-28 交\n\n| 甲 |  |\n| --- | --- |\n\n');
  assert.throws(() => blocksToMarkdown(blocks, 'Plan', new Map()), { code: 'sync_element_unsupported' });
});

test('the page gets the chosen document and no other; only the owner, and only signed in', async () => {
  assert.equal((await read()).body.code, 'sync_bad_link', 'nothing is chosen yet');
  await choose({ url: URL_1, name: '方案' });
  assert.equal((await read()).body.code, 'sync_reauthorize');
  connect('alice'); connect('bob');
  assert.equal((await read('bob')).body.code, 'folder_not_found');
  const [first, second] = [read(), read()];
  await answer(URL_1, null, { revision: 3, changedAt: 5000, markdown: '## 现状\n\n排版中。\n' });
  assert.deepEqual((await first).body, { url: URL_1, title: '方案', revision: 3, changedAt: 5000, content: '## 现状\n\n排版中。\n' });
  assert.deepEqual((await second).body, (await first).body, 'asked twice at once, read once');
  assert.equal(sync.documents.pending.size, 0);
  assert.equal((await read()).body.revision, 3, 'within a minute nothing is asked');
  assert.equal(sync.documents.pending.size, 0);
  later();
  const same = read(); await answer(URL_1, 3, null);
  assert.equal((await same).body.content, '## 现状\n\n排版中。\n', 'unchanged: only the version was asked for');
  const again = await h.request('GET', `/api/project-folders/${site}/main?${new URLSearchParams({ url: URL_1, revision: '3' })}`, { token: h.jwts.alice });
  assert.deepEqual(again.body, { url: URL_1, title: '方案', revision: 3, changedAt: 5000 }, 'the page has it already');
  later();
  const newer = read(); await answer(URL_1, 3, { revision: 4, markdown: '## 现状\n\n印好了。\n' });
  assert.deepEqual([(await newer).body.revision, (await newer).body.content], [4, '## 现状\n\n印好了。\n']);
});

test('what was on its way for the Feishu account before is not kept for the next one', async () => {
  later();
  const before = read(), asked = await sync.documents.next();
  const state = { username: 'alice', redirect: '', returnPath: '/', expires: Date.now() + 60_000, tv: (await import('../auth.js')).tokenVersionOf('alice')!, nonce: 'n', exchanging: true };
  sync.states.set('s', state);
  sync.finishAuthorization('s', state, { access: 'b', refresh: 'q', expiresAt: Date.now() + 3600000, refreshExpiresAt: Date.now() + 7200000 });
  assert.ok(asked.kind === 'text');
  asked.accept(null);
  await before;
  const after = read();
  await answer(URL_1, null, { revision: 4, markdown: '## 现状\n\n印好了。\n' });
  assert.equal((await after).body.revision, 4, 'asked again, and not on top of the text of the other account');
});

test('a session is told the same text, unless several people share its account; other pages only have an address', async () => {
  for (const [machineId, id, owner] of [['workbox', '设计', 'alice'], ['laptop-a', '前端', 'alice'], ['laptop-a', '借来的', 'bob']]) h.owners.setOwner(machineId, id, owner);
  for (const [machineId, id] of [['workbox', '设计'], ['laptop-a', '前端']]) folders.assignSession('alice', machineId, id, site);
  const workbox = await h.machine('workbox', [S('设计')]), laptop = await h.machine('laptop-a', [S('前端'), S('借来的')]);
  assert.deepEqual((await workbox.call('设计', 'agent_project')).result.document, { url: URL_1, name: '方案', text: '## 现状\n\n印好了。\n' });
  const shared = (await laptop.call('前端', 'agent_project')).result;
  assert.equal(shared.document.elsewhere, true);
  assert.doesNotMatch(JSON.stringify(shared), /印好了|feishu\.cn/);
  await choose({ url: 'https://example.com/plan', name: '计划' });
  assert.deepEqual((await workbox.call('设计', 'agent_project')).result.document, { url: 'https://example.com/plan', name: '计划' });
  await choose({ url: URL_2, name: '目录页' });
  const asking = workbox.call('设计', 'agent_project'), asked = await sync.documents.next();
  asked.reject(Object.assign(new Error('sync_not_docx'), { code: 'sync_not_docx' }));
  assert.deepEqual((await asking).result.document, { url: URL_2, name: '目录页', problem: 'sync_not_docx' });
});

test('signed out: nothing kept is shown any more, also not to whoever signs in next', async () => {
  await choose({ url: URL_1, name: '方案' });
  assert.equal((await read()).body.revision, 4);
  await sync.disconnect('alice');
  assert.equal(sync.texts.kept.size, 0);
  assert.equal((await read()).body.code, 'sync_reauthorize');
  connect('alice');
  const again = read(); await answer(URL_1, null, { revision: 1, markdown: '别的账号看到的' });
  assert.equal((await again).body.content, '别的账号看到的');
  assert.equal(sync.texts.kept.size, 1);
});

test('a link to a sheet or slides of the knowledge base can be put into a project like any other', async () => {
  const add = (url: string) => h.request('POST', `/api/project-folders/${site}/items`, { token: h.jwts.alice, body: { collection: 'documents', action: 'add', url, name: '' } });
  const found = async (link: string, found: { name: string; documentId: string | null }) => {
    const asked = await sync.documents.next();
    assert.ok(asked.kind === 'describe' && asked.link === link);
    asked.accept(found);
  };
  const [sheet] = await Promise.all([add('https://example.feishu.cn/wiki/Sheet'), found('https://example.feishu.cn/wiki/Sheet', { name: '排期表', documentId: null })]);
  const [plan] = await Promise.all([add(URL_1), found(URL_1, { name: '方案', documentId: 'Plan' })]);
  assert.deepEqual([sheet.status, plan.status], [200, 200], JSON.stringify([sheet.body, plan.body]));
  assert.deepEqual(folders.listFolders('alice').find(f => f.id === site)!.panel.documents.map(d => 'documentId' in d && [d.name, d.documentId]), [['排期表', null], ['方案', 'Plan']]);
});

test('a sign-in nobody has used for a day is renewed; one in use, one that has ended and one that fails are not in the way', async () => {
  const hours = (n: number) => Date.now() + n * 3600_000, tokens = { access: 'a', refresh: 'r', refreshExpiresAt: hours(100) };
  store.connect('alice', { ...tokens, expiresAt: hours(-23) });
  store.connect('bob', { ...tokens, expiresAt: hours(-23) });
  store.connect('carol', { ...tokens, expiresAt: hours(-3) });
  store.connect('dave', { ...tokens, expiresAt: hours(-50) });
  store.expire('dave');
  const renewed: string[] = [];
  await sync.keep(async name => { renewed.push(name); if (name === 'alice') throw new Error('no network'); });
  assert.deepEqual(renewed.sort(), ['alice', 'bob']);
  assert.equal(sync.connectionStatus('alice'), 'connected', 'tried again the next hour');
});
