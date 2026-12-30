// tests/split-view-pages-browser.test.mts — 左右分屏里的文档和页面（docs/split-view.md）：真 Chrome、真 relay、真 daemon、真会话。
// 文档面板的分隔条和分屏的是同一个；分着屏时文档盖在自己那一半上，项目页可以占一半；点进网页里也算换到那一半；agent 打开的文档只动它自己那一半。
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { CLI, sleep } from './helpers/daemon-rig.mts';
import { createFolder } from '../packages/server/session-folders.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason, splitDriver, splitRig } from './helpers/split-page.mts';

const NAMES = ['alpha', 'beta', 'gamma'];

test('Split view: sessions, documents and project pages side by side', { skip: skipReason() }, async t => {
  const { rig, zmx, repo, page } = await splitRig(t, NAMES, { width: 1440, height: 900 });
  createFolder('admin', 'Old');
  const { sent, eventually, halves, rectOf, mouse, hover, click, step, shot, shows, terminals, keyboard, markTerminals, sameTerminals,
    watchStyles, restyled, drag, offers, press, type, typed, typesInto, menu } = splitDriver(t, page);
  const panel = () => rectOf('[data-docs-shell=side]');
  const text = (selector: string) => page.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => el.checkVisibility({ visibilityProperty: true })).map(el => el.innerText).join('\\n')`) as Promise<string>;
  const quiet = async () => { await sleep(300); assert.deepEqual(sent.filter(message => /^(terminal_resize|open_terminal|close_terminal)$/.test(message.type)), []); };

  await page.goto(rig.relay.httpBase + '/', 0);
  await eventually(async () => assert.equal(await page.evaluate("document.querySelectorAll('.sess-name').length"), 3));
  await page.clickEl('.sess-name', 'alpha');
  await terminalInItsFont(t, page);
  await eventually(async () => assert.deepEqual(await keyboard(), [null, true]));
  const area = await rectOf('[data-terminal-heading]');
  /** The address that names this file of the project "Site" */
  let link: (name: string) => string;

  await step('the documents beside a terminal: drag, halves, arrow keys, close to the right, fill to the left', async () => {
    await page.clickEl('button.view-pill', 'Docs');
    await page.waitForEl('[data-doc-path="page.html"]');
    await page.clickEl('[data-doc-path="page.html"]');
    await page.waitForEl('.docs-panel[data-active=true] iframe');
    const at = middle(await rectOf('.split-divider')), { width } = await panel();
    assert.equal(width, area.width / 2);
    await hover(at);
    await sleep(100);
    await watchStyles();
    await drag(at, { x: at.x - 100, y: at.y }, false);
    await eventually(async () => assert.equal((await panel()).width, width + 100));
    assert.equal((await restyled() as string[]).length, 1, 'a drag changes one style of one element');
    // over the web page in the panel the pointer still belongs to the divider
    await Promise.all([-60, 0, 60, 120].map(x => mouse('mouseMoved', { x: at.x + x, y: at.y })));
    await eventually(async () => assert.equal((await panel()).width, width - 120));
    await mouse('mouseReleased', { x: at.x + 120, y: at.y });
    await eventually(async () => assert.equal(await page.evaluate("JSON.parse(localStorage.getItem('hare-docs-panel')).width"), width - 120));
    assert.equal((await panel()).width, width - 120);

    const now = middle(await rectOf('.split-divider'));
    await click(now);
    await click(now, 'left', 2);
    await eventually(async () => assert.equal((await panel()).width, area.width / 2));
    await page.evaluate("document.querySelector('.split-divider').focus()");
    await press('ArrowLeft');
    await eventually(async () => assert.equal((await panel()).width, area.width / 2 + 16));

    const from = middle(await rectOf('.split-divider'));
    await drag(from, { x: 1435, y: from.y }, false);
    await offers(/^Release to close this side$/);
    await shot('pages-1-closing');
    await mouse('mouseReleased', { x: 1435, y: from.y });
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('[data-docs-shell]')"), null));
    await page.clickEl('button.view-pill', 'Docs');
    await eventually(async () => assert.equal((await panel()).width, area.width / 2 + 16, 'as wide as before it was closed'));
    await drag(from, { x: area.x + 5, y: from.y }, false);
    await offers(/^Release to close this side$/);
    await mouse('mouseReleased', { x: area.x + 5, y: from.y });
    await eventually(async () => assert.equal((await rectOf('[data-docs-shell=expanded]')).width, area.width));
    await page.clickEl('.doc-tabs-action', 'Side by side');
    await eventually(async () => assert.equal((await panel()).width, area.width / 2 + 16));
  });

  await step('documents of a half cover its terminal only, and give way when a path goes to the session', async () => {
    await menu('beta', 'Open in split view');
    await shows('alpha', 'beta*');
    await eventually(async () => assert.deepEqual(await keyboard(), ['right', true]));
    await sleep(400);
    assert.equal(await markTerminals(), 2);
    sent.length = 0;
    await page.clickEl('button.view-pill', 'Docs');
    await shows('alpha', 'beta+docs*');
    const [left, right] = await terminals(), docs = await rectOf('.docs-panel[data-active=true]');
    assert.ok(docs.x > left.x + left.width && docs.y > (await rectOf('[data-terminal-heading][data-side=right]')).y + 20 && docs.width >= right.width, JSON.stringify({ left, right, docs }));
    await page.waitForEl('.docs-panel[data-side=right] [data-doc-path="plan.md"]');
    await page.clickEl('.docs-panel[data-side=right] [data-doc-path="plan.md"]');
    await eventually(async () => assert.match(await text('.docs-panel[data-side=right] .md-body'), /pricing page/));
    await shot('pages-2-docs-over-a-half');
    await quiet();
    await page.clickEl('.docs-panel[data-side=right] .doc-tab-panel[data-active=true] .folder-document-more');
    await page.clickEl('.docs-panel[data-side=right] button', 'Path to agent');
    await shows('alpha', 'beta*');
    assert.deepEqual(await keyboard(), ['right', true]);
    await eventually(() => assert.deepEqual(typed(), [`beta:${path.join(repo, 'plan.md')} `]));
    await quiet();
    assert.equal(await sameTerminals(), true);
  });

  await step('a click inside a web page selects its half; the keyboard is never left in the other one', async () => {
    await page.clickEl('.sess-name', 'alpha');
    await page.clickEl('button.view-pill', 'Docs');
    await shows('alpha+docs*', 'beta');
    await page.evaluate("document.querySelector('.docs-panel[data-side=left] [data-tab]:not([data-tab=list])').click()");
    await page.waitForEl('.docs-panel[data-side=left] .doc-tab-panel[data-active=true] iframe');
    const [, right] = await terminals(), docs = await rectOf('.docs-panel[data-side=left]');
    assert.ok(docs.x === area.x && docs.width === area.width / 2, JSON.stringify(docs));
    await click(middle(right));
    await shows('alpha+docs', 'beta*');
    await sleep(100);
    await click(middle(await rectOf('.docs-panel[data-side=left] iframe')));
    await shows('alpha+docs*', 'beta');
    sent.length = 0;
    await type('x');
    await sleep(200);
    assert.deepEqual(typed(), [], 'what is typed into the page reaches no terminal');
    // closing the other half: the documents move beside their terminal again
    await page.clickEl('[data-terminal-heading][data-side=right] button[aria-label="Close this side"]');
    await page.waitForEl('[data-docs-shell=side] iframe');
    assert.deepEqual(await halves(), []);
    assert.equal(await page.evaluate("document.querySelector('[data-terminal-heading] strong').textContent"), 'alpha');
  });

  await step('a project page takes the empty half; the sessions on it open in the other one', async () => {
    await page.clickEl('button[aria-label="Split view"]');
    await shows('alpha', '(empty)*');
    await page.clickEl('.folder-name', 'Site');
    await shows('alpha', '(page)*');
    await page.waitForEl('.project-page');
    const whole = await rectOf('.docs-panel[data-side=right]');
    assert.equal(whole.y, area.y, 'it reaches from the top to the bottom');
    await shot('pages-3-project');
    await page.clickEl('.docs-panel[data-side=right] .project-page .pp-title', 'gamma');
    await shows('gamma*', '(page)');
    await eventually(async () => assert.deepEqual(await keyboard(), ['left', true]));
    await page.goto(rig.relay.httpBase + '/', 0);
    await shows('gamma*', '(page)');
    await page.waitForEl('.docs-panel[data-side=right] .project-page');
  });

  const width = async (selector: string) => (await rectOf(selector)).width;
  const resize = (width: number) => page.s('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false });
  /** The document or page that can be read, wherever it is; its first heading */
  const reading = async () => (await text('.docs-panel .md-body h1, .docs-panel .project-page h1, .docs-panel .project-page h2')).split('\n')[0];

  await step('a window too narrow for two halves shows the current one as it is: the page', async () => {
    await click(middle(await rectOf('.docs-panel[data-side=right] .doc-tabs')));
    await shows('gamma', '(page)*');
    await resize(860);
    await eventually(async () => assert.equal(await width('[data-docs-shell=expanded]'), 860 - area.x));
    await shot('pages-3b-narrow');
    assert.equal(await page.evaluate("document.querySelector('.docs-panel[data-active=true] .project-page') !== null"), true);
    await resize(1440);
    await shows('gamma', '(page)*');
  });

  await step('a page whose session is closed beside it fills the window; the next session opens beside the page', async () => {
    await page.clickEl('[data-terminal-heading][data-side=left] button[aria-label="Close this side"]');
    await eventually(async () => assert.equal(await width('[data-docs-shell=expanded]'), area.width));
    await shot('pages-3c-page-alone');
    await page.goto(rig.relay.httpBase + '/', 0);
    await page.waitForEl('[data-docs-shell=expanded] .project-page');
    await page.clickEl('.sess-name', 'gamma');
    await page.waitForEl('[data-docs-shell=side] .project-page');
    assert.equal(await page.evaluate("document.querySelector('[data-terminal-heading] strong').textContent"), 'gamma');
    await typesInto('gamma');
  });

  await step('each half remembers which document its project page has open, also over a reload', async () => {
    await page.clickEl('button.view-pill', 'Docs');
    await menu('alpha', 'Open in split view');
    await shows('gamma', 'alpha*');
    await page.clickEl('.folder-name', 'Site');
    await shows('gamma', 'alpha+docs*');
    await page.clickEl('.docs-panel[data-side=right] .project-page a, .docs-panel[data-side=right] .project-page button', 'plan.md');
    await eventually(async () => assert.match(await text('.docs-panel[data-side=right] .md-body'), /pricing page/));
    // the same project in the other half starts at its own page
    await click(middle((await terminals())[0]));
    await shows('gamma*', 'alpha+docs');
    await page.clickEl('.folder-name', 'Site');
    await shows('gamma+docs*', 'alpha+docs');
    await page.waitForEl('.docs-panel[data-side=left] .project-page');
    assert.equal(await text('.docs-panel[data-side=left] .md-body h1'), '');
    await page.clickEl('.docs-panel[data-side=left] button[aria-label="Back to the terminal"]');
    await shows('gamma*', 'alpha+docs');
    await page.goto(rig.relay.httpBase + '/', 0);
    await eventually(async () => assert.match(await text('.docs-panel[data-side=right] .md-body'), /pricing page/));
    await shows('gamma*', 'alpha+docs');
    await terminalInItsFont(t, page);
    await typesInto('gamma');
    // a link names a document (Feishu leads back like this): in sight already it stays where it is, another one of the same project opens
    const { folderId, documentId } = await page.evaluate(`(() => {
      const [tab] = Object.values(JSON.parse(sessionStorage['hare-doc-tabs']).groups).flatMap(group => group.tabs).filter(tab => tab.navigation?.visits.length);
      return { folderId: tab.folderId, documentId: tab.navigation.visits[tab.navigation.index].documentId };
    })()`) as { folderId: string; documentId: string };
    link = (name: string) => `${rig.relay.httpBase}/?${new URLSearchParams({ panelFolder: folderId, panelDocument: documentId.replaceAll('plan.md', name) })}`;
    await page.goto(link('plan.md'), 0);
    await eventually(async () => assert.match(await text('.docs-panel[data-side=right] .md-body'), /pricing page/));
    await shows('gamma*', 'alpha+docs');
    await page.goto(link('README.md'), 0);
    await shows('gamma+docs*', 'alpha+docs');
    await eventually(async () => assert.equal((await text('.docs-panel[data-side=left] .md-body h1')).trim(), 'Site'));
    assert.match(await text('.docs-panel[data-side=right] .md-body'), /pricing page/);
    await page.clickEl('.docs-panel[data-side=left] button[aria-label="Back to the terminal"]');
    await shows('gamma*', 'alpha+docs');
    await click(middle(await rectOf('.docs-panel[data-side=right] .doc-tabs')));
    await page.clickEl('.docs-panel[data-side=right] button[aria-label="Back to the terminal"]');
    await shows('gamma', 'alpha*');
  });

  await step('a half whose last page is closed waits again; a page closed on purpose is not put beside the session', async () => {
    await page.clickEl('[data-terminal-heading][data-side=right] button[aria-label="Close this side"]');
    await shows();
    await page.clickEl('button[aria-label="Split view"]');
    await page.clickEl('.folder-name', 'Site');
    await shows('gamma', '(page)*');
    await page.clickEl('.docs-panel[data-side=right] .doc-tab-close');
    await shows('gamma', '(empty)*');
    // the folder of the only page is deleted: nothing is left to show there either
    await page.clickEl('.folder-name', 'Old');
    await shows('gamma', '(page)*');
    await page.evaluate(`[...document.querySelectorAll('.folder-name')].find(el => el.textContent === 'Old').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 200 }))`);
    await page.waitForEl('[role=menuitem]');
    await page.clickEl('[role=menuitem]', 'Delete folder');
    await page.waitForEl('[role=alertdialog]');
    await page.clickEl('[role=alertdialog] button', 'Delete');
    await shows('gamma', '(empty)*');
    await click(middle((await terminals())[0]));
    await shows('gamma*', '(empty)');
    await page.clickEl('.sess-name', 'beta');
    await shows('gamma', 'beta*');
    // too narrow for the half that waits, the project page is read over gamma: a session chosen on it still takes the waiting half
    await page.clickEl('[data-terminal-heading][data-side=right] button[aria-label="Close this side"]');
    await page.clickEl('button[aria-label="Split view"]');
    await shows('gamma', '(empty)*');
    await resize(860);
    await shows();
    await page.clickEl('button.view-pill', 'Docs');
    await page.evaluate(`document.querySelector('[data-docs-shell=expanded] .doc-tab-panel[data-active=true] .folder-document-header [aria-label="Back to list"]').click()`);
    await page.waitForEl('[data-docs-shell=expanded] .project-page');
    await page.evaluate("[...document.querySelectorAll('[data-docs-shell=expanded] .project-page .pp-title')].find(el => el.textContent === 'beta').click()");
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('[data-terminal-heading] strong')?.textContent"), 'beta'));
    await resize(1440);
    await shows('gamma+docs', 'beta*');
    // gamma has its documents open beside it when it is alone
    await page.clickEl('[data-terminal-heading][data-side=right] button[aria-label="Close this side"]');
    await page.waitForEl('[data-docs-shell=side]');
    await page.evaluate("document.querySelector('.docs-panel[data-active=true] [data-tab=list]').click()");
    await page.clickEl('button[aria-label="Split view"]');
    await page.clickEl('.folder-name', 'Site');
    await shows('gamma', '(page)*');
    await page.clickEl('.docs-panel[data-side=right] button[aria-label="Close this side"]');
    await page.waitForEl('[data-docs-shell=side]');
    const inFront = () => page.evaluate("document.querySelector('.docs-panel[data-active=true] [role=tab][aria-selected=true]').dataset.tab");
    assert.equal(await inFront(), 'list', 'its own list is in front, not that page');
    // nor after a reload, when it had been put away
    await page.clickEl('button[aria-label="Split view"]');
    await page.clickEl('.folder-name', 'Site');
    await shows('gamma', '(page)*');
    await page.clickEl('button.view-pill', 'Docs');
    await shows('gamma', '(empty)*');
    await page.goto(rig.relay.httpBase + '/', 0);
    await page.waitForEl('[data-docs-shell=side] .doc-tab');
    await sleep(300);
    assert.equal(await inFront(), 'list');
    await page.clickEl('button.view-pill', 'Docs');
  });

  await step('a link that names a document opens it beside the session in front, not beside every session', async () => {
    await page.evaluate("sessionStorage.removeItem('hare-show-panels')");   // no session has had its documents opened yet
    await page.goto(link('README.md'), 0);
    await page.waitForEl('[data-docs-shell=side] .md-body h1');
    await page.clickEl('.sess-name', 'beta');
    await eventually(async () => assert.deepEqual(await page.evaluate("[document.querySelector('[data-terminal-heading] strong').textContent, !!document.querySelector('[data-docs-shell=side]')]"), ['beta', false]));
    await page.clickEl('.sess-name', 'gamma');
    await page.waitForEl('[data-docs-shell=side] .md-body h1');
    await page.clickEl('button.view-pill', 'Docs');
  });

  await step('a click from one web page into the other selects the half', async () => {
    await menu('beta', 'Open in split view');
    for (const side of ['right', 'left']) {
      await click(middle((await terminals())[side === 'left' ? 0 : 1]));
      await page.clickEl('button.view-pill', 'Docs');
      await page.waitForEl(`.docs-panel[data-side=${side}][data-active=true]`);
      await page.evaluate(`document.querySelector('.docs-panel[data-side=${side}] [data-tab=list]').click()`);
      await page.waitForEl(`.docs-panel[data-side=${side}] [data-doc-path="page.html"]`);
      await page.clickEl(`.docs-panel[data-side=${side}] [data-doc-path="page.html"]`);
      await page.waitForEl(`.docs-panel[data-side=${side}] .doc-tab-panel[data-active=true] iframe`);
    }
    const frame = async (side: string) => middle(await rectOf(`.docs-panel[data-side=${side}] .doc-tab-panel[data-active=true] iframe`));
    await click(await frame('left'));
    await shows('gamma+docs*', 'beta+docs');
    await click(await frame('right'));
    await shows('gamma+docs', 'beta+docs*');
    await click(await frame('left'));
    await shows('gamma+docs*', 'beta+docs');
    await shot('pages-3d-two-web-pages');
    // back to one session beside a page, for the next step
    await page.clickEl('[data-terminal-heading][data-side=right] button[aria-label="Close this side"]');
    await page.waitForEl('[data-docs-shell=side]');
    await page.clickEl('button.view-pill', 'Docs');
    await page.clickEl('button[aria-label="Split view"]');
    await page.clickEl('.folder-name', 'Site');
    await shows('gamma', '(page)*');
    await page.clickEl('.sess-name', 'gamma');
    await shows('gamma*', '(page)');
  });

  await step('a document an agent opens announces itself on top of its own half', async () => {
    await terminalInItsFont(t, page);
    await eventually(async () => assert.deepEqual(await keyboard(), ['left', true]));
    await sleep(400);
    const [before] = await terminals();
    sent.length = 0;
    // not spawnSync: the relay that answers it lives in this process
    await promisify(execFile)(process.execPath, [CLI, 'show', path.join(repo, 'plan.md'), '--title', 'The plan'], { env: rig.env({ ZMX_DIR: zmx.dir, ZMX_SESSION: 'gamma' }), timeout: 30_000 });
    await page.waitForEl('[data-show-banner]');
    assert.equal(await page.evaluate("document.querySelector('[data-show-banner]').dataset.side"), 'left');
    assert.deepEqual((await terminals())[0], before, 'the terminal keeps its size');
    await shot('pages-4-banner');
    await quiet();
    await page.evaluate("document.querySelector('[data-show-banner] button').click()");
    await shows('gamma+docs*', '(page)');
    await eventually(async () => assert.match(await text('.docs-panel[data-side=left]'), /pricing page/));
    await shot('pages-5-both');
  });
  assert.deepEqual(page.logs.filter((entry: { type: string }) => entry.type === 'exception' || entry.type === 'error'), []);
});
