// Run with CHROME_PATH pointing at Chromium. Build the UI in the relay's temporary directory.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { serveFrontend } from './helpers/serve-frontend.mts';

const require = createRequire(import.meta.url);
const { launch } = cdp;
const chromePath = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const wikiUrl = 'https://workbox.feishu.cn/wiki/WikiExample';
const docUrl = 'https://workbox.feishu.cn/docx/DocExample';
const embed = '[data-feishu-embed]';
const alert = '[role=dialog] article [role=alert]';
let h: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>;
let chrome: Awaited<ReturnType<typeof launch>>, page: Awaited<ReturnType<typeof chrome.newPage>>;
let store: import('../packages/server/feishu-store.mts').FeishuStore;
let visit: { folderId: string; visit: { documentId: string } };
let origin: string;
const originalFetch = globalThis.fetch;

async function until(predicate: () => Promise<unknown>, description: string) {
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
function connect() {
  store.connect('alice', { access: 'example', refresh: 'example', expiresAt: Date.now() + 7200000, refreshExpiresAt: Date.now() + 14400000 });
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
  before(async () => {
    h = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
    await serveFrontend(h.server, h.dataDir);
    const auth = require('../packages/server/auth.js'), folders = require('../packages/server/session-folders.mts');
    const { FeishuStore } = require('../packages/server/feishu-store.mts'), { FeishuSync } = require('../packages/server/feishu-sync.mts');
    store = new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens'));
    h.relay.feishu = new FeishuSync(h.relay, store, { appId: 'example', appSecret: 'example', domain: 'feishu' });
    folders.init(h.dataDir);
    const folder = folders.createFolder('alice', 'Notes');
    for (const [url, name] of [[docUrl, 'Document'], [wikiUrl, 'Wiki']]) {
      folders.updatePanel('alice', folder.id, { collection: 'documents', action: 'add', url, name }, { name, documentId: 'DocExample' });
    }
    visit = { folderId: folder.id, visit: { documentId: folders.listFolders('alice')[0].panel.documents[0].id } };
    // The local UI and its relay endpoints are under test. Keep requests to Feishu offline.
    globalThis.fetch = (url, init) => {
      if (new URL(String(url)).hostname !== '127.0.0.1') throw new Error('External network disabled');
      return originalFetch(url, init);
    };
    origin = `http://127.0.0.1:${h.port}`;
    chrome = await launch();
  });
  beforeEach(async () => {
    store.disconnect('alice');
    store.save({ id: 'notes', username: 'alice', machineId: 'workbox', root: '/home/alice/project', path: 'notes.md',
      documentId: 'DocExample', url: wikiUrl, baseline: null, status: 'conflict', lastSyncAt: null,
      error: { code: 'sync_block_unsupported', params: { type: 99 }, at: 1 },
      conflict: { local: 'first', remote: 'second', sha256: 'example', revision: 1 } });
    page = await chrome.newPage({ isolated: true });
    await page.s('Network.setBlockedURLs', { urls: ['https://*'] });
    await page.goto(origin);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts.alice)}); localStorage.setItem('hare:locale', 'zh-CN')`);
  });
  afterEach(async () => { await page.close(); });
  after(async () => {
    globalThis.fetch = originalFetch;
    await chrome.close();
    h.relay.feishu!.close();
    await h.stop();
  });

  it('an open document requests a new signature when the account connects elsewhere', async () => {
    await restoreDocument();
    await visible(embed + ' [role=alert] button');
    const signed = new Promise<void>(resolve => {
      function observe(req: IncomingMessage) {
        if (req.url === '/api/feishu/embed') { h.server.off('request', observe); resolve(); }
      }
      h.server.on('request', observe);
    });
    connect();
    await until(async () => Promise.race([signed.then(() => true), delay(80, false)]), 'No new signature request after connecting');
    await until(() => page.evaluate(`!document.querySelector('${embed}').textContent.includes('尚未连接')`), 'Stale connection error');
  });

  it('a late connection poll cannot undo a completed disconnect', async () => {
    connect();
    await page.s('Network.setCacheDisabled', { cacheDisabled: true });
    await openSettings();
    const disconnect = '[...document.querySelectorAll("button")].find(b => b.textContent === "断开账号")';
    await until(() => page.evaluate(`!!(${disconnect})`), 'Missing disconnect button');
    const held = Promise.withResolvers<() => void>();
    function hold(req: IncomingMessage, res: ServerResponse) {
      if (req.url !== '/api/feishu') return;
      h.server.off('request', hold);
      const end = res.end.bind(res);
      res.end = ((...args: Parameters<typeof end>) => { held.resolve(() => end(...args)); return res; }) as typeof res.end;
    }
    h.server.prependListener('request', hold);
    const release = await held.promise;
    try {
      await page.evaluate(`(${disconnect}).click()`);
      await until(() => page.evaluate(`!(${disconnect})`), 'Disconnect was not applied');
      assert.equal(store.connection('alice'), null);
    } finally { release(); }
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
    h.owners.setOwner('workbox', 'notes', 'alice');
    await h.machine('workbox', [{ sessionId: 'notes', cwd: '/home/alice/project', agent: 'codex' }]);
    await page.evaluate('localStorage.setItem("mobileOpenTerminals", JSON.stringify([{machineId:"workbox",sessionId:"notes"}]))');
    await restoreDocument(true);
    await visible('.xterm');
    await visible(embed);
  });

  it('the conflict dialog owns keyboard focus and returns it to Resolve', async () => {
    await openSettings();
    const trigger = '[...document.querySelectorAll("article button")].find(b => b.textContent === "处理冲突")';
    await page.evaluate(`(${trigger}).focus(); (${trigger}).click()`);
    await visible('[aria-modal=true]');
    await page.s('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
    assert.equal(await page.evaluate('!!document.activeElement.closest("[aria-modal=true]")'), true);
    await page.clickEl('[aria-modal=true] button', '关闭');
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
