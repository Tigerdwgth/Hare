// 在真浏览器里读长文（真 relay + 真 daemon）：屏幕外的段不排版（content-visibility），这些只有真排版才验得出来 ——
// 跳到锚点要落准、文件在上面插了内容时正在看的地方不动、退回来接着看、全选复制不缺内容。
import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { serveFrontend } from './helpers/serve-frontend.mts';
import { startAnnotationDemo } from './helpers/annotation-demo.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';

type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;
const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SECTIONS = 160;
const long = '# Long\n\n[Next](next.md)\n\n' + Array.from({ length: SECTIONS }, (_, i) =>
  `## Part ${i + 1}\n\nPart ${i + 1} opens here. ${'Some words that wrap over a few lines. '.repeat(i % 7 + 2)}\n\n`
  + (i % 3 ? '' : '```js\n' + 'const value = 1;\n'.repeat(12) + '```\n\n')
  + (i % 5 ? '' : '| a | b |\n|---|---|\n' + '| 1 | 2 |\n'.repeat(8) + '\n')).join('');

async function until(page: Page, condition: string) {
  const deadline = Date.now() + 15000;
  while (!(await page.evaluate(`Boolean(${condition})`))) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${condition}`);
    await cdp.sleep(30);
  }
}
const active = (sel: string) => `document.querySelector('.docs-panel[data-active=true] .doc-tab-panel[data-active=true] ${sel}')`;
const heading = (text: string) => `[...(${active('.md-body')}?.querySelectorAll('h2') ?? [])].find(h => h.textContent === ${JSON.stringify(text)})`;
/** 标题离滚动框顶端多远。 */
const offset = (page: Page, text: string) => page.evaluate(
  `${heading(text)}.getBoundingClientRect().top - ${active('[data-doc-scroll]')}.getBoundingClientRect().top`) as Promise<number>;

describe('reading long documents in Chromium', { skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, () => {
  let demo: Awaited<ReturnType<typeof startAnnotationDemo>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>;
  let origin: string, file: string;
  const cleanup = new FixtureCleanup();
  after(() => cleanup.close());
  before(async () => {
    demo = await startAnnotationDemo();
    cleanup.defer(() => demo.close());
    execFileSync('git', ['init', '-q', demo.project]);
    file = path.join(demo.project, 'long.md');
    fs.writeFileSync(file, long);
    fs.writeFileSync(path.join(demo.project, 'next.md'), '# Next\n\n[Far](long.md#part-120)\n');
    fs.writeFileSync(path.join(demo.project, 'notes.md'), '# Notes\n\nSee [the plan](docs/plan.md).\n\n' + Array.from({ length: 6 }, (_, i) => `Remark number ${i + 1} goes here.\n`).join('\n'));
    await serveFrontend(demo.h.server, demo.dir);
    origin = `http://127.0.0.1:${demo.h.port}`;
    browser = await cdp.launch();
    cleanup.defer(() => browser.close());
  });
  async function open(t: TestContext, name: string) {
    const page = await browser.newPage({ width: 1400, height: 800, scale: 1, isolated: true, signal: t.signal });
    t.after(() => page.close());
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: demo.h.jwts.alice, 'hare:locale': 'zh-CN', viewMode: 'terminal' })})`);
    await page.goto(`${origin}/?open=${encodeURIComponent('workbox::review')}`, 0);
    await until(page, "document.title.includes('review') && document.querySelector('.xterm-rows')");
    await page.clickEl('button', '文档');
    await until(page, active(`[data-doc-path="${name}"]`));
    await page.clickEl(`[data-doc-path="${name}"]`);
    await until(page, active('.md-body h1'));
    return page;
  }

  it('lands exactly on an anchor far below, and returns to where the reader was', async t => {
    const page = await open(t, 'next.md');
    await page.clickEl('.md-body a', 'Far');
    await until(page, heading('Part 120'));
    await cdp.sleep(800);
    assert.ok(Math.abs(await offset(page, 'Part 120')) < 2, `Part 120 is ${await offset(page, 'Part 120')}px from the top`);

    // 看到中间，点开头的链接离开再退回来
    await page.evaluate(`${active('[data-doc-scroll]')}.scrollTop -= 700`);
    await cdp.sleep(300);
    const before = await offset(page, 'Part 120');
    await page.evaluate(`${active('.md-body a')}.click()`);
    await until(page, `${active('.md-body h1')}?.textContent === 'Next'`);
    await page.clickEl('.show-header [aria-label="回到上一篇"]');
    await until(page, heading('Part 120'));
    await cdp.sleep(800);
    assert.ok(Math.abs(await offset(page, 'Part 120') - before) < 2, `moved from ${before} to ${await offset(page, 'Part 120')}`);
  });

  it('returns to the top, not to the anchor, when the reader had scrolled back up', async t => {
    const page = await open(t, 'next.md');
    await page.clickEl('.md-body a', 'Far');
    await until(page, heading('Part 120'));
    await cdp.sleep(800);
    await page.evaluate(`${active('[data-doc-scroll]')}.scrollTop = 0`);
    await cdp.sleep(300);
    await page.evaluate(`${active('.md-body a')}.click()`);
    await until(page, `${active('.md-body h1')}?.textContent === 'Next'`);
    await page.clickEl('.show-header [aria-label="回到上一篇"]');
    await until(page, heading('Part 120'));
    await cdp.sleep(800);
    assert.equal(await page.evaluate(`${active('[data-doc-scroll]')}.scrollTop`), 0);
  });

  it('keeps the reader in place and the selection alive when the agent inserts text above', async t => {
    const page = await open(t, 'long.md');
    await until(page, heading(`Part ${SECTIONS}`));
    await page.evaluate(`${heading('Part 80')}.scrollIntoView()`);
    await cdp.sleep(400);
    await page.evaluate(`(() => { const text = ${heading('Part 80')}.nextElementSibling.firstChild; getSelection().setBaseAndExtent(text, 0, text, 7); window.kept = ${heading('Part 80')}; })()`);
    const before = await offset(page, 'Part 80');
    try {
      fs.writeFileSync(file, long.replace('## Part 5\n', 'Inserted by the agent.\n\n'.repeat(20) + '## Part 5\n'));
      await until(page, `${active('.md-body')}?.textContent.includes('Inserted by the agent.')`);
      await cdp.sleep(300);
      assert.ok(Math.abs(await offset(page, 'Part 80') - before) < 2, `moved from ${before} to ${await offset(page, 'Part 80')}`);
      assert.deepEqual(await page.evaluate(`[getSelection().toString(), window.kept === ${heading('Part 80')}]`), ['Part 80', true]);
    } finally { fs.writeFileSync(file, long); }
  });

  it('shows what has changed since it was last read here, and leads from one place to the next', async t => {
    const page = await open(t, 'long.md');
    await until(page, heading(`Part ${SECTIONS}`));
    const pill = '.docs-panel[data-active=true] .doc-tab-panel[data-active=true] .doc-changes';
    const told = () => page.evaluate(`document.querySelector('${pill} > span')?.textContent ?? null`);
    const changed = () => page.evaluate(`[...document.querySelectorAll('.md-body [data-changed]')].map(el => el.textContent.slice(0, 18).trim())`);
    const left = `(() => { const range = document.createRange(); range.selectNodeContents(${active('.md-body p:nth-of-type(1)')}); return range.getBoundingClientRect().left; })()`;
    await cdp.sleep(300);
    assert.deepEqual([await told(), await changed()], [null, []], 'nothing to compare with the first time');
    const place = await page.evaluate(left);
    try {
      await page.clickEl('.docs-panel[data-active=true] .doc-tab-close');
      await until(page, active('[data-doc-path="long.md"]'));
      await page.goto(origin + '/favicon-32.png', 0);
      const once = long.replace('| 1 | 2 |', '| 1 | 3 |').replace('Part 60 opens here.', 'Part 60 begins here.').replace('## Part 120\n', 'Two new paragraphs.\n\nThe second of them.\n\n## Part 120\n')
        .replace(/## Part 40\n[^]*?(?=## Part 41\n)/, '');
      fs.writeFileSync(file, once);
      fs.utimesSync(file, new Date(), new Date(Date.now() + 2000));
      await page.goto(`${origin}/?open=${encodeURIComponent('workbox::review')}`, 0);
      await until(page, active('[data-doc-path="long.md"]'));
      await until(page, active('[data-doc-path="long.md"] [data-doc-news]'));
      assert.equal(await page.evaluate("document.querySelectorAll('[data-doc-news]').length"), 1, 'only what was read here and has changed');
      await page.clickEl('[data-doc-path="long.md"]');
      await until(page, `document.querySelector('${pill}')`);
      assert.equal(await told(), '上次看过之后改了 3 处');
      assert.deepEqual(await changed(), ['13', 'Part 60 begins her', 'Two new paragraphs', 'The second of them'], 'what was taken out is not marked');
      assert.equal(await page.evaluate(left), place, 'the text has not moved sideways');
      if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, 'changes-desktop.png'));
      for (const text of ['13', 'Part 60 begins her', 'Two new paragraphs', '13']) {
        await page.clickEl(`${pill} button`, '下一处');
        await cdp.sleep(500);
        const at = await page.evaluate(`(() => { const box = ${active('[data-doc-scroll]')}, area = box.getBoundingClientRect(), el = [...box.querySelectorAll('[data-changed]')].find(el => el.textContent.startsWith(${JSON.stringify(text)}));
          return (el.getBoundingClientRect().top - area.top) / area.height; })()`) as number;
        assert.ok(at > 0 && at < 0.5, `${text} is at ${at} of the height`);
        if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `changes-${text.slice(0, 7)}.png`));
      }
      // Closed, it stays away until something else changes; that is then marked as well
      await page.clickEl(`${pill} button[aria-label="关闭"]`);
      await until(page, `!document.querySelector('${pill}')`);
      fs.writeFileSync(file, once.replace('Part 90 opens here.', 'Part 90 starts here.'));
      fs.utimesSync(file, new Date(), new Date(Date.now() + 4000));
      await until(page, `document.querySelector('${pill}')`);
      assert.equal(await told(), '上次看过之后改了 4 处');
      // Read now: nothing is new the next time
      await page.goto(`${origin}/?open=${encodeURIComponent('workbox::review')}`, 0);
      await until(page, heading(`Part ${SECTIONS}`));
      await cdp.sleep(500);
      assert.deepEqual([await told(), await changed()], [null, []]);
    } finally { fs.writeFileSync(file, long); }
  });

  it('copies the whole document, including parts that were never on screen', async t => {
    const page = await open(t, 'long.md');
    await until(page, heading(`Part ${SECTIONS}`));
    const text = await page.evaluate(`(() => { getSelection().selectAllChildren(${active('.md-body')}); return getSelection().toString(); })()`) as string;
    for (const part of [1, 80, SECTIONS]) assert.ok(text.includes(`Part ${part} opens here.`), `Part ${part} is missing from the copied text`);
  });

  it('takes comments on a document opened from its session; the column is there only when there is something in it', async t => {
    const page = await open(t, 'review.md');
    await until(page, `${active('.md-body')}?.textContent.includes('before Friday')`);
    await cdp.sleep(500);
    const column = active('.annotation-list');
    assert.equal(await page.evaluate(`!!${column}`), false);
    await t.waitFor(async () => {
      await page.evaluate(`(() => { const node = [...document.querySelectorAll('.md-body p')].find(p => p.textContent.includes('before Friday')).firstChild, range = document.createRange();
        range.setStart(node, 4); range.setEnd(node, 16); getSelection().removeAllRanges(); getSelection().addRange(range); })()`);
      await cdp.sleep(100);
      assert.ok(await page.evaluate("!!document.querySelector('.annotation-float')"));
    }, { timeout: 8000 });
    await page.clickEl('.annotation-float');
    await until(page, active('.annotation-list form blockquote'));
    await page.s('Input.insertText', { text: 'Which team?' });
    await page.clickEl('.annotation-list form:has(blockquote) button', '添加');
    await until(page, `${active('.annotation-list article')}?.textContent.includes('Which team?')`);
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, 'session-comment.png'));
    await page.evaluate("[...document.querySelectorAll('.annotation-list article button')].find(b => b.textContent === '删除条目').click()");
    await until(page, `!${column}`);
  });

  it('says which linked file is missing, and the message can be closed', async t => {
    const page = await open(t, 'notes.md');
    await page.clickEl('.md-body a', 'the plan');
    const error = '.session-show .form-error';
    await until(page, `document.querySelector('${error}')`);
    assert.match(await page.evaluate(`document.querySelector('${error}').textContent`), /^打不开 docs\/plan\.md：/);
    await page.clickEl(error + ' button[aria-label="关闭"]');
    assert.equal(await page.evaluate(`document.querySelector('${error}')`), null);
  });

  it('phone: the header buttons take a finger, and a new comment is shown and focused', async t => {
    const page = await browser.newPage({ width: 390, height: 700, mobile: true, scale: 1, isolated: true, signal: t.signal });
    t.after(() => page.close());
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: demo.h.jwts.alice, 'hare:locale': 'zh-CN' })})`);
    await page.goto(origin + '/m', 0);
    await until(page, `document.querySelector('button[aria-label="会话操作"]')`);
    await page.evaluate(`document.querySelector('button[aria-label="会话操作"]').click()`);
    await until(page, `document.querySelector('[role=dialog] button')`);
    await page.evaluate(`[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.startsWith('项目文档')).click()`);
    await until(page, `document.querySelector('[data-doc-path="notes.md"]')`);
    const panel = '.doc-tab-panel[data-active=true]';
    const small = () => page.evaluate(`[...document.querySelectorAll('${panel} :is(.show-open, .show-header) :is(button, a), .doc-tab-close')]
      .filter(e => e.getClientRects().length && !e.closest('.folder-document-options') && (e.offsetWidth < 44 || e.offsetHeight < 44))
      .map(e => (e.getAttribute('aria-label') || e.textContent) + ' ' + e.offsetWidth + 'x' + e.offsetHeight)`);
    assert.deepEqual(await small(), []);
    await page.clickEl('[data-doc-path="notes.md"]');
    await until(page, `document.querySelector('${panel} .md-body h1') && document.querySelector('${panel} .show-header')`);
    assert.deepEqual(await small(), []);

    await page.goto(origin + '/?' + new URLSearchParams({ machine: 'workbox', document: path.join(demo.project, 'notes.md') }), 0);
    await until(page, `document.querySelector('.annotation-list') && document.querySelector('.md-body h1')`);
    for (const n of [1, 2, 3, 4]) {
      const select = `(() => {
        const node = [...document.querySelectorAll('.md-body p')].find(p => p.textContent.includes('number ${n} ')).firstChild;
        const range = document.createRange(); range.setStart(node, 0); range.setEnd(node, 15);
        getSelection().removeAllRanges(); getSelection().addRange(range); })()`;
      // Selections count from the moment the comments have arrived
      await t.waitFor(async () => { await page.evaluate(select); await cdp.sleep(100); assert.ok(await page.evaluate(`!!document.querySelector('.annotation-float')`), `no button for ${n}`); }, { timeout: 8000 });
      await page.clickEl('.annotation-float');
      await until(page, `document.querySelector('.annotation-list form blockquote')`);
      await page.s('Input.insertText', { text: `Comment ${n}` });
      await page.clickEl('.annotation-list form:has(blockquote) button', '添加');
      await until(page, `document.activeElement.matches('article[data-thread]') && document.activeElement.textContent.includes('Comment ${n}')`);
      const { top, bottom, list } = await page.evaluate(`(() => { const r = document.activeElement.querySelector('.annotation-comment').getBoundingClientRect();
        const l = document.querySelector('.annotation-list').getBoundingClientRect(); return { top: r.top, bottom: r.bottom, list: { top: l.top, bottom: l.bottom } }; })()`);
      assert.ok(top >= list.top && bottom <= list.bottom + 1, `comment ${n} is out of view: ${JSON.stringify({ top, bottom, list })}`);
    }
  });
});
