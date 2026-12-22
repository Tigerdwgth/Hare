import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { serveFrontend } from './helpers/serve-frontend.mts';
import { startAnnotationDemo } from './helpers/annotation-demo.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const panelButton = '.folder-row[aria-label="文件夹 Release notes"] button[aria-label="项目面板"]';
const itemButton = '[data-folder-project-panel] article button';

async function until(page: Page, condition: string) {
  const deadline = Date.now() + 15000;
  while (!(await page.evaluate(`Boolean(${condition})`))) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${condition}`);
    await cdp.sleep(30);
  }
}

describe('folder documents in Chromium', { skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, () => {
  let demo: Awaited<ReturnType<typeof startAnnotationDemo>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>;
  let origin: string;
  const cleanup = new FixtureCleanup();
  after(() => cleanup.close());
  before(async () => {
    demo = await startAnnotationDemo();
    cleanup.defer(() => demo.close());
    const auth = createRequire(import.meta.url)('../packages/server/auth.js');
    const { FeishuSync } = await import('../packages/server/feishu-sync.mts');
    const { FeishuStore } = await import('../packages/server/feishu-store.mts');
    const store = new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens'));
    const sync = new FeishuSync(demo.h.relay, store, { appId: 'example', appSecret: 'example', domain: 'feishu' });
    demo.h.relay.feishu = sync;
    cleanup.defer(() => sync.close());
    execFileSync('git', ['init', '-q', demo.project]);
    fs.mkdirSync(path.join(demo.project, 'docs'));
    const entry = path.join(demo.project, 'docs', 'index.md');
    fs.writeFileSync(entry, '[Root](/guide.md)\n\n[Chapter](../guide.md#deep)\n\n[MDX](notes.mdx)\n\n[Status](../status.html?tab=release&id=3#details)');
    assert.equal((await demo.add(entry)).status, 200);
    fs.writeFileSync(path.join(demo.project, 'guide.md'), '# Guide\n\n' + 'Paragraph\n\n'.repeat(90) + '## Deep\n');
    fs.writeFileSync(path.join(demo.project, 'docs', 'notes.mdx'), '# Notes');
    await serveFrontend(demo.h.server, demo.dir);
    origin = `http://127.0.0.1:${demo.h.port}`;
    browser = await cdp.launch();
    cleanup.defer(() => browser.close());
  });
  async function openDashboard(t: TestContext) {
    const page = await browser.newPage({ width: 1300, height: 800, scale: 1, signal: t.signal });
    t.after(() => page.close());
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(demo.h.jwts.alice)}); localStorage.setItem('viewMode','terminal')`);
    await page.goto(origin, 0);
    const language = '[data-testid=first-run-language] [data-locale=zh-CN]';
    await until(page, `document.querySelector(${JSON.stringify(language)}) || document.querySelector(${JSON.stringify(panelButton)})`);
    if (await page.evaluate(`!!document.querySelector(${JSON.stringify(language)})`)) await page.clickEl(language);
    await until(page, `!!document.querySelector(${JSON.stringify(panelButton)})`);
    return page;
  }
  async function openDocument(t: TestContext, name: string) {
    const page = await openDashboard(t);
    await page.clickEl(panelButton);
    await until(page, `[...document.querySelectorAll(${JSON.stringify(itemButton)})].some(b => b.textContent === ${JSON.stringify(name)})`);
    await page.clickEl(itemButton, name);
    return page;
  }
  async function refresh(page: Page) {
    if (await page.evaluate("document.querySelector('.folder-document-more')?.offsetParent != null"))
      await page.clickEl('.folder-document-more');
    await page.clickEl('.folder-doc-viewer button', '刷新');
  }
  async function openSidebarPage(t: TestContext, width: number, mobile: boolean) {
    const page = await browser.newPage({ width, height: 800, mobile, isolated: true, signal: t.signal });
    t.after(() => page.close());
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(demo.h.jwts.alice)});
      localStorage.setItem('hare:locale', 'zh-CN'); localStorage.setItem('sidebar-width','210');
      localStorage.setItem('sidebar-collapsed','false')`);
    await page.goto(origin, 0);
    await page.waitForEl('.folder-row .folder-name');
    return page;
  }
  it('keeps the compact folder name focusable and its actions keyboard reachable', async t => {
    const page = await openSidebarPage(t, 1200, false);
    const name = '.sidebar-compact .folder-name';
    assert.equal(await page.evaluate(`document.querySelector('${name}').getBoundingClientRect().width > 0`), true);
    await page.evaluate(`document.querySelector('${name}').focus()`);
    await page.s('Input.dispatchKeyEvent', {type:'keyDown', key:'Tab', code:'Tab', windowsVirtualKeyCode:9});
    await page.s('Input.dispatchKeyEvent', {type:'keyUp', key:'Tab', code:'Tab', windowsVirtualKeyCode:9});
    assert.equal(await page.evaluate("document.activeElement.matches('.folder-launch')"), true);
  });
  it('preserves desktop sidebar preferences when swiping the narrow dashboard drawer', async t => {
    const page = await openSidebarPage(t, 390, true);
    await page.evaluate("document.querySelector('button[aria-label=\"打开侧栏\"]').click()");
    await until(page, "document.querySelector('.workspace-sidebar').getBoundingClientRect().left === 0");
    const x = await page.evaluate("document.querySelector('.workspace-sidebar').getBoundingClientRect().right - 8");
    for (const [type, points] of [['touchStart', [{x, y:400}]], ['touchMove', [{x:100, y:400}]], ['touchEnd', []]]) {
      await page.s('Input.dispatchTouchEvent', {type, touchPoints:points});
    }
    assert.deepEqual(await page.evaluate("['sidebar-width','sidebar-collapsed'].map(k => localStorage.getItem(k))"), ['210', 'false']);
  });
  it('opens repository-root links from a nested Markdown file', async t => {
    const page = await openDocument(t, 'index.md');
    await until(page, "!!document.querySelector('.md-body a')");
    await page.clickEl('.md-body a', 'Root');
    await until(page, "document.querySelector('.md-body h1') || document.querySelector('[data-doc-viewer] [role=alert]')");
    assert.equal(await page.evaluate("document.querySelector('.md-body h1')?.textContent"), 'Guide');
  });
  it('closes the directory launch menu on a second pointer click on its trigger', async t => {
    const page = await openDashboard(t);
    await page.clickEl('.tab-btn', '目录');
    const selector = 'div:has(> .path-input) > div > button.dir-launch';
    await until(page, `document.querySelector('${selector}')`);
    await page.evaluate(`document.querySelector('${selector}').scrollIntoView({ block: 'nearest' })`);
    await page.clickEl(selector);
    await until(page, `document.querySelector('${selector}[aria-expanded=true]')`);
    await page.evaluate(`(() => {
      const button = document.querySelector('${selector}');
      button.addEventListener('pointermove', () => { window.overLaunch = true; }, { once: true });
      button.addEventListener('pointerdown', () => { window.pressedLaunch = true; }, { once: true });
    })()`);
    // 上方的内容晚到、把这一行往下挤：菜单跟着走，不会盖住按钮
    await page.evaluate(`document.querySelector('.path-input').parentElement.before(Object.assign(document.createElement('div'), { style: 'height:30px;flex:none' }))`);
    // 页面刚打开、第一帧还没画出来时 Chrome 会丢掉鼠标事件：先移过去，按钮收到了再点
    let x = 0, y = 0;
    for (const deadline = Date.now() + 15000; !(await page.evaluate('window.overLaunch'));) {
      assert.ok(Date.now() < deadline, 'the launch trigger never received the pointer');
      ({ x, y } = await page.evaluate(`(() => {
        const box = document.querySelector('${selector}').getBoundingClientRect();
        return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      })()`));
      await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp.sleep(30);
    }
    for (const type of ['mousePressed', 'mouseReleased'])
      await page.s('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
    assert.equal(await page.evaluate('window.pressedLaunch'), true, 'pointer landed on the launch trigger');
    assert.equal(await page.evaluate(`document.querySelector('${selector}').getAttribute('aria-expanded')`), 'false');
  });
  it('preserves the query when opening an HTML report from Markdown', async t => {
    const page = await openDocument(t, 'index.md');
    await until(page, "document.querySelector('.md-body a')");
    await page.clickEl('.md-body a', 'Status');
    await until(page, "document.querySelector('iframe[data-site-frame]')?.src.includes('status.html')");
    const url = new URL(await page.evaluate("document.querySelector('iframe[data-site-frame]').src"));
    assert.deepEqual([url.search, url.hash], ['?tab=release&id=3', '#details']);
    const standalone = await browser.newPage({ signal: t.signal });
    t.after(() => standalone.close());
    await standalone.goto(await page.evaluate("document.querySelector('.folder-document-header a[target=_blank]').href"), 0);
    await until(standalone, "document.querySelector('iframe[data-site-frame]')?.src.includes('status.html')");
    const reopened = new URL(await standalone.evaluate("document.querySelector('iframe[data-site-frame]').src"));
    assert.deepEqual([reopened.search, reopened.hash], [url.search, url.hash]);
  });
  it('exposes query and fragment to single-file report scripts before they run', async t => {
    const machine = demo.h.relay.machines.get('workbox');
    const capabilities = machine.capabilities;
    const original = fs.readFileSync(demo.html);
    try {
      machine.capabilities = capabilities.filter((c: string) => c !== 'site/1');
      fs.appendFileSync(demo.html, '<script>parent.postMessage({reportLocation:[location.search,location.hash,new URL("relative.css",document.baseURI).href]},"*")</script>');
      const page = await openDocument(t, 'index.md');
      await until(page, "document.querySelector('.md-body a')");
      await page.evaluate("window.addEventListener('message', e => { if (e.data?.reportLocation) window.reportLocation = e.data.reportLocation; })");
      await page.clickEl('.md-body a', 'Status');
      await until(page, 'window.reportLocation');
      assert.deepEqual(await page.evaluate('window.reportLocation'), ['?tab=release&id=3', '#details', origin + '/relative.css']);
      assert.equal(await page.evaluate("document.querySelector('iframe[srcdoc]').sandbox.value"), 'allow-scripts');
    } finally {
      machine.capabilities = capabilities;
      fs.writeFileSync(demo.html, original);
    }
  });
  it('reads linked MDX without opening the annotation editor', async t => {
    const page = await openDocument(t, 'index.md');
    await until(page, "!!document.querySelector('.md-body a')");
    await page.clickEl('.md-body a', 'MDX');
    await until(page, "document.querySelector('.md-body h1')?.textContent === 'Notes'");
    assert.equal(await page.evaluate("!!document.querySelector('.annotation-list')"), false);
  });
  it('opens the selected Markdown chapter in a new tab', async t => {
    const page = await openDocument(t, 'index.md');
    await until(page, "!!document.querySelector('.md-body a')");
    await page.clickEl('.md-body a', 'Chapter');
    const position = "document.querySelector('[data-doc-scroll]')?.scrollTop";
    await until(page, position + ' > 0');
    const standalone = await browser.newPage({ signal: t.signal });
    t.after(() => standalone.close());
    await standalone.goto(await page.evaluate("document.querySelector('.folder-document-header a[target=_blank]').href"), 0);
    await until(standalone, "!!document.querySelector('#doc-deep')");
    assert.ok(await standalone.evaluate(position + ' > 0'), 'new tab scrolled to Deep');
  });
  for (const route of ['/', '/m']) {
    it(`shows Feishu sync in a standalone document on ${route}`, async t => {
      const dashboard = await openDocument(t, 'index.md');
      const syncButton = "[...document.querySelectorAll('.folder-doc-viewer button')].some(b => b.textContent.includes('飞书同步'))";
      await until(dashboard, syncButton);
      const target = new URL(await dashboard.evaluate("document.querySelector('.folder-document-header a[target=_blank]').href"));
      target.pathname = route;
      const standalone = await browser.newPage({ signal: t.signal });
      t.after(() => standalone.close());
      await standalone.goto(target.href, 0);
      await until(standalone, "document.querySelector('.md-body a')");
      await until(standalone, syncButton);
    });
  }
  it('preserves query and Unicode fragment across HTML page navigation', async t => {
    const original = fs.readFileSync(demo.html);
    try {
      fs.appendFileSync(demo.html, '<a id="next" href="details.html?tab=release#章节">Next</a><script>onload=()=>document.querySelector("#next").click()</script>');
      fs.writeFileSync(path.join(demo.project, 'details.html'), '<!doctype html><h1 id="章节">Details</h1>');
      const page = await openDocument(t, 'status.html');
      await until(page, "document.querySelector('iframe[data-site-frame]')?.src.includes('details.html')");
      const url = new URL(await page.evaluate("document.querySelector('iframe[data-site-frame]').src"));
      assert.deepEqual([url.search, decodeURIComponent(url.hash)], ['?tab=release', '#章节']);
    } finally { fs.writeFileSync(demo.html, original); }
  });
  it('reacquires the preview on refresh after HTML is restored', async t => {
    const original = fs.readFileSync(demo.html);
    fs.unlinkSync(demo.html);
    let page: Page;
    try {
      page = await openDocument(t, 'status.html');
      await until(page, "!!document.querySelector('[data-doc-viewer] [role=alert]')");
    } finally { fs.writeFileSync(demo.html, original); }
    await refresh(page);
    await until(page, "!!document.querySelector('iframe[data-site-frame]')");
    assert.equal(await page.evaluate("!!document.querySelector('[data-doc-viewer] [role=alert]')"), false);
  });
  it('subscribes to existing annotations on refresh after Markdown is restored', async t => {
    const ws = await demo.h.browser('alice');
    try {
      const created = await ws.req('doc_annotation', { machineId: 'workbox', path: demo.md, action: 'create',
        quote: { exact: 'The team', start: 0, prefix: '', suffix: ' reviews' }, text: 'Check the release' }, ['doc_annotation_result']);
      assert.equal(created.ok, true);
    } finally { ws.close(); }
    const original = fs.readFileSync(demo.md);
    fs.unlinkSync(demo.md);
    let page: Page;
    try {
      page = await openDocument(t, 'review.md');
      await until(page, "document.querySelector('[data-doc-viewer] [role=alert]') && document.querySelector('.annotation-list [role=alert]')");
    } finally { fs.writeFileSync(demo.md, original); }
    await refresh(page);
    await until(page, "!!document.querySelector('.md-body h1')");
    await until(page, "document.querySelector('.annotation-comment p')?.textContent === 'Check the release'");
    assert.equal(await page.evaluate("!!document.querySelector('.annotation-list [role=alert]')"), false);
  });
});
