// 在真浏览器里读长文（真 relay + 真 daemon）：屏幕外的段不排版（content-visibility），这些只有真排版才验得出来 ——
// 跳到锚点要落准、文件在上面插了内容时正在看的地方不动、退回来接着看、全选复制不缺内容。
import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { pageDriver } from './helpers/project-page.mts';
import { active, chrome, startDocsInChrome, until, type Docs, type Page } from './fixtures/docs-in-chrome.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';

const SECTIONS = 160;
const long = '# Long\n\n[Next](next.md)\n\n' + Array.from({ length: SECTIONS }, (_, i) =>
  `## Part ${i + 1}\n\nPart ${i + 1} opens here. ${'Some words that wrap over a few lines. '.repeat(i % 7 + 2)}\n\n`
  + (i % 3 ? '' : '```js\n' + 'const value = 1;\n'.repeat(12) + '```\n\n')
  + (i % 5 ? '' : '| a | b |\n|---|---|\n' + '| 1 | 2 |\n'.repeat(8) + '\n')).join('');

const heading = (text: string) => `[...(${active('.md-body')}?.querySelectorAll('h2') ?? [])].find(h => h.textContent === ${JSON.stringify(text)})`;
/** 标题离滚动框顶端多远。 */
const offset = (page: Page, text: string) => page.evaluate(
  `${heading(text)}.getBoundingClientRect().top - ${active('[data-doc-scroll]')}.getBoundingClientRect().top`) as Promise<number>;

describe('reading long documents in Chromium', { skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, () => {
  let demo: Docs['demo'], browser: Docs['browser'], open: Docs['open'], openOnDevice: Docs['openOnDevice'];
  let origin: string, file: string;
  const cleanup = new FixtureCleanup();
  after(() => cleanup.close());
  before(async () => {
    ({ demo, browser, origin, open, openOnDevice } = await startDocsInChrome(cleanup, {
      'long.md': long,
      'next.md': '# Next\n\n[Far](long.md#part-120)\n',
      'notes.md': '# Notes\n\nSee [the plan](docs/plan.md).\n\n' + Array.from({ length: 6 }, (_, i) => `Remark number ${i + 1} goes here.\n`).join('\n'),
    }));
    file = path.join(demo.project, 'long.md');
  });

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

  it('does not make the text jump when the agent writes above while the wheel is turning', async t => {
    const page = await open(t, 'long.md'), box = active('[data-doc-scroll]');
    await until(page, heading(`Part ${SECTIONS}`));
    await page.evaluate(`${heading('Part 80')}.scrollIntoView()`);
    await cdp.sleep(600);
    const [x, y] = await page.evaluate(`(() => { const { left, top, width, height } = ${box}.getBoundingClientRect(); return [left + width / 2, top + height / 2]; })()`) as number[];
    // where a title is on the screen after every frame: looked up when the frame is done, so that looking changes nothing
    await page.evaluate(`(() => {
      const { port1, port2 } = new MessageChannel(), title = ${heading('Part 80')};
      window.tops = [];
      port1.onmessage = () => { tops.push(title.getBoundingClientRect().top); requestAnimationFrame(frame); };
      const frame = () => port2.postMessage(0);
      frame();
    })()`);
    const jumps: string[] = [];
    try {
      for (const [what, text] of [
        ['twenty paragraphs far above', long.replace('## Part 5\n', 'Written one.\n\n'.repeat(20) + '## Part 5\n')],
        ['a section right above', long.replace('## Part 79\n', `## New\n\n${'Written two. '.repeat(150)}\n\n## Part 79\n`)],
        ['that section taken out', long],
      ]) {
        await page.evaluate('tops.length = 0');
        fs.writeFileSync(file, text);
        const is = (words: string) => `${active('.md-body')}.textContent.includes('${words}')`;
        const arrived = text === long ? `!${is('Written')}` : is(text.includes('Written one.') ? 'Written one.' : 'Written two.');
        for (let left = 20, i = 0; left; i++) {
          assert.ok(i < 900, `${what} has not arrived`);
          await page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: i % 200 < 100 ? 6 : -6 });
          if (await page.evaluate(arrived)) left--;
        }
        await cdp.sleep(300);
        const most = await page.evaluate('Math.max(...tops.slice(1).map((top, i) => Math.abs(top - tops[i])))') as number;
        if (most > 40) jumps.push(`${what}: ${Math.round(most)} px in one frame`);
      }
    } finally { fs.writeFileSync(file, long); }
    assert.deepEqual(jumps, []);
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
      // Closed means all of it has been read: only what changes from then on is new
      await page.clickEl(`${pill} button[aria-label="关闭"]`);
      await until(page, `!document.querySelector('${pill}')`);
      assert.deepEqual(await changed(), []);
      fs.writeFileSync(file, once.replace('Part 90 opens here.', 'Part 90 starts here.'));
      fs.utimesSync(file, new Date(), new Date(Date.now() + 4000));
      await until(page, `document.querySelector('${pill}')`);
      assert.equal(await told(), '上次看过之后改了 1 处');
      assert.deepEqual(await changed(), ['Part 90 starts her']);
      // Read now: nothing is new the next time
      await page.goto(`${origin}/?open=${encodeURIComponent('workbox::review')}`, 0);
      await until(page, heading(`Part ${SECTIONS}`));
      await cdp.sleep(500);
      assert.deepEqual([await told(), await changed()], [null, []]);
      await page.clickEl('.docs-panel[data-active=true] .doc-tab-close');
      await until(page, active('[data-doc-path="long.md"]'));
      await cdp.sleep(300);
      assert.equal(await page.evaluate("document.querySelectorAll('[data-doc-news]').length"), 0, 'read documents lose the mark');
    } finally { fs.writeFileSync(file, long); }
  });

  // Name, size of the screen, how wide the document is there, its type
  for (const [device, width, height, wide, type] of [['a tablet, beside a terminal', 960, 640, 474, 16], ['an iPad, beside the list and a terminal', 1366, 1024, 517, 16],
    ['an iPad held upright', 1024, 1366, 704, 16], ['a phone', 390, 844, 390, 14.4], ['the desktop page', 1400, 800, null, 14.4]] as const) it(`on ${device} nothing of a document is cut off, short words stay whole, a table of a few columns fits, and a wide diagram can be read`, async t => {
    const wideDoc = path.join(demo.project, 'wide.md');
    fs.writeFileSync(wideDoc, `# 结算服务改造

配置写在 \`/home/alice/projects/checkout-service/packages/server/config/environments/production/payment-gateway-settings.json\`，每次改都要重启。
校验值是 ${'4f9aC7'.repeat(20)}，说明见 https://example.com/docs/architecture/payment_gateway_2026_settlement_service_split_and_migration_guide_for_all_teams.html 。

![流程](docs/images/checkout_flow_after_the_settlement_split_2026_12_30_final_version_for_review.png)

- 改完后用 \`npm run test:integration -- --grep "settlement retries with exponential backoff" --reporter=verbose\` 跑一遍。

| 接口 | 方法 | 说明 | 超时 | 重试 | 负责人 | 状态 |
|---|---|---|---|---|---|---|
| /api/settlements | POST | 创建结算单，按订单号去重 | 2 秒 | 3 次 | alice | 已上线 |
| /api/settlements/:id | GET | 查询结算状态 | 1 秒 | 不重试 | bob | 开发中 |
| /api/settlements/:id/refund | POST | 发起退款，金额不能超过实付 | 5 秒 | 人工 | kai | 待评审 |

${['方案', '怎么做', '代价', '结论'].slice(0, width === 390 ? 3 : 4).map(name => `| ${name} `).join('')}|
${'|---'.repeat(width === 390 ? 3 : 4)}|
${'| 先写进队列，再由另一个服务慢慢处理 '.repeat(width === 390 ? 3 : 4)}|

\`\`\`mermaid
flowchart LR
  A[下单页面] --> B[订单服务] --> C[创建结算单] --> D[结算服务] --> E[支付网关] --> F[回调入队] --> G[更新订单] --> H[通知用户]
\`\`\`
`);
    t.after(() => fs.rmSync(wideDoc, { force: true }));
    const page = wide ? await openOnDevice(t, 'wide.md', width, height) : await open(t, 'wide.md');
    await until(page, "document.querySelector('[data-mermaid=ok] svg') && document.querySelector('.md-img-missing')");
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `wide-${width}.png`));
    const seen = await page.evaluate(`(() => {
      const body = document.querySelector('.md-body'), box = body.closest('[data-doc-scroll]');
      const rects = node => { const range = document.createRange(); range.selectNodeContents(node); return [...range.getClientRects()]; };
      const cutOff = [], walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) {
        const text = walk.currentNode, block = text.parentElement.closest('.md-block');
        if (!text.parentElement.closest('.md-table-wrap, .md-mermaid') && rects(text).some(r => r.right > block.getBoundingClientRect().right + 1)) cutOff.push(text.data.slice(0, 30));
      }
      // a column has room for at least seven characters of Chinese
      const torn = [...body.querySelectorAll('th, td')].filter(cell => cell.textContent.length < 6 && new Set(rects(cell).map(r => Math.round(r.top))).size > 1).map(cell => cell.textContent);
      const ordinary = body.querySelectorAll('.md-table-wrap')[1];
      const svg = body.querySelector('.md-mermaid svg'), frame = svg.closest('.md-mermaid'), size = el => parseFloat(getComputedStyle(el).fontSize);
      frame.scrollLeft = 1e5;
      return { wide: box.clientWidth, sideways: box.scrollWidth > box.clientWidth, cutOff, torn, slides: ordinary.scrollWidth > ordinary.clientWidth, diagram: svg.getBoundingClientRect().width / svg.viewBox.baseVal.width,
        end: svg.getBoundingClientRect().right <= frame.getBoundingClientRect().right + 1, type: size(body), table: size(body.querySelector('table')) };
    })()`) as { wide: number; diagram: number };
    const { wide: clientWidth, diagram, ...rest } = seen;
    if (wide) assert.equal(clientWidth, wide);
    assert.deepEqual(rest, { sideways: false, cutOff: [], torn: [], slides: false, end: true, type, table: 14.4 });
    assert.ok(diagram >= 0.69 && diagram <= 1, `the diagram is drawn at ${diagram} of its size`);
  });

  it('copies the whole document, including parts that were never on screen', async t => {
    const page = await open(t, 'long.md');
    await until(page, heading(`Part ${SECTIONS}`));
    const text = await page.evaluate(`(() => { getSelection().selectAllChildren(${active('.md-body')}); return getSelection().toString(); })()`) as string;
    for (const part of [1, 80, SECTIONS]) assert.ok(text.includes(`Part ${part} opens here.`), `Part ${part} is missing from the copied text`);
  });

  it('goes through changes at the very end, and in a document too short to scroll', async t => {
    const end = path.join(demo.project, 'end.md'), short = path.join(demo.project, 'short.md');
    const text = Array.from({ length: 60 }, (_, i) => `Line ${i + 1}.\n\n`).join(''), few = 'One.\n\nTwo.\n\nThree.\n\nFour.\n';
    fs.writeFileSync(end, '# End\n\n' + text);
    fs.writeFileSync(short, '# Short\n\n' + few);
    try {
      for (const [name, change, places] of [['end.md', () => fs.writeFileSync(end, '# End\n\n' + text.replace('Line 57.', 'Line 57 new.').replace('Line 60.', 'Line 60 new.')), ['Line 57 new.', 'Line 60 new.']],
        ['short.md', () => fs.writeFileSync(short, '# Short\n\n' + few.replace('One.', 'One new.').replace('Three.', 'Three new.')), ['One new.', 'Three new.']]] as const) {
        const page = await open(t, name);
        await cdp.sleep(500);
        change();
        const button = '.docs-panel[data-active=true] .doc-tab-panel[data-active=true] .doc-changes button';
        await until(page, `document.querySelector('${button}')`);
        // What the button leads to is what moves for a moment
        const jump = `(() => { document.querySelector('${button}').click(); return [...document.querySelectorAll('.md-body [data-changed]')].filter(el => el.getAnimations().length).map(el => el.textContent); })()`;
        const seen: unknown[] = [];
        for (let i = 0; i < 3; i++) { seen.push(...await page.evaluate(jump) as string[]); await cdp.sleep(700); }
        // One already further down than a third of the height may come first
        assert.deepEqual([...new Set(seen)].sort(), [...places], name);
        assert.equal(seen[0], seen[2]);
        assert.notEqual(seen[0], seen[1]);
      }
    } finally { fs.rmSync(end, { force: true }); fs.rmSync(short, { force: true }); }
  });

  it('an HTML report has a table of contents, and stays where the reader is when the agent rewrites it', async t => {
    const report = path.join(demo.project, 'report.html'), more = path.join(demo.project, 'more.html');
    // It tells the test where it stands: a page in a sandbox cannot be asked from outside
    const html = (above: string, tall = 60) => `<!doctype html><title>Weekly report</title><meta charset="utf-8"><h1>Numbers</h1>${above}`
      + Array.from({ length: 12 }, (_, i) => `<h2>Week ${i + 1}</h2><h3>Results</h3><div style="height:600px">Text</div>`).join('')
      + `<a id="more" href="more.html?tab=2#end">More</a><script>
        addEventListener('keydown', () => document.querySelector('#more').click());
        setTimeout(() => { document.querySelector('h1').style.height = '${tall}px'; }, 700);
        setInterval(() => parent.postMessage({ probe: [...document.querySelectorAll('h2')].map(h => h.getBoundingClientRect().top), above: document.body.innerText.includes('Added') }, '*'), 50);
      </script>`;
    fs.writeFileSync(report, html(''));
    t.after(() => { for (const file of [report, more]) fs.rmSync(file, { force: true }); });
    for (const from of ['session', 'project']) {   // once shown in a session of the project, it is on its page
      fs.writeFileSync(report, html(''));
      let page: Page, panel: string;
      if (from === 'session') {
        page = await open(t, 'next.md');
        panel = active('').replace(/ '\)$/, "')");
        await page.evaluate("[...document.querySelectorAll('.docs-panel[data-active=true] [role=tab]')].find(el => el.textContent.trim() === '清单').click()");
        await page.clickEl('[data-doc-path="report.html"]');
      } else {
        const on = await pageDriver(t, browser, { origin, token: demo.h.jwts.alice, phone: false, folder: 'Release notes' });
        page = on.page; t.after(() => page.close());
        // At a double pixel ratio Chrome's emulation does not reach a page in a sandbox
        await page.s('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
        await on.openPage();
        await on.click('.pp-doc', 'report.html');
        panel = "document.querySelector('.folder-doc-viewer')";
      }
      await page.evaluate("addEventListener('message', e => { if (e.data?.probe) window.probe = e.data; })");
      const top = (week: number) => page.evaluate(`window.probe?.probe[${week - 1}]`) as Promise<number>;
      const button = `[...(${panel}?.querySelectorAll('button') ?? [])].find(b => b.textContent === '目录')`;
      await until(page, button);
      if (from === 'project') await until(page, `${panel}.querySelector('strong').textContent === 'Weekly report report.html'`);
      await page.evaluate(`${button}.click()`);
      await until(page, `${panel}.querySelectorAll('.doc-toc button').length === 25`);
      await page.evaluate(`[...${panel}.querySelectorAll('.doc-toc button')].find(b => b.textContent === 'Week 7').click()`);
      await until(page, 'Math.abs(window.probe?.probe[6]) < 3');
      await page.evaluate(`${button}.click()`);
      const box = await page.evaluate(`(r => [r.left + r.width / 5, r.top + r.height / 5])(${panel}.querySelector('iframe').getBoundingClientRect())`);
      // Chrome drops a wheel over a frame it has just laid out
      await t.waitFor(async () => {
        await page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box[0], y: box[1], deltaX: 0, deltaY: 200 });
        await cdp.sleep(400);
        assert.ok(await top(7) < -150);
      }, { timeout: 15_000 });
      await cdp.sleep(600);
      const before = await top(7);
      fs.writeFileSync(report, html('<p style="height:900px">Added</p>', 400));   // more above it, and the page grows once more after it has loaded
      await until(page, 'window.probe.above');
      await cdp.sleep(1200);
      assert.ok(Math.abs(await top(7) - before) < 3, `${from}: Week 7 moved from ${before} to ${await top(7)}`);
      if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `html-report-${from}.png`));
      if (from === 'project') continue;
      // Another page of the report opens in the same frame, with its own contents; a change there leaves it open
      const second = (text: string) => `<!doctype html><title>More</title><h1>Details</h1><h2 id="end">${text}</h2><script>parent.postMessage({ probe: [], at: location.search + location.hash, text: document.body.innerText }, '*')</script>`;
      fs.writeFileSync(more, second('Second'));
      const shown = await page.evaluate("document.querySelectorAll('[role=tab]').length");
      // A press is dropped as the wheel is. The key follows the link; the page it leads to takes no keys
      await t.waitFor(async () => {
        for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, x: box[0], y: box[1], button: 'left', clickCount: 1 });
        for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', text: type === 'keyDown' ? 'a' : undefined });
        await cdp.sleep(400);
        assert.equal(await page.evaluate('window.probe.at'), '?tab=2#end');
      }, { timeout: 15_000 });
      await page.evaluate(`${button}.click()`);
      await until(page, `[...${panel}.querySelectorAll('.doc-toc button')].map(b => b.textContent).join() === 'Details,Second'`);
      await cdp.sleep(3500);   // the relay is asked which page is open every three seconds
      fs.writeFileSync(more, second('Third'));
      await until(page, "window.probe.text?.includes('Third')");
      await until(page, `[...${panel}.querySelectorAll('.doc-toc button')].map(b => b.textContent).join() === 'Details,Third'`);
      assert.equal(await page.evaluate("document.querySelectorAll('[role=tab]').length"), shown);
    }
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
    // The highlights of all open documents are one set of the page
    const lit = () => page.evaluate("[...(CSS.highlights.get('hare-annotations') ?? [])].map(String)");
    const tab = (label: string) => page.evaluate(`[...document.querySelectorAll('.docs-panel[data-active=true] [role=tab]')].find(el => el.textContent.trim() === '${label}').click()`);
    assert.deepEqual(await lit(), ['team reviews']);
    await tab('清单');
    await page.clickEl('[data-doc-path="notes.md"]');
    await until(page, `${active('.md-body h1')}?.textContent === 'Notes'`);
    await cdp.sleep(400);
    assert.deepEqual(await lit(), ['team reviews'], 'another document opened');
    await tab('review.md');
    assert.deepEqual(await lit(), ['team reviews'], 'and back');
    await page.evaluate("[...document.querySelectorAll('.docs-panel[data-active=true] .doc-tab')].find(el => el.textContent.trim() === 'notes.md').querySelector('.doc-tab-close').click()");
    await cdp.sleep(300);
    assert.deepEqual(await lit(), ['team reviews'], 'the other one closed');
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

  it('looks the same on a document opened from the project page, and takes a finger on a phone', async t => {
    const review = path.join(demo.project, 'review.md'), text = fs.readFileSync(review, 'utf8');
    for (const phone of [false, true]) {
      const on = await pageDriver(t, browser, { origin, token: demo.h.jwts.alice, phone, folder: 'Release notes' });
      await on.openPage();
      const row = `[...document.querySelectorAll('section[aria-label^="文档"] button')].find(el => el.textContent.includes('review.md'))`;
      await until(on.page, row);
      await on.page.evaluate(`${row}.click()`);
      await until(on.page, `document.querySelector('.folder-doc-viewer .md-body')?.textContent.includes('before Friday')`);
      await cdp.sleep(500);
      try {
        fs.writeFileSync(review, text.replace('before Friday', 'before Monday'));
        await until(on.page, "document.querySelector('.folder-doc-viewer .doc-changes')");
        await on.shot(`changes-project-${phone ? 'phone' : 'desktop'}`);
        const { buttons, inside } = await on.page.evaluate(`(() => { const pill = document.querySelector('.folder-doc-viewer .doc-changes'), box = pill.getBoundingClientRect();
          return { inside: box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
            buttons: [...pill.querySelectorAll('button')].map(el => [getComputedStyle(el).borderTopWidth, getComputedStyle(el).marginLeft, Math.min(el.offsetWidth, el.offsetHeight)]) }; })()`);
        assert.equal(inside, true);
        for (const [border, margin, size] of buttons) assert.deepEqual([border, margin, size >= (phone ? 44 : 28)], ['0px', '0px', true]);
      } finally { fs.writeFileSync(review, text); }
    }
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
    await until(page, `document.querySelector('.md-body h1')`);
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
