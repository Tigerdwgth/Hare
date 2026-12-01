import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { startAnnotationDemo } from '../../../tests/helpers/annotation-demo.mts';
import cdp from './cdp.js';
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
async function until(page: Page, expr: string) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (await page.evaluate(expr)) return;
    await cdp.sleep(50);
  }
  throw new Error(
    'Browser did not reach ' +
      expr +
      ' ' +
      JSON.stringify(
        page.logs.map((x: any) => x.type + ': ' + x.text.replace(/\/preview\/[^/]+/g, '/preview/[grant]')).slice(-8),
      ) +
      '\n' +
      (await page.evaluate('document.body.innerText.slice(-2000)')),
  );
}
async function enter(page: Page, selector: string, value: string) {
  await page.evaluate(`document.querySelector(${JSON.stringify(selector)}).focus()`);
  await page.s('Input.insertText', { text: value });
}
async function main() {
  const [out, dist] = process.argv.slice(2).map((s) => path.resolve(s));
  fs.mkdirSync(out, { recursive: true });
  const d = await startAnnotationDemo();
  try {
    const { h } = d,
      base = `http://127.0.0.1:${h.port}`;
    const added = await h.request('POST', `/api/project-folders/${d.folder.id}/items`, {
      token:h.jwts.alice, body:{collection:'documents', action:'add', name:'Release plan', url:'https://workbox.feishu.cn/docx/ABC'},
    });
    assert.equal(added.status,200);
    const express = createRequire(new URL('../../../packages/server/package.json', import.meta.url))('express');
    const app = express();
    app.get('/m', (_req: unknown, res: any) => res.sendFile(path.join(dist, 'mobile.html')));
    app.use(express.static(dist));
    const relay = h.server.listeners('request')[0];
    app.use(relay);
    h.server.removeAllListeners('request');
    h.server.on('request', app);
    const browser = await cdp.launch();
    try {
      const desktop = await browser.newPage({ width: 1360, height: 900, scale: 1 });
      const mobile = await browser.newPage({ width: 390, height: 844, scale: 1, mobile: true, isolated: true });
      for (const [page, route] of [
        [desktop, '/'],
        [mobile, '/m'],
      ] as const) {
        await page.goto(base + '/favicon-32.png', 0);
        await page.evaluate(
          `localStorage.setItem('token',${JSON.stringify(h.jwts.alice)});localStorage.setItem('theme','dark');localStorage.setItem('viewMode','terminal');1`,
        );
        await page.goto(base + route, 200);
        if (await page.evaluate('!!document.querySelector(\'[data-testid="first-run-language"]\')'))
          await page.clickEl('[data-testid="first-run-language"] button[data-locale="zh-CN"]');
      }
      await desktop.clickEl('.folder-row[aria-label="文件夹 Release notes"] button[aria-label="项目面板"]');
      await mobile.clickEl('button[aria-label="文件夹操作 Release notes"]');
      await mobile.clickEl('button', '项目面板');
      for (const page of [desktop, mobile]) await page.waitForEl('[data-folder-project-panel] article');
      const rows = () => desktop.evaluate("Array.from(document.querySelectorAll('[data-folder-project-panel] article')).map(el=>el.querySelector('a,button').textContent)");
      const before = await rows();
      assert.deepEqual(before,['review.md','status.html','Release plan']);
      await desktop.shot(path.join(out, 'desktop-panel.png'));
      await desktop.clickEl('[data-folder-project-panel] article a', 'Release plan');
      await until(desktop, "document.querySelector('[data-feishu-embed] [role=alert]')?.textContent.includes('relay 尚未配置飞书应用')");
      assert.equal(await desktop.evaluate("document.querySelector('.folder-doc-viewer') === null"),true);
      await desktop.shot(path.join(out,'desktop-feishu.png'));
      await desktop.clickEl('[data-feishu-embed] button[aria-label="返回列表"]');
      assert.deepEqual(await rows(),before);
      for (const page of [desktop, mobile]) {
        await page.clickEl('[data-folder-project-panel] article button', 'review.md');
        await until(page, "!!document.querySelector('.md-body p')");
      }
      fs.appendFileSync(d.md, '\n[Status](status.html) · [Release plan](https://workbox.feishu.cn/docx/ABC)\n');
      await until(desktop, "!!document.querySelector('.md-body a[data-doc-link]')");
      const header = '.folder-document-header';
      await desktop.clickEl('.md-body a', 'Status');
      await until(desktop, "!!document.querySelector('iframe[data-site-frame]')");
      await desktop.clickEl(header + ' button[aria-label="返回"]');
      await until(desktop, "!!document.querySelector('.md-body a[data-doc-link]')");
      await desktop.clickEl('.md-body a', 'Release plan');
      await until(desktop, "!!document.querySelector('[data-feishu-embed] [role=alert]')");
      assert.equal(await desktop.evaluate("document.querySelector('.folder-document-header a').href"), 'https://workbox.feishu.cn/docx/ABC');
      assert.ok(await desktop.evaluate("document.querySelector('.folder-document-header button[aria-label=前进]').disabled"));
      await desktop.clickEl(header + ' button[aria-label="返回"]');
      await until(desktop, "!!document.querySelector('.md-body p')");
      const select = async () =>
        desktop.evaluate(
          `(()=>{const n=document.querySelector('.md-body p').firstChild,r=document.createRange();r.setStart(n,21);r.setEnd(n,38);document.getSelection().removeAllRanges();document.getSelection().addRange(r);})()`,
        );
      async function comment(page: Page, text: string) {
        await until(page, "!!document.querySelector('.annotation-float')");
        await page.clickEl('.annotation-float');
        await enter(page, '.annotation-list textarea[aria-label="批注"]', text);
        await page.clickEl('.annotation-list form button', '添加');
        await until(page, `document.querySelector('.annotation-comment p')?.textContent===${JSON.stringify(text)}`);
      }
      await select();
      await comment(desktop, 'Please confirm the checklist owner.');
      await until(
        mobile,
        "document.querySelector('.annotation-comment p')?.textContent==='Please confirm the checklist owner.'",
      );
      const thread = h.relay.localDocs.store.list('workbox', d.md)[0];
      await d.call([
        'reply',
        '--machine',
        'workbox',
        '--path',
        d.md,
        '--thread',
        thread.id,
        '-m',
        'The release owner is listed in the notes.',
      ]);
      for (const page of [desktop, mobile])
        await until(
          page,
          "document.querySelector('.annotation-list [data-harness=codex]') && document.querySelector('.annotation-list').textContent.includes('The release owner')",
        );
      await desktop.clickEl('[data-folder-project-panel] header button[aria-label="展开"]');
      await desktop.shot(path.join(out, 'desktop-expanded.png'));
      await mobile.shot(path.join(out, 'mobile.png'));
      await mobile.clickEl('.annotation-list button', '交给 agent');
      await until(mobile, "document.querySelector('.annotation-list [role=status]')?.textContent==='已发送到会话'");
      await enter(mobile, '.annotation-list textarea', 'Confirmed for Friday.');
      await mobile.clickEl('.annotation-list form button', '回复');
      await until(desktop, "document.querySelector('.annotation-list').textContent.includes('Confirmed for Friday.')");
      await desktop.clickEl('.annotation-list button', '标记已解决');
      await until(mobile, "document.querySelector('.annotation-list').textContent.includes('重新打开')");
      await mobile.clickEl('.annotation-list button', '重新打开');
      fs.writeFileSync(
        d.md,
        '# Release notes\n\nNew introduction.\n\nThe team reviews the release checklist before Friday.\n',
      );
      await until(
        desktop,
        "document.querySelector('.md-body').textContent.includes('New introduction') && CSS.highlights.get('hare-annotations')?.size===1",
      );
      fs.writeFileSync(d.md, '# Release notes\n\nThe owner confirmed Friday.\n');
      await until(desktop, "document.querySelector('.annotation-list').textContent.includes('原文已变化')");
      await desktop.clickEl('.folder-doc-viewer button[aria-label="返回列表"]');
      assert.deepEqual(await rows(),before);
      await mobile.clickEl('.folder-doc-viewer button[aria-label="返回列表"]');
      await mobile.clickEl('[data-folder-project-panel] article button', 'status.html');
      await until(mobile,"!!document.querySelector('iframe[data-site-frame]')");
      // Observe the real sandbox handshake before sending pointer input to the new document.
      await desktop.evaluate(`window.addEventListener('message', function ready(event) {
        const frame = document.querySelector('iframe[data-site-frame]');
        if (frame && event.source === frame.contentWindow && event.data?.source === 'hare-annotations') {
          window.removeEventListener('message', ready);
          frame.dataset.demoReady = 'true';
        }
      })`);
      await desktop.clickEl('[data-folder-project-panel] article button', 'status.html');
      await until(desktop, "!!document.querySelector('iframe[data-site-frame]')");
      await until(desktop, "!!document.querySelector('iframe[data-demo-ready]')");
      await desktop.s('Page.bringToFront');
      await desktop.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      // Select inside the opaque frame with real pointer events. The parent cannot read its DOM.
      const rect = await desktop.evaluate(
        "(()=>{const r=document.querySelector('iframe[data-site-frame]').getBoundingClientRect();return {x:r.x+58,y:r.y+42};})()",
      );
      await desktop.s('Input.dispatchMouseEvent', { type:'mouseMoved', ...rect });
      for (const clickCount of [1,2]) {
        await desktop.s('Input.dispatchMouseEvent', { type: 'mousePressed', ...rect, button: 'left', clickCount });
        await desktop.s('Input.dispatchMouseEvent', { type: 'mouseReleased', ...rect, button: 'left', clickCount });
      }
      await comment(desktop, 'Keep this dashboard up to date.');
      assert.ok(h.relay.localDocs.store.list('workbox', d.html)[0].quote.exact.trim());
      await until(mobile,"document.querySelector('.annotation-comment p')?.textContent==='Keep this dashboard up to date.'");
      await desktop.shot(path.join(out, 'html-annotation.png'));
      const fullPage = await browser.newPage();
      try {
        const url = await desktop.evaluate("document.querySelector('.folder-doc-viewer a[target=_blank]').href");
        await fullPage.goto(url);
        await until(fullPage,"!!document.querySelector('main .annotation-comment p')");
      } finally { await fullPage.close(); }
      assert.ok(!(await mobile.evaluate('document.documentElement.scrollWidth>innerWidth')));
      console.log(
        'Verified Markdown and sandboxed HTML selection, live human and CLI replies, mobile assignment, resolve/reopen and relocation.',
      );
    } finally {
      await browser.close();
    }
  } finally {
    await d.close();
  }
}
void main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
