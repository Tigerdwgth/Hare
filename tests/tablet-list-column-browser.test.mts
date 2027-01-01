// tests/tablet-list-column-browser.test.mts — 大平板上会话列表站在左边一列（docs/split-view.md）：真 Chrome 按 iPad 的窗口大小、用手指点，真 relay、真 daemon、真会话。
// 看的是排版：终端、整页、面板、分隔条都从列表的右边算起；列表来来去去，终端和网页还是原来那个。规则在 packages/server/frontend/tests/tablet-list-column.test.jsx。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason } from './helpers/split-page.mts';
import { GAP, tabletPage } from './helpers/tablet-page.mts';

const COLUMN = 320;

test('The session list beside the terminal on a large tablet', { skip: skipReason() }, async t => {
  const tablet = await tabletPage(t, ['alpha', 'beta', 'gamma']);
  const { page, eventually, rectOf, step, shot, terminals, markTerminals, sameTerminals, press, shows, swipe, device } = tablet;
  const has = (selector: string) => page.evaluate(`!!document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`) as Promise<boolean>;
  const at = (selector: string, x: number, y: number, width: number, height: number) => eventually(async () => assert.deepEqual(await rectOf(selector), { x, y, width, height }, selector));
  const terminalAt = (x: number, width: number) => eventually(async () => { const [first] = await terminals(); assert.deepEqual([first?.x, first?.width], [x + 4, width - 8]); });
  /** Whether the box for the text and the keys share a line */
  const inOneRow = (expected: boolean) => eventually(async () => assert.equal(await page.evaluate(`(() => { const [text, keys] = ['.mobile-terminal-composer', '.mobile-terminal-keys'].map(name => document.querySelector(name).getBoundingClientRect()); return text.bottom > keys.top && keys.left >= text.right; })()`), expected));
  await device(1210, 834);
  await tablet.open();

  await step('11 inches on its side: a session picked in the list opens beside it, as wide as what is left', async () => {
    await shows('(empty)');
    await press('.mobile-column .sess-name', 'alpha');
    await shows('alpha');
    await terminalInItsFont(t, page);
    await at('.mobile-column', 0, 0, COLUMN, 834);
    await at('.mobile-list-head', 0, 0, COLUMN - 1, 47);
    await at('.mobile-header', COLUMN, 0, 1210 - COLUMN, 47);
    await terminalAt(COLUMN, 1210 - COLUMN);
    await inOneRow(true);
    await shot('column-1');
  });

  await step('the menu button puts the list away and back; the terminal stays the same one', async () => {
    await markTerminals();
    await press('button', 'Sessions');
    await terminalAt(0, 1210);
    assert.equal(await has('.mobile-column'), false);
    await press('button', 'Sessions');
    await terminalAt(COLUMN, 1210 - COLUMN);
    assert.equal(await sameTerminals(), true);
  });

  await step('pages and sheets cover what is beside the list, settings the whole screen', async () => {
    await press('.mobile-header button', 'More');
    await eventually(async () => { const { x, width } = await rectOf('[role=dialog]'); assert.ok(x >= COLUMN && x + width <= 1210, `${x}, ${width}`); });
    await press('[role=dialog] button', 'Usage');
    await at('.mobile-usage', COLUMN, 47, 1210 - COLUMN, 834 - 47);
    await press('.mobile-column [data-folder-id] button', 'Site');
    await at('[data-project-page]', COLUMN, 0, 1210 - COLUMN, 834);
    assert.equal(await has('.mobile-usage'), false);
    await shot('column-2-project');
    await press('.mobile-column .sess-name', 'alpha');
    await shows('alpha');
    await press('.mobile-header button', 'More');
    await press('[role=dialog] button', 'Settings');
    await eventually(async () => assert.equal(await page.evaluate("document.elementFromPoint(40, 400).closest('.mobile-column')"), null));
    // what is being told lies on top of them
    await page.evaluate("void (location.hash = '#open=workbox%3A%3Anobody')");
    await eventually(async () => assert.equal(await page.evaluate(`(() => {
      const notice = [...document.querySelectorAll('[role=status]')].find(el => el.textContent.includes('nobody')), { x, y, width, height } = notice.getBoundingClientRect();
      return x >= ${COLUMN} && notice.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    })()`), true));
    await shot('column-3-settings');
    await page.evaluate("void (location.hash = '#open=workbox%3A%3Aalpha')");
    await shows('alpha');
    await eventually(async () => assert.equal(await page.evaluate("document.body.innerText.includes('nobody')"), false));
  });

  await step('the menu of a session and what it opens stay within the list', async () => {
    const inTheList = async () => { await page.waitForEl('[role=dialog]'); const { x, width } = await rectOf('[role=dialog]'); assert.deepEqual([x, width], [0, COLUMN - 1]); };
    await press('.mobile-column [data-row$="beta"] button', 'Session actions');
    await inTheList();
    await shot('column-3-menu');
    await press('[role=dialog] button', 'Rename');
    await page.waitForEl('[role=dialog] input');
    await inTheList();
    await press('[role=dialog] button', 'Cancel');
    await shows('alpha');
  });

  await step('a camera at the left edge: the list goes on behind it, and so does what dims it; both keep clear of it once', async () => {
    const CAMERA = 36;
    const insets = (left: number) => page.s('Emulation.setSafeAreaInsetsOverride', { insets: { left, leftMax: left } });
    await insets(CAMERA);
    await at('.mobile-column', 0, 0, CAMERA + COLUMN, 834);
    await at('.mobile-header', CAMERA + COLUMN, 0, 1210 - CAMERA - COLUMN, 47);
    await terminalAt(CAMERA + COLUMN, 1210 - CAMERA - COLUMN);
    assert.equal((await rectOf('.mobile-column [data-row$="beta"]')).x, CAMERA);
    await press('.mobile-column [data-row$="beta"] button', 'Session actions');
    await page.waitForEl('[role=dialog]');
    await at('.mobile-column .hare-fade', 0, 0, CAMERA + COLUMN - 1, 834);
    assert.equal(await page.evaluate("[...document.querySelectorAll('[role=dialog] button')].find(el => el.textContent.startsWith('Rename')).getBoundingClientRect().x"), CAMERA);
    await shot('column-3-camera');
    await press('[role=dialog] button', 'Cancel');
    await insets(0);
    await at('.mobile-column', 0, 0, COLUMN, 834);
  });

  await step('no room for the list beside two halves: it steps aside until there is one again', async () => {
    await press('button', 'Split view');
    await shows('alpha', '(list)*');
    assert.equal(await has('.mobile-column'), false);
    const half = (1210 - GAP) / 2;
    await at('.mobile-side .mobile-session-list', half + GAP, 47, half, 834 - 47);
    await press('button', 'Close this side', 'right');
    await shows('alpha');
    await terminalAt(COLUMN, 1210 - COLUMN);
    assert.equal(await sameTerminals(), true);
  });

  await step('13 inches: it stays beside two halves; the border and the bars count from its right edge', async () => {
    await device(1376, 1032);
    const half = (1376 - COLUMN - GAP) / 2, right = COLUMN + half + GAP, border = COLUMN + half + GAP / 2;
    const borderRests = () => eventually(async () => assert.equal(middle(await rectOf('.tablet-divider')).x, border));
    await press('button', 'Split view');
    await shows('alpha', '(empty)*');
    await press('.mobile-column .sess-name', 'beta');
    await shows('alpha', 'beta*');
    await eventually(async () => assert.deepEqual((await terminals()).map(({ x, width }) => [x, width]), [[COLUMN + 4, half - 8], [right + 4, half - 8]]));
    await borderRests();
    await shot('column-4-halves');
    // dragged within its own half it stays, over to the other one the two change places, and the keyboard is where the dragged one is
    const bar = (side: string) => rectOf(`.mobile-header[data-side=${side}] strong`);
    await swipe(middle(await bar('left')), { x: COLUMN + half - 60, y: 300 });
    await shows('alpha', 'beta*');
    await swipe(middle(await bar('left')), { x: right + 60, y: 300 });
    await shows('beta', 'alpha*');
    // documents cover their own half, from the edge of it
    await press('button', 'Docs', 'left');
    await shows('(docs)*', 'alpha');
    await at('.session-show', COLUMN, 0, half, 1032);
    await press('.doc-tabs-back', null, 'left');
    // a quarter of what is beside the list, not of the window, closes a side
    const quarter = (1376 - COLUMN) / 4;
    await swipe({ x: border, y: 516 }, { x: border - quarter + 12, y: 516 });
    await borderRests();
    await shows('beta*', 'alpha');
    await swipe({ x: border, y: 516 }, { x: border - quarter - 12, y: 516 });
    await shows('alpha');
    await terminalAt(COLUMN, 1376 - COLUMN);
  });

  await step('a page in an iframe is not loaded again when the list goes and comes', async () => {
    const loads = () => page.evaluate('loads') as Promise<number>;
    await page.evaluate("void (window.loads = 0, document.addEventListener('load', ({ target }) => { if (target.tagName === 'IFRAME') loads++; }, true))");
    await press('button', 'Docs');
    await shows('alpha', '(docs)*');
    await press('.session-show button[title^="page.html"]', null, 'right');
    await eventually(async () => assert.equal(await loads(), 1));
    await press('button', 'Sessions', 'left');
    await at('.session-show', (1376 + GAP) / 2, 0, (1376 - GAP) / 2, 1032);
    await press('button', 'Sessions', 'left');
    await at('.session-show', (1376 + COLUMN + GAP) / 2, 0, (1376 - COLUMN - GAP) / 2, 1032);
    assert.equal(await loads(), 1);
    await press('button', 'Docs', 'left');
    await shows('alpha');
  });

  await step('an older iPad: beside the list the box for the text and the keys are two rows, without it or in a low window one', async () => {
    await device(1024, 768);
    await terminalAt(COLUMN, 1024 - COLUMN);
    await inOneRow(false);
    await shot('column-5-1024');
    await device(1024, 768, 400);
    await inOneRow(true);
    await device(1024, 768);
    await inOneRow(false);
    await press('button', 'Sessions');
    await terminalAt(0, 1024);
    await inOneRow(true);
    await press('button', 'Sessions');
  });

  await step('the keyboard on the screen takes its height from the list, too', async () => {
    await device(1210, 834, 440);
    await at('.mobile-column', 0, 0, COLUMN, 440);
    await shot('column-6-keyboard');
    await device(1210, 834);
    await at('.mobile-column', 0, 0, COLUMN, 834);
  });

  await step('turned while a new session is being filled in: the form stays as it is, with the keyboard; the list goes once it is done', async () => {
    await press('button', 'New');
    await page.waitForEl('input[name=cwd]');
    await page.evaluate("void (window.field = document.querySelector('input[name=cwd]'), field.focus(), field.select())");
    await tablet.type('/work/half');
    await device(834, 1210);
    await at('.mobile-column', 0, 0, COLUMN, 1210);
    await terminalAt(COLUMN, 834 - COLUMN);
    assert.deepEqual(await page.evaluate("[field.isConnected, field.value, document.activeElement === field]"), [true, '/work/half', true]);
    await shot('column-7-filling');
    await press('button', 'Cancel');
    await terminalAt(0, 834);
    await device(1210, 834);
    await terminalAt(COLUMN, 1210 - COLUMN);
  });

  await step('held upright it is a drawer again, closed', async () => {
    await device(834, 1210);
    await terminalAt(0, 834);
    assert.equal(await has('.mobile-session-list'), false);
    await press('button', 'Sessions');
    await eventually(async () => assert.equal((await rectOf('.mobile-list')).width, 360));
    assert.equal(await sameTerminals(), true);
  });
  assert.deepEqual(page.logs.filter((entry: { type: string }) => entry.type === 'exception' || entry.type === 'error'), []);
});
