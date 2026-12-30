import assert from 'node:assert/strict';
import { createHash, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeCert } from '../packages/server/tests/helpers/local-https.mts';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { buildFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hostname = 'relay.example.com';
const documentUrl = 'https://workbox.feishu.cn/docx/DocExample';
const followedUrl = 'https://workbox.feishu.cn/wiki/WikiExample';
const larkUrl = 'https://workbox.larksuite.com/wiki/WikiExample';
const error = '[data-feishu-embed] [role=alert]';
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;

async function logIn(page: Page) {
  const language = 'button[data-locale="zh-CN"]';
  await page.waitForEl(language);
  await page.clickEl(language);
  // 另一种语言的词条要先下载，切过去之后登录表单才出现
  await page.waitForEl('input[name="username"]');
  for (const [name, text] of [['username', 'alice'], ['password', 'password']]) {
    await page.evaluate(`document.querySelector('input[name="${name}"]').focus()`);
    await page.s('Input.insertText', { text });
  }
  await page.clickEl('button[type=submit]');
}

describe('Feishu secure context in Chromium', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  let relay: Awaited<ReturnType<typeof taskRelay.startRelay>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>;
  let serve: Awaited<ReturnType<typeof buildFrontend>>;
  let httpsOrigin: string, folderId: string, documentId: string;
  const suite = new FixtureCleanup();
  after(() => suite.close());

  before(async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'hare-panel-'));
    suite.defer(() => rmSync(home, { recursive: true, force: true }));
    process.env.HOME = home;
    process.env.HARE_HOME = path.join(home, '.hare');
    delete process.env.HARE_PUBLIC_HTTPS_ORIGIN;
    relay = await taskRelay.startRelay({ users: [['alice', 'password']], machines: [] });
    suite.defer(() => relay.stop());
    serve = await buildFrontend(relay.dataDir);
    const folders = await import('../packages/server/session-folders.mts');
    folders.init(relay.dataDir);
    const folder = folders.createFolder('alice', 'Notes');
    assert.ok(folder);
    folderId = folder.id;
    folders.updatePanel('alice', folderId, { collection: 'documents', action: 'add', url: documentUrl, name: 'Document' });
    documentId = folders.listFolders('alice')[0].panel.documents[0].id;
    folders.updatePanel('alice', folderId, { collection: 'documents', action: 'add', url: larkUrl, name: 'Lark' });

    // Both listeners serve the same relay and the same project. Only the transport changes.
    const cert = makeCert([hostname]);
    const secure = createServer(cert, (req, res) => relay.server.emit('request', req, res));
    secure.on('upgrade', (req, socket, head) => relay.server.emit('upgrade', req, socket, head));
    await once(secure.listen(0, '127.0.0.1'), 'listening');
    suite.defer(() => secure[Symbol.asyncDispose]());
    httpsOrigin = `https://${hostname}:${(secure.address() as AddressInfo).port}`;
    const spki = new X509Certificate(cert.cert).publicKey.export({ type: 'spki', format: 'der' });
    browser = await cdp.launch(['--no-proxy-server', `--host-resolver-rules=MAP ${hostname} 127.0.0.1`,
      `--ignore-certificate-errors-spki-list=${createHash('sha256').update(spki).digest('base64')}`]);
    suite.defer(() => browser.close());
  });

  for (const configured of [false, true]) {
    const name = configured ? 'HTTPS link restores the same project and followed wiki after login and requests a signature'
      : 'HTTP without a configured HTTPS address shows the reason and only the direct Feishu link';
    it(name, async t => {
      if (configured) process.env.HARE_PUBLIC_HTTPS_ORIGIN = httpsOrigin;
      else delete process.env.HARE_PUBLIC_HTTPS_ORIGIN;
      await relay.restart();
      serve(relay.server);
      const page = await browser.newPage({ isolated: true, signal: t.signal });
      t.after(() => page.close());
      const httpOrigin = `http://${hostname}:${relay.port}`;
      const requests: string[] = [];
      page.on('Network.requestWillBeSent', ({ request }: { request: { url: string } }) => {
        const url = new URL(request.url);
        if (url.pathname === '/api/feishu/embed' || /(^|\.)(feishucdn\.com|feishu\.cn)$/.test(url.hostname)) requests.push(url.href);
      });
      const pathname = configured ? '/m' : '/';
      await page.goto(httpOrigin + pathname + '?view=notes#section', 0);
      assert.deepEqual(await page.evaluate('[window.isSecureContext, typeof crypto.subtle]'), [false, 'undefined']);
      const visit = { folderId, visit: { documentId, url: followedUrl } };
      await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(relay.jwts.alice)});
        localStorage.setItem('hare:locale', 'zh-CN'); history.replaceState({folderDocument:${JSON.stringify(visit)}}, '')`);
      await page.s('Page.reload', {});
      await page.waitForEl(error);
      const reason = await page.evaluate(`document.querySelector('${error}').textContent`);
      assert.match(reason, /HTTPS/i);
      assert.match(reason, /Web Crypto/i);
      const links: { href: string; label: string }[] = await page.evaluate(
        `[...document.querySelectorAll('${error} a')].map(a => ({ href: a.href, label: a.textContent }))`);
      assert.ok(links.some(a => a.label === '打开飞书文档' && a.href === followedUrl));
      assert.equal(requests.length, 0, requests.join('\n'));
      assert.equal(await page.evaluate('document.querySelectorAll("[data-feishu-embed] iframe").length'), 0);
      if (!configured) {
        assert.equal(links.length, 1);
        await page.clickEl('[data-feishu-embed] header button[aria-label="返回列表"]');
        await page.clickEl(`[data-folder-project-panel] article a[href="${larkUrl}"]`);
        await page.waitForEl(error);
        assert.match(await page.evaluate(`document.querySelector('${error}').textContent`), /请在 Lark 中打开/);
        return;
      }

      const link = links.find(a => a.label === '改用 HTTPS 打开');
      assert.ok(link);
      const target = new URL(link.href);
      assert.equal(target.origin, httpsOrigin);
      assert.equal(target.pathname, pathname);
      assert.equal(target.searchParams.get('view'), 'notes');
      assert.equal(target.hash, '#section');
      // A fresh origin must sign in again. It has no HTTP session storage or history.state.
      await page.goto(link.href, 0);
      assert.deepEqual(await page.evaluate('[window.isSecureContext, typeof crypto.subtle]'), [true, 'object']);
      await logIn(page);
      await page.waitForEl(error);
      const setupMessage = await page.evaluate(`document.querySelector('${error}').textContent`);
      assert.match(setupMessage, /飞书未接入，可直接在飞书中打开/);
      assert.match(setupMessage, /HARE_FEISHU_APP_ID/);
      assert.ok(requests.includes(httpsOrigin + '/api/feishu/embed'));
      assert.equal(await page.evaluate(`document.querySelector('[data-feishu-embed] header a').href`), followedUrl);
      assert.deepEqual(await page.evaluate('(({ folderId, visit }) => ({ folderId, visit }))(history.state.folderDocument)'), visit);
    });
  }

  const access = process.env.HARE_FEISHU_TEST_USER_TOKEN;
  const liveDocument = process.env.HARE_FEISHU_TEST_WIKI_URL;
  it('a signed HTTPS embed loads the official SDK and starts Feishu signature verification', {
    skip: !(access && liveDocument && process.env.HARE_FEISHU_APP_ID && process.env.HARE_FEISHU_APP_SECRET)
      && 'An authorized Feishu test account, app and wiki URL are required',
  }, async t => {
    await relay.restart();
    serve(relay.server);
    await relay.relay.initFeishu();
    const sync = relay.relay.feishu;
    assert.ok(sync);
    t.after(() => sync.close());
    sync.store.connect('alice', { access: access!, expiresAt: Date.now() + 3600000, refresh: '', refreshExpiresAt: 0 });
    const page = await browser.newPage({ isolated: true, signal: t.signal });
    t.after(() => page.close());
    let scriptLoaded = false, verifying = false;
    page.on('Network.responseReceived', ({ response }: { response: { url: string; status: number } }) => {
      if (new URL(response.url).pathname.startsWith('/obj/feishu-static/docComponentSdk/') && response.status === 200) scriptLoaded = true;
    });
    page.on('Network.requestWillBeSent', ({ request }: { request: { url: string } }) => {
      if (new URL(request.url).pathname === '/open-apis/h5-jssdk/signature/verify') verifying = true;
    });
    const selection = new URLSearchParams({ panelFolder: folderId, panelDocument: documentId, panelDocumentUrl: liveDocument! });
    await page.goto(httpsOrigin + '/?' + selection, 0);
    await logIn(page);
    await taskRelay.waitFor(() => scriptLoaded && verifying, 'Official SDK download and signature verification', 30000);
  });
});
