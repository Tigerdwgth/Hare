// tests/split-view-tablet-pages-browser.test.mts — 平板左右分屏里的文档、项目页，和转屏、软键盘、配对（docs/split-view.md）：真 Chrome、真 relay、真 daemon、真会话。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { CLI, sleep } from './helpers/daemon-rig.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason } from './helpers/split-page.mts';
import { GAP, HALF, HEIGHT, tabletPage, WIDTH, within, type SideName } from './helpers/tablet-page.mts';

test('Split view on a tablet: documents, project pages, turning the tablet', { skip: skipReason() }, async t => {
  const tablet = await tabletPage(t, ['alpha', 'beta', 'gamma']);
  const { page, rig, eventually, rectOf, step, shot, terminals, markTerminals, sameTerminals, press, shows, tap, swipe, device } = tablet;
  const menu = async (name: string, item: string, side?: SideName) => {
    const row = await rectOf(`${side ? `[data-side=${side}] ` : ''}.mobile-session-row[data-row$="${name}"] button[aria-label="Session actions"]`);
    await tap(middle(row));
    await press('[role=dialog] button', item, side);
  };
  const text = (selector: string) => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.innerText ?? ''`) as Promise<string>;
  await tablet.open();
  await press('.sess-name', 'alpha');
  await terminalInItsFont(t, page);
  await shows('alpha');

  await step('a document opens beside the terminal; closed, the terminal has the whole width again', async () => {
    await press('button', 'Sessions');
    await menu('alpha', 'Project docs');
    await shows('alpha', '(docs)*');
    within(await rectOf('.session-show'), 'right');
    within((await terminals())[0], 'left');
    await press('.session-show button', 'plan.md', 'right');
    await eventually(async () => assert.match(await text('.session-show'), /First the pricing page/));
    await shot('tablet-pages-1-docs');
    await press('.doc-tabs-back', null, 'right');
    await press('.doc-tabs-back', null, 'right');
    await shows('alpha');
    await eventually(async () => assert.equal((await terminals())[0].width, WIDTH - 8));
  });

  await step('beside a session: its menu opens a second one, and a document covers only its own half', async () => {
    await press('button', 'Sessions');
    await menu('beta', 'Open in split view');
    await shows('alpha', 'beta*');
    await press('button', 'Sessions', 'right');
    await menu('beta', 'Project docs', 'right');
    await shows('alpha', '(docs)*');
    const [left] = await terminals();
    within(left, 'left');
    await tap(middle(left));
    await shows('alpha*', '(docs)');
    // the documents go along when the two are swapped, and are not loaded again
    await page.evaluate("void (window.docs = document.querySelector('.session-show'))");
    await press('.mobile-header button', 'More', 'left');
    await press('[role=dialog] button', 'Swap sides', 'left');
    await shows('(docs)', 'alpha*');
    assert.equal(await page.evaluate("docs === document.querySelector('.session-show') && docs.isConnected"), true);
    await shot('tablet-pages-2-swapped');
    // its own bar can be dragged too, by the part without tabs; the keyboard stays with the session it belonged to
    const bar = await rectOf('.session-show .doc-tabs');
    assert.deepEqual([bar.x, bar.width], [0, HALF]);
    await swipe({ x: bar.x + bar.width - 40, y: middle(bar).y }, { x: WIDTH - 100, y: 200 });
    await shows('alpha*', '(docs)');
    await swipe(middle(await rectOf('.mobile-header[data-side=left] strong')), { x: WIDTH - 100, y: 200 });
    await shows('(docs)', 'alpha*');
    await press('.doc-tabs-back', null, 'left');
    await shows('beta*', 'alpha');
  });

  await step('held upright only the current half is shown; turned back, both are there', async () => {
    await markTerminals();
    await device(HEIGHT, WIDTH);
    await shows('beta');
    await eventually(async () => assert.equal((await terminals())[0].width, HEIGHT - 8));
    assert.equal(await page.evaluate("document.querySelector('.tablet-split, .mobile-header-split')"), null, 'no split view upright');
    await shot('tablet-pages-3-upright');
    await device(WIDTH, HEIGHT);
    await shows('beta*', 'alpha');
    assert.equal(await sameTerminals(), true);
  });

  await step('the keyboard on the screen takes its height from both halves', async () => {
    const keys = () => page.evaluate("[...document.querySelectorAll('.mobile-terminal-keys')].filter(el => el.checkVisibility()).map(el => el.getBoundingClientRect().bottom)") as Promise<number[]>;
    await device(WIDTH, HEIGHT, 420);
    await shows('beta*', 'alpha');
    await eventually(async () => assert.deepEqual((await keys()).map(Math.round), [420, 420]));
    await eventually(async () => {
      const [a, b] = await terminals();
      assert.ok(a.height > 150 && a.height < 420 && a.height === b.height, `${a.height}, ${b.height}`);
    });
    await shot('tablet-pages-4-keyboard');
    await device(WIDTH, HEIGHT);
    await eventually(async () => assert.deepEqual((await keys()).map(Math.round), [HEIGHT, HEIGHT]));
  });

  await step('opening one of a pair brings the other one along, each on its side', async () => {
    await press('.tablet-divider', null);
    await press('button', 'Sessions', 'left');
    await press('.sess-name', 'gamma', 'left');
    await shows('gamma*', 'alpha');
    await press('.mobile-header-split', null, 'left');
    await shows('alpha');
    await press('button', 'Sessions');
    await press('.sess-name', 'beta');
    await shows('beta*', 'alpha');
    // closing one of them undoes the pair
    await press('.mobile-header-split', null, 'right');
    await shows('beta');
    await press('button', 'Sessions');
    await press('.sess-name', 'alpha');
    await shows('alpha');
  });

  await step('a project page fills one half; a session chosen on it opens in the other half', async () => {
    await press('.mobile-header-split', null);
    await shows('alpha', '(list)*');
    // the session list is dragged by the bar above it like any other half
    await swipe(middle(await rectOf('.mobile-header[data-side=right] strong')), { x: 100, y: 300 });
    await shows('(list)*', 'alpha');
    await swipe(middle(await rectOf('.mobile-header[data-side=left] strong')), { x: WIDTH - 100, y: 300 });
    await shows('alpha', '(list)*');
    await press('[data-folder-id] button', 'Site', 'right');
    await shows('alpha', '(project)*');
    const project = await rectOf('[data-project-page]');
    assert.deepEqual([project.x, project.y, project.width, project.height], [HALF + GAP, 0, HALF, HEIGHT]);
    await shot('tablet-pages-5-project');
    await press('[data-project-page] button', 'gamma', 'right');
    await shows('gamma*', '(project)');
    await sleep(100);
    assert.equal(await tablet.field(), null, 'the keyboard on the screen does not come up by itself');
    // its own bar can be dragged like that of a document: the keyboard stays with the session, and the page is not loaded again
    await page.evaluate("void (window.projectPage = document.querySelector('.project-page'))");
    for (const [from, to, ...halves] of [['right', 100, '(project)', 'gamma*'], ['left', WIDTH - 100, 'gamma*', '(project)']] as const) {
      await swipe(middle(await rectOf(`.mobile-half[data-side=${from}] .pp-title-side h2`)), { x: to, y: 300 });
      await shows(...halves);
    }
    assert.equal(await page.evaluate("projectPage === document.querySelector('.project-page') && projectPage.isConnected"), true);
  });

  await step('hare show: the note and the document stay in the half of their session', async () => {
    await promisify(execFile)(process.execPath, [CLI, 'show', path.join(tablet.repo, 'plan.md'), '--title', 'The plan'], { env: rig.env({ ZMX_DIR: tablet.zmx.dir, ZMX_SESSION: 'gamma' }), timeout: 30_000 });
    await page.waitForEl('[data-show-banner]');
    within(await rectOf('[data-show-banner]'), 'left');
    await shot('tablet-pages-6-banner');
    await tap(middle(await rectOf('[data-show-banner] button')));
    await shows('(docs)*', '(project)');
    await eventually(async () => assert.match(await text('.session-show'), /First the pricing page/));
  });

  await step('usage covers both halves, also after the tablet was turned with it open', async () => {
    const usage = () => rectOf('.mobile-usage'), whole = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
    await press('.doc-tabs-back', null, 'left');
    await press('.mobile-header button', 'More', 'left');
    await press('[role=dialog] button', 'Usage', 'left');
    await eventually(async () => assert.deepEqual(await usage(), whole));
    await device(HEIGHT, WIDTH);
    await eventually(async () => { const { x, y, width } = await usage(); assert.ok(x === 0 && y > 40 && y < 60 && width === HEIGHT, `below the bar: ${JSON.stringify(await usage())}`); });
    await device(WIDTH, HEIGHT);
    await eventually(async () => assert.deepEqual(await usage(), whole));
    await shot('tablet-pages-7-usage');
    await press('button', 'Close');
    await shows('gamma*', '(project)');
  });

  await step('a phone held sideways has no split view, also when one was saved', async () => {
    await device(844, 390);
    await tablet.open();
    await eventually(async () => assert.equal(await page.evaluate("document.querySelectorAll('.mobile-header').length"), 1));
    await terminalInItsFont(t, page);
    assert.equal(await page.evaluate("document.querySelector('.mobile-header-split, .tablet-split, [data-side]')"), null);
  });
  assert.deepEqual(page.logs.filter((entry: { type: string }) => entry.type === 'exception' || entry.type === 'error'), []);
});
