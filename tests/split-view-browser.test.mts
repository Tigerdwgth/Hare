// tests/split-view-browser.test.mts — 左右分屏（docs/split-view.md）：真 Chrome、真 relay、真 daemon、三个真会话。
// 开始分屏、键盘跟着点的那一半走、菜单和拖动、分隔条、刷新、收起；终端在这当中不重建、不重开，宽度每次最多变一次。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason, splitDriver, splitRig, type Point, type Rect } from './helpers/split-page.mts';

const NAMES = ['alpha', 'beta', 'gamma'];

test('Split view: two sessions side by side in the desktop page', { skip: skipReason() }, async t => {
  const { rig, zmx, browser, page } = await splitRig(t, NAMES, { width: 1280, height: 800 });
  const { sent, eventually, halves, rectOf, row, mouse, hover, click, step, shot, shows, terminals, keyboard, markTerminals, sameTerminals,
    watchStyles, restyled, drag, offers, press, type, typed, widths, menu } = splitDriver(t, page);

  await page.goto(rig.relay.httpBase + '/', 0);
  await eventually(async () => assert.equal(await page.evaluate("document.querySelectorAll('.sess-name').length"), 3));
  await page.clickEl('.sess-name', 'alpha');
  await terminalInItsFont(t, page);
  await eventually(async () => assert.deepEqual(await keyboard(), [null, true]));
  const [whole] = await terminals();

  await step('the button leaves the session on the left and waits for the other one on the right', async () => {
    assert.equal(await markTerminals(), 1);
    sent.length = 0;
    await page.clickEl('button[aria-label="Split view"]');
    await shows('alpha', '(empty)*');
    assert.deepEqual(await keyboard(), ['right', false], 'the keyboard has left alpha');
    const { alpha } = await widths('alpha');
    assert.equal(alpha.length, 1, 'one new width');
    await shot('split-1-empty');
    await type('x');
    await page.clickEl('.sess-name', 'beta');
    await shows('alpha', 'beta*');
    await eventually(async () => assert.deepEqual(await keyboard(), ['right', true]));
    const [left, right] = await terminals();
    assert.deepEqual([left.side, right.side], ['left', 'right']);
    assert.ok(Math.abs(left.width - right.width) <= 1 && Math.abs(left.height - right.height) <= 1, JSON.stringify([left, right]));
    assert.ok(left.width * 2 <= whole.width && left.height === whole.height, JSON.stringify([left, whole]));
    assert.equal(await sameTerminals(), true);
    assert.deepEqual(typed(), [], 'what was typed into the empty half went nowhere');
    await shot('split-2-two-sessions');
  });

  await step('the keyboard goes where the pointer goes, also through a key of the toolbar', async () => {
    const [left, right] = await terminals();
    sent.length = 0;
    await click(middle(left));
    await shows('alpha*', 'beta');
    await type('a');
    await click(middle(right));
    await shows('alpha', 'beta*');
    await type('b');
    await eventually(() => assert.deepEqual(typed(), ['alpha:a', 'beta:b']));
    // a toolbar key keeps the focus where it was: in the other half that would send the next letters to beta
    const escape = await page.evaluate("(() => { const { x, y, width, height } = [...document.querySelectorAll('[data-side=left] button')].find(button => button.textContent.trim() === 'Esc').getBoundingClientRect(); return { x, y, width, height }; })()") as Rect;
    sent.length = 0;
    await click(middle(escape));
    await shows('alpha*', 'beta');
    assert.deepEqual(await keyboard(), ['left', true]);
    await type('c');
    await eventually(() => assert.deepEqual(typed(), ['alpha:\x1b', 'alpha:c']));
    // the title row belongs to its half as well
    await click(middle(await rectOf('[data-terminal-heading][data-side=right] strong')));
    await shows('alpha', 'beta*');
    assert.deepEqual(await keyboard(), ['right', true]);
    // turning the wheel over the other half scrolls it and changes nothing else
    await page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', ...middle(left), deltaX: 0, deltaY: -200 });
    await sleep(200);
    assert.deepEqual(await halves(), ['alpha', 'beta*']);
    assert.deepEqual(await keyboard(), ['right', true]);
  });

  await step('the list acts on the half with the keyboard; a session that is already there is only selected', async () => {
    assert.equal(await markTerminals(), 2);
    sent.length = 0;
    await page.clickEl('.sess-name', 'alpha');
    await shows('alpha*', 'beta');
    await eventually(async () => assert.deepEqual(await keyboard(), ['left', true]));
    await page.clickEl('.sess-name', 'gamma');
    await shows('gamma*', 'beta');
    await eventually(async () => assert.deepEqual(await keyboard(), ['left', true]));
    await menu('alpha', 'Open in split view');
    await shows('gamma', 'alpha*');
    await eventually(async () => assert.deepEqual(await keyboard(), ['right', true]));
    await sleep(400);   // each terminal announces its size when it appears
    sent.length = 0;
    await menu('gamma', 'Swap sides');
    await shows('alpha*', 'gamma');
    await sleep(400);
    assert.deepEqual(sent.filter(message => /^(terminal_resize|open_terminal|close_terminal)$/.test(message.type)), [], 'equal halves change places without a new size');
    assert.deepEqual(await keyboard(), ['left', true], 'the keyboard stays with its session');
    assert.equal(await sameTerminals(), true);
    await shot('split-3-swapped');
  });

  await step('the divider: both sides follow it, each terminal is laid out anew once, and the edge closes a half', async () => {
    const at = middle(await rectOf('.split-divider')), wider = { x: at.x + 150, y: at.y };
    const follows = async () => { const [left, right] = await terminals(); assert.ok(Math.abs(left.width - right.width - 300) <= 4, JSON.stringify([left, right])); };
    await hover(at);   // off the list, whose rows show more under the pointer
    await sleep(100);
    await watchStyles();
    sent.length = 0;
    await drag(at, { x: at.x + 60, y: at.y }, false);
    // a hand that hesitates on the way has not let go yet
    for (const x of [90, 120, 150]) { await sleep(150); await mouse('mouseMoved', { x: at.x + x, y: at.y }); }
    await eventually(follows);
    await sleep(150);
    assert.deepEqual(await restyled(), ['split-row'], 'a drag changes one style of one element');
    assert.deepEqual(sent.filter(message => message.type === 'terminal_resize'), [], 'the programs are left alone while the button is down');
    await shot('split-4-dragging');
    await mouse('mouseReleased', wider);
    const { alpha, gamma } = await widths('alpha', 'gamma');
    assert.equal(alpha.length + gamma.length, 2, JSON.stringify({ alpha, gamma }));
    assert.equal(sent.filter(message => message.type === 'terminal_resize').length, 2, 'one new size for each');
    await follows();
    assert.deepEqual(await keyboard(), ['left', true]);

    const now = middle(await rectOf('.split-divider'));
    await click(now);
    await click(now, 'left', 2);
    await eventually(async () => { const [a, b] = await terminals(); assert.ok(Math.abs(a.width - b.width) <= 1); });
    await page.evaluate("document.querySelector('.split-divider').focus()");
    await press('ArrowLeft');
    await eventually(async () => { const [a, b] = await terminals(); assert.ok(Math.abs(b.width - a.width - 32) <= 2, JSON.stringify([a, b])); });

    const from = middle(await rectOf('.split-divider'));
    await drag(from, { x: 1275, y: from.y }, false);
    await offers(/^Release to close this side$/);
    await shot('split-5-closing');
    await mouse('mouseReleased', { x: 1275, y: from.y });
    await eventually(async () => assert.deepEqual((await terminals()).map(({ side, width }) => [side, width]), [[null, whole.width]]));
    assert.equal(await page.evaluate("document.querySelector('[data-terminal-heading] strong').textContent"), 'alpha');
    await eventually(async () => assert.deepEqual(await keyboard(), [null, true]));
    assert.deepEqual(zmx.names().sort(), NAMES, 'gamma keeps running');
  });

  await step('dragging a session from the list onto a half; Escape puts it back', async () => {
    const [terminal] = await terminals(), from = middle(await row('beta'));
    const onLeft = { x: terminal.x + terminal.width / 4, y: middle(terminal).y };
    await drag(from, onLeft, false);
    await offers(/left.*beta/);
    await shot('split-6-drop');
    await press('Escape');
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.split-drop')"), null));
    await mouse('mouseReleased', onLeft);
    await sleep(200);
    assert.deepEqual(await halves(), []);
    await drag(from, onLeft, false);
    await offers(/left.*beta/);
    await mouse('mouseReleased', onLeft);
    await shows('beta*', 'alpha');
    await eventually(async () => assert.deepEqual(await keyboard(), ['left', true]));
    assert.deepEqual(typed().filter(key => key.includes('\x1b')), [], 'Escape reached no terminal');
  });

  await step('a reload brings both halves back, a narrow window shows the one with the keyboard', async () => {
    const [left, right] = await terminals();
    await click(middle(right));
    await shows('beta', 'alpha*');
    await page.goto(rig.relay.httpBase + '/', 0);
    await shows('beta', 'alpha*');
    await eventually(async () => assert.deepEqual((await terminals()).map(({ width }) => width), [left.width, right.width]));
    await eventually(async () => assert.deepEqual(await keyboard(), ['right', true]));
    await page.s('Emulation.setDeviceMetricsOverride', { width: 860, height: 800, deviceScaleFactor: 1, mobile: false });
    await eventually(async () => assert.deepEqual((await terminals()).map(({ side }) => side), [null]));
    assert.equal(await page.evaluate("document.querySelector('[data-terminal-heading] strong').textContent"), 'alpha');
    assert.equal(await page.evaluate("document.querySelector('button[aria-label=\"Split view\"]')"), null, 'no room for two');
    await page.s('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await shows('beta', 'alpha*');
  });

  await step('with the tabs on top: the other half is marked there too, and a tab can be dragged onto a half', async () => {
    const tabs = () => page.evaluate(`[...document.querySelectorAll('.session-tab')].map(tab => tab.querySelector('.session-tab-name').textContent + (tab.dataset.active === 'true' ? '*' : '') + (tab.dataset.beside === 'true' ? '+' : ''))`);
    await page.evaluate("localStorage.setItem('sessionTabsPosition', 'top')");
    await page.goto(rig.relay.httpBase + '/', 0);
    await shows('beta', 'alpha*');
    await page.waitForEl('.session-tab');
    assert.deepEqual(await tabs(), ['alpha*', 'beta+', 'gamma']);
    const [left] = await terminals(), at = await rectOf('.session-tab:nth-child(3)'), from = middle(at);
    await drag(from, middle(left), false);
    await offers(/left.*gamma/);
    await eventually(async () => assert.deepEqual(await rectOf('.session-tab:nth-child(3)'), at, 'it is back in its place among the tabs'));
    await shot('split-7-tab');
    await mouse('mouseReleased', middle(left));
    await shows('gamma*', 'alpha');
    assert.deepEqual(await tabs(), ['alpha+', 'beta', 'gamma*'], 'the tabs keep their order');
    await eventually(async () => assert.deepEqual(await keyboard(), ['left', true]));
    await sleep(100);   // for 50 ms after a drag a click still belongs to it
    await page.clickEl('.session-tab [role=tab]', 'beta');
    await shows('beta*', 'alpha');
    await page.evaluate("localStorage.removeItem('sessionTabsPosition')");
    await page.goto(rig.relay.httpBase + '/', 0);
    await shows('beta*', 'alpha');
  });

  await step('a finger: a tap selects a half, a swipe does not, and the keyboard on the screen never comes up by itself', async () => {
    const tablet = await browser.newPage({ width: 1180, height: 820, mobile: true, signal: t.signal });
    const on = splitDriver(t, tablet);
    const touch = async (...points: Point[]) => {
      await tablet.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [points[0]] });
      for (const point of points.slice(1)) await tablet.s('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point] });
      await tablet.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    const field = () => tablet.evaluate("document.activeElement.matches('textarea, input') ? document.activeElement.closest('[data-side]')?.dataset.side ?? 'elsewhere' : null");
    await tablet.goto(rig.relay.httpBase + '/', 0);
    await tablet.waitForEl('.sess-name');
    await tablet.clickEl('.sess-name', 'alpha');
    await tablet.waitForEl('.xterm');
    await tablet.clickEl('button[aria-label="Split view"]');
    await on.shows('alpha', '(empty)*');
    await tablet.clickEl('.sess-name', 'beta');
    await on.shows('alpha', 'beta*');
    await on.eventually(async () => assert.equal((await on.terminals()).length, 2));
    const [left, right] = await on.terminals();
    assert.equal(await field(), null);
    const from = middle(left);
    await touch(from, { x: from.x, y: from.y - 40 }, { x: from.x, y: from.y - 120 });
    await sleep(200);
    assert.deepEqual(await on.halves(), ['alpha', 'beta*']);
    await tablet.evaluate("document.querySelector('[data-side=right] textarea:not(.xterm-helper-textarea)').focus()");
    assert.equal(await field(), 'right');
    // a key of the other half: what is typed next belongs to its session, and the keyboard on the screen stays up
    const escape = await tablet.evaluate("(() => { const { x, y, width, height } = [...document.querySelectorAll('[data-side=left] button')].find(button => button.textContent.trim() === 'Esc').getBoundingClientRect(); return { x, y, width, height }; })()") as Rect;
    await touch(middle(escape));
    await on.shows('alpha*', 'beta');
    await on.eventually(async () => assert.equal(await field(), 'left'));
    await tablet.evaluate('document.activeElement.blur()');
    await touch(middle(await on.rectOf('[data-terminal-heading][data-side=right] strong')));
    await on.shows('alpha', 'beta*');
    await sleep(200);
    assert.equal(await field(), null, 'nobody was typing, so no field is selected');
    assert.ok(right.width >= 320);
    if (process.env.SHOTS) await on.shot('split-8-touch');
    await tablet.close();
  });

  await step('the other half takes the whole width when a half is closed, its tab is closed, or its session is stopped', async () => {
    const onlyAlpha = async () => {
      await eventually(async () => assert.deepEqual((await terminals()).map(({ side, width }) => [side, width]), [[null, whole.width]]));
      assert.equal(await page.evaluate("document.querySelector('[data-terminal-heading] strong').textContent"), 'alpha');
      await eventually(async () => assert.deepEqual(await keyboard(), [null, true]));
    };
    await page.clickEl('[data-terminal-heading][data-side=left] button[aria-label="Close this side"]');
    await onlyAlpha();
    await menu('beta', 'Open in split view');
    await shows('alpha', 'beta*');
    await page.clickEl('.sess-item[data-session-key$="beta"] button[aria-label="Close this tab (the process keeps running)"]');
    await onlyAlpha();
    assert.deepEqual(zmx.names().sort(), NAMES, 'nothing has been stopped so far');
    await menu('beta', 'Open in split view');
    await shows('alpha', 'beta*');
    await page.clickEl('[data-terminal-heading][data-side=right] button[aria-label="Stop session"]');
    await page.waitForEl('[role=dialog], [role=alertdialog]');
    await page.clickEl('[role=dialog] button, [role=alertdialog] button', 'Stop');
    await onlyAlpha();
    assert.deepEqual(zmx.names().sort(), ['alpha', 'gamma']);
  });
  assert.deepEqual(page.logs.filter((entry: { type: string }) => entry.type === 'exception' || entry.type === 'error'), []);
});
