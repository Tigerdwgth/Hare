// Run with CHROME_PATH pointing at Chromium. Build the UI in the relay's temporary directory.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { serveFrontend } from './helpers/serve-frontend.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';

const require = createRequire(import.meta.url);
const { launch } = cdp;
const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const wikiUrl = 'https://workbox.feishu.cn/wiki/WikiExample';
const docUrl = 'https://workbox.feishu.cn/docx/DocExample';
const embed = '[data-feishu-embed]';
// The official component, exactly as browsers load it. Offline machines can point at a saved copy.
const sdkUrl = /DOC_COMPONENT_SDK = '([^']+)'/.exec(readFileSync(new URL('../packages/server/frontend/src/feishu-embed.ts', import.meta.url), 'utf8'))![1];
const sdkSource = process.env.FEISHU_DOC_SDK_PATH ? readFileSync(process.env.FEISHU_DOC_SDK_PATH, 'utf8')
  : await fetch(sdkUrl, { signal: AbortSignal.timeout(20000) }).then(r => r.ok ? r.text() : null).catch(() => null);
const skipSdk = !sdkSource && `Cannot download ${sdkUrl}; set FEISHU_DOC_SDK_PATH to a saved copy`;
const alert = '[role=dialog] article [role=alert]';
let h: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>;
let chrome: Awaited<ReturnType<typeof launch>>, page: Awaited<ReturnType<typeof chrome.newPage>>;
let store: import('../packages/server/feishu-store.mts').FeishuStore;
let visit: { folderId: string; visit: { documentId: string } };
let origin: string;

async function until(predicate: () => boolean | Promise<unknown>, description: string) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    if (await predicate()) return;
    await delay(30);
  }
  assert.fail(description);
}
function visible(selector: string) {
  return until(() => page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`), selector);
}
function connect(expiresAt = Date.now() + 7200000) {
  store.connect('alice', { access: 'example', refresh: 'example', expiresAt, refreshExpiresAt: expiresAt });
}
async function openSettings() {
  await page.goto(origin + '/?feishu=denied&lang=zh');
  await visible(alert);
}
async function restoreDocument(mobile = false) {
  await page.evaluate(`history.replaceState({folderDocument:${JSON.stringify(visit)}}, '', ${JSON.stringify(mobile ? '/m' : '/')})`);
  await page.s('Page.reload', {});
}
describe('Feishu panel in Chromium', { skip: !existsSync(chromePath) && 'Chrome unavailable' }, () => {
  const suite = new FixtureCleanup();
  const resources = new FixtureCleanup();
  after(() => suite.close());
  afterEach(() => resources.close());
  before(async () => {
    h = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['laptop-a'] });
    suite.defer(() => h.stop());
    await serveFrontend(h.server, h.dataDir);
    const auth = require('../packages/server/auth.js'), folders = require('../packages/server/session-folders.mts');
    const { FeishuStore } = require('../packages/server/feishu-store.mts');
    store = new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens'));
    folders.init(h.dataDir);
    const folder = folders.createFolder('alice', 'Notes');
    for (const [url, name] of [[docUrl, 'Document'], [wikiUrl, 'Wiki']]) {
      folders.updatePanel('alice', folder.id, { collection: 'documents', action: 'add', url, name }, { name, documentId: 'DocExample' });
    }
    visit = { folderId: folder.id, visit: { documentId: folders.listFolders('alice')[0].panel.documents[0].id } };
    origin = `http://127.0.0.1:${h.port}`;
    chrome = await launch();
    suite.defer(() => chrome.close());
  });
  beforeEach(async t => {
    const { FeishuSync } = require('../packages/server/feishu-sync.mts');
    const sync = new FeishuSync(h.relay, store, { appId: 'example', appSecret: 'example', domain: 'feishu' });
    h.relay.feishu = sync;
    resources.defer(() => sync.close());
    store.disconnect('alice');
    store.save({ id: 'notes', username: 'alice', machineId: 'workbox', root: '/home/alice/project', path: 'notes.md',
      documentId: 'DocExample', url: wikiUrl, baseline: null, status: 'conflict', lastSyncAt: null,
      error: { code: 'sync_block_unsupported', params: { type: 99 }, at: 1 },
      conflict: { local: 'first', remote: 'second', sha256: 'example', revision: 1 } });
    page = await chrome.newPage({ isolated: true, signal: t.signal });
    resources.defer(() => page.close());
    await page.s('Network.setBlockedURLs', { urls: ['https://*'] });
    await page.goto(origin);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts.alice)}); localStorage.setItem('hare:locale', 'zh-CN')`);
  });

  it('an open document requests a new signature when the account connects elsewhere', async () => {
    await restoreDocument();
    await visible(embed + ' [role=alert] button');
    // The refused signature has been answered, so any request from here on is a new one.
    let signedAgain = false;
    const observe = (req: IncomingMessage) => { if (req.url === '/api/feishu/embed') signedAgain = true; };
    h.server.on('request', observe);
    try {
      // Reading the account state shows the new connection. Signing then discovers that the stored
      // authorization has expired, entirely within the real relay.
      connect(0);
      await until(async () => signedAgain, 'No new signature request after the account connected');
      await until(() => page.evaluate(`document.querySelector('${embed} [role=alert]')?.textContent.includes('重新授权飞书')`), 'The embed did not show the new signature result');
    } finally { h.server.off('request', observe); }
  });

  it('an open document requests a new signature when the account connected before the page first read its state', async () => {
    // Signing starts with the page, the account state only after the relay has told its features over the WebSocket.
    await page.s('Fetch.enable', { patterns: [{ urlPattern: origin + '/api/feishu' }] });
    const first = new Promise<string>(resolve => { page.on('Fetch.requestPaused', (e: { requestId: string }) => resolve(e.requestId)); });
    await restoreDocument();
    await visible(embed + ' [role=alert] button');
    connect(0);
    await page.s('Fetch.continueRequest', { requestId: await first });
    await page.s('Fetch.disable', {});
    await until(() => page.evaluate(`document.querySelector('${embed} [role=alert]')?.textContent.includes('重新授权飞书')`), 'The embed did not show the new signature result');
  });

  // Run the pinned docComponentSdk script to exercise the vendor's iframe
  // lifecycle. The only HTTP fixtures are the two signature responses.
  it('passes the underlying document of a wiki link to the SDK and destroys it once after pending startup finishes', {
    skip: skipSdk,
  }, async () => {
    await page.s('Page.addScriptToEvaluateOnNewDocument', {
      source: sdkSource!,
    });
    await page.s('Fetch.enable', { patterns: [{ urlPattern: origin + '/api/feishu/embed' }, { urlPattern: origin + '/open-apis/*' }] });
    let signatureId: string, verifyId: string;
    const reply = (id: string, data: object) => page.s('Fetch.fulfillRequest', {
      requestId: id, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
      body: Buffer.from(JSON.stringify(data)).toString('base64'),
    });
    page.on('Fetch.requestPaused', ({ requestId, request }: { requestId: string; request: { url: string } }) => {
      if (request.url === origin + '/api/feishu/embed') signatureId = requestId;
      else verifyId = requestId;
    });
    // Open from the document list after the account state has loaded, so the
    // only cleanup observed below is the user leaving that document.
    await page.evaluate(`history.replaceState({folderDocument:{folderId:${JSON.stringify(visit.folderId)}}}, '')`);
    await page.s('Page.reload', {});
    const link = '[data-folder-project-panel] article a[href="' + wikiUrl + '"]';
    await visible('[data-folder-project-panel] article [role=status]');
    await page.clickEl(link);
    await until(() => !!signatureId, 'The embed did not request a signature');
    await reply(signatureId!, { src: docUrl, auth: { host: origin, appId: 'example', openId: 'alice', url: origin, timestamp: 1, nonceStr: 'test', signature: 'test', jsApiList: ['DocsComponent'] } });
    await until(() => !!verifyId, 'The SDK did not start signature verification');
    assert.equal(await page.evaluate('window.docComponentSdk.options.src'), docUrl);
    assert.equal(await page.evaluate(`document.querySelector('${embed} header a').href`), wikiUrl);
    await page.evaluate('const sdk = window.docComponentSdk; window.resetStates = []; sdk.onReset(() => window.resetStates.push(!!sdk.channel))');
    await page.clickEl(embed + ' header button[aria-label=返回列表]');
    assert.deepEqual(await page.evaluate('window.resetStates'), []);
    await reply(verifyId!, { code: 0, data: {} });
    await until(() => page.evaluate('window.resetStates.length > 0'), 'Detached SDK did not release its iframe');
    assert.deepEqual(await page.evaluate('window.resetStates'), [true]);
  });

  // The SDK writes visibility: visible on its own iframe about 1.6 s after start, whatever its panel is doing.
  it('a document leaves the screen when its panel closes and comes back when it reopens', { skip: skipSdk }, async () => {
    // The SDK rejects document ids shorter than 20 characters.
    await page.s('Page.addScriptToEvaluateOnNewDocument', { source: sdkSource! });
    await page.s('Fetch.enable', { patterns: [{ urlPattern: origin + '/api/feishu/embed' }, { urlPattern: origin + '/open-apis/*' }] });
    page.on('Fetch.requestPaused', ({ requestId, request }: { requestId: string; request: { url: string } }) => {
      const data = request.url === origin + '/api/feishu/embed' ? { src: docUrl + '0'.repeat(20), auth: { host: origin, appId: 'example', openId: 'alice',
        url: origin, timestamp: 1, nonceStr: 'test', signature: 'test', jsApiList: ['DocsComponent'] } } : { code: 0, data: {} };
      void page.s('Fetch.fulfillRequest', { requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(data)).toString('base64') });
    });
    await restoreDocument();
    const frame = embed + ' iframe[name^=docComponent]';
    await until(() => page.evaluate(`document.querySelector('${frame}')?.style.visibility === 'visible'`), 'The SDK did not reveal its iframe');
    const state = () => page.evaluate(`(() => { const f = document.querySelector('${frame}'), r = f.getBoundingClientRect();
      return { shown: getComputedStyle(f).visibility, hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === f }; })()`);
    assert.deepEqual(await state(), { shown: 'visible', hit: true });
    await page.clickEl('[data-session-show] button[aria-label=收起右侧面板]');
    await until(() => page.evaluate('!document.querySelector("[data-docs-shell]")'), 'The panel did not close');
    assert.deepEqual(await state(), { shown: 'hidden', hit: false });
    await page.clickEl('button[aria-label=项目面板]');
    await until(async () => (await state()).hit, 'The document did not come back');
    assert.equal((await state()).shown, 'visible');
  });

  it('a late connection poll cannot undo a completed disconnect', async () => {
    connect();
    await page.s('Network.setCacheDisabled', { cacheDisabled: true });
    await openSettings();
    const disconnect = '[...document.querySelectorAll("button")].find(b => b.textContent === "断开账号")';
    await until(() => page.evaluate(`!!(${disconnect})`), 'Missing disconnect button');
    const release = Promise.withResolvers<void>();
    let held = false;
    function hold(req: IncomingMessage, res: ServerResponse) {
      if (req.url !== '/api/feishu') return;
      h.server.off('request', hold);
      const end = res.end.bind(res);
      res.end = ((...args: Parameters<typeof end>) => {
        held = true;
        void release.promise.then(() => end(...args));
        return res;
      }) as typeof res.end;
    }
    h.server.prependListener('request', hold);
    try {
      await until(() => held, 'No connection poll reached the relay');
      await page.evaluate(`(${disconnect}).click()`);
      await until(() => page.evaluate(`!(${disconnect})`), 'Disconnect was not applied');
      assert.equal(store.connection('alice'), null);
    } finally {
      h.server.off('request', hold);
      release.resolve();
    }
    // Wait until Chromium has completed the older GET and run its promise handlers.
    await until(() => page.evaluate('performance.getEntriesByName(location.origin + "/api/feishu").length >= 3'), 'Missing poll response');
    await page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    assert.equal(await page.evaluate(`!!(${disconnect})`), false);
  });

  it('wiki and docx links to one bound document share a status', async () => {
    await restoreDocument();
    await visible(embed + ' header button[aria-label=返回列表]');
    await page.clickEl(embed + ' header button[aria-label=返回列表]');
    await visible('[data-folder-project-panel] article [role=status]');
    const statuses = await page.evaluate('[...document.querySelectorAll("[data-folder-project-panel] article")].map(row => row.querySelector("[role=status]")?.textContent)');
    assert.deepEqual(statuses, ['冲突 · 开发机离线', '冲突 · 开发机离线']);
  });

  it('mobile reload restores the project document over existing terminals', async () => {
    h.owners.setOwner('laptop-a', 'notes', 'alice');
    await h.machine('laptop-a', [{ sessionId: 'notes', cwd: '/home/alice/project', agent: 'codex' }]);
    await page.evaluate('localStorage.setItem("mobileOpenTerminals", JSON.stringify([{machineId:"laptop-a",sessionId:"notes"}]))');
    await restoreDocument(true);
    await visible('.xterm');
    await visible(embed);
  });

  it('the conflict dialog owns keyboard focus and returns it to Resolve', async () => {
    await openSettings();
    const trigger = '[...document.querySelectorAll("article button")].find(b => b.textContent === "处理冲突")';
    await page.evaluate(`(${trigger}).focus(); (${trigger}).click()`);
    const conflictDialog = 'dialog.feishu-dialog:modal';
    await visible(conflictDialog);
    await page.s('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    assert.equal(await page.evaluate(`!!document.activeElement.closest(${JSON.stringify(conflictDialog)})`), true);
    await page.clickEl(conflictDialog + ' button', '关闭');
    assert.equal(await page.evaluate(`document.activeElement === (${trigger})`), true);
  });

  it('a settings callback displays its result once and preserves other URL parameters', async () => {
    await openSettings();
    assert.ok(await page.evaluate('document.body.textContent.includes("飞书授权已取消")'));
    await page.clickEl('[role=dialog] button', '关闭');
    await page.s('Page.reload', {});
    await visible('button[title]');
    assert.equal(await page.evaluate('location.search'), '?lang=zh');
    assert.equal(await page.evaluate('!!document.querySelector("[role=dialog]")'), false);
  });

  it('the sync error interpolates the block type and keeps the relay code', async () => {
    await openSettings();
    const message = await page.evaluate(`document.querySelector(${JSON.stringify(alert)}).textContent`);
    assert.match(message, /块类型 99/);
    assert.match(message, /sync_block_unsupported/);
  });
});
