// tests/split-view-tablet-browser.test.mts — 平板横着拿时的左右分屏（docs/split-view.md）：真 Chrome 按平板的屏幕、用手指点，真 relay、真 daemon、真会话。
// 每一半是一台完整的手机：自己的顶栏、列表、文档页和底部面板，都只在自己那一半里；固定各一半，分隔条点一下配对、拖到边上收起；竖过来只剩一半。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason, type Rect } from './helpers/split-page.mts';
import { along, GAP, HALF, tabletPage, WIDTH, within } from './helpers/tablet-page.mts';

test('Split view on a tablet: two phones side by side', { skip: skipReason() }, async t => {
  const tablet = await tabletPage(t, ['alpha', 'beta', 'gamma']);
  const { page, sent, eventually, rectOf, step, shot, terminals, markTerminals, sameTerminals, type, typed, offers, touch, touchMove, lift, tap, press, shows, field, focusField, blur, rig, zmx } = tablet;
  await tablet.open();
  await press('.sess-name', 'alpha');
  await terminalInItsFont(t, page);
  await shows('alpha');

  // one file, one relay: auth.js opens its database once per process (tests/helpers/real-relay.js), so these steps
  // cannot be a test of their own here
  await step('the header: documents beside the session, and a jump to the one that needs you', async () => {
    await press('button', 'Docs');
    await shows('alpha', '(docs)*');
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.mobile-header[data-side=left] .tablet-header-docs')?.getAttribute('aria-pressed')"), 'true'));
    await press('button', 'Docs', 'left');
    await shows('alpha');
    // the same for the project of the session, by its name; in half a screen there is no room for that name
    await press('button', 'Project Site');
    await shows('alpha', '(project)*');
    assert.equal(await page.evaluate("document.querySelector('.tablet-header-project').checkVisibility()"), false);
    await press('[data-project-page] button', 'Back', 'right');
    await shows('alpha');
    await blur();
    assert.equal(await page.evaluate("!!document.querySelector('.tablet-header-waiting')"), false, 'nothing needs the user');
    rig.hookFrom({ ZMX_SESSION: 'beta', ZMX_DIR: zmx.dir }, { hook_event_name: 'PermissionRequest', session_id: 'conversation-beta' });
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.tablet-header-count')?.textContent"), '1'));
    await press('.tablet-header-waiting', null);
    await shows('beta');
    assert.equal(await page.evaluate("!!document.querySelector('.tablet-header-waiting')"), false, 'beta is on screen now, and nothing else needs the user');
    await press('button', 'Sessions');
    await press('.sess-name', 'alpha');
    await shows('alpha');
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.tablet-header-count')?.textContent"), '1'));
    // Interrupt and not Stop: a finished turn nobody has read needs the user too, and the steps below look for one row called beta
    rig.hookFrom({ ZMX_SESSION: 'beta', ZMX_DIR: zmx.dir }, { hook_event_name: 'Interrupt', session_id: 'conversation-beta' });
    await eventually(async () => assert.equal(await page.evaluate("!!document.querySelector('.tablet-header-waiting')"), false));
    await blur();
  });
  assert.equal((await terminals())[0].width, WIDTH - 8);

  await step('the button leaves the session on the left; the right half is a session list until one is picked there', async () => {
    await sleep(400);
    await markTerminals();
    sent.length = 0;
    await press('button', 'Split view');
    await shows('alpha', '(list)*');
    const [left] = await terminals();
    within(left, 'left');
    within(await rectOf('.mobile-side .mobile-session-list'), 'right');
    assert.equal((await rectOf('.mobile-side .mobile-session-list')).width, HALF);
    await shot('tablet-1-list');
    await press('.sess-name', 'beta', 'right');
    await shows('alpha', 'beta*');
    await eventually(async () => {
      const [a, b] = await terminals();
      assert.deepEqual([b?.width, b?.y, b?.height], [a.width, a.y, a.height]);
    });
    for (const part of ['.mobile-header', '.mobile-terminal']) {
      const [a, b] = [await rectOf(`${part}[data-side=left]`), await rectOf(`${part}[data-side=right]`)];
      assert.deepEqual([a.x, a.width, b.x, b.width], [0, HALF, HALF + GAP, HALF], part);
    }
    assert.equal(await field(), null, 'the keyboard on the screen stays down');
    assert.equal(await sameTerminals(), true);
    await sleep(400);
    assert.equal(new Set(sent.filter(message => message.type === 'terminal_resize' && message.sessionId === 'alpha').map(message => message.cols)).size, 1, 'laid out anew once');
    await shot('tablet-2-both');
  });

  await step('what is typed goes to the half that was touched last, and the keyboard on the screen stays up', async () => {
    await focusField('right');
    assert.equal(await field(), 'right');
    const [left] = await terminals();
    await tap(middle(left));
    await shows('alpha*', 'beta');
    await eventually(async () => assert.equal(await field(), 'left'));
    sent.length = 0;
    await type('pwd');
    await press('.mobile-send', null, 'left');
    await eventually(() => assert.match(typed().join(''), /^alpha:pwd/));
    // the name of a half stands for it: the keyboard follows there and back, and is not put away
    for (const side of ['right', 'left', 'left'] as const) {
      await tap(middle(await rectOf(`.mobile-header[data-side=${side}] strong`)));
      await eventually(async () => assert.equal(await field(), side));
      await sleep(50);
      assert.equal(await field(), side);
    }
    await press('.mobile-key', 'Esc', 'right');
    await shows('alpha', 'beta*');
    await eventually(async () => assert.equal(await field(), 'right'));
    // a swipe through the text of the other half reads it, nothing else
    await touch(...along(middle(left), { x: middle(left).x, y: middle(left).y - 150 }));
    await lift();
    await sleep(150);
    await shows('alpha', 'beta*');
    await blur();
  });

  await step('the list, the menu and the panel of keys of a half stay inside it', async () => {
    await press('button', 'Sessions', 'left');
    await page.waitForEl('.mobile-side[data-side=left] .mobile-session-list');
    within(await rectOf('.mobile-side[data-side=left] .mobile-session-list'), 'left');
    await shot('tablet-3-drawer');
    await press('.sess-name', 'gamma', 'left');
    await shows('gamma*', 'beta');
    await press('.mobile-header button', 'More', 'right');
    await page.waitForEl('.mobile-half[data-side=right] [role=dialog]');
    within(await rectOf('.mobile-half[data-side=right] [role=dialog]'), 'right');
    await shot('tablet-4-menu');
    // a tap beside the menu only closes it, in the other half too
    await shows('gamma', 'beta*');
    for (const half of [1, 0]) {
      await tap(middle((await terminals())[half]));
      await eventually(async () => assert.equal(await page.evaluate("document.querySelector('[role=dialog]')"), null));
      await shows('gamma', 'beta*');
      if (half) await press('.mobile-header button', 'More', 'right');
    }
    await press('.mobile-terminal-keys > button', 'More', 'left');
    await page.waitForEl('.mobile-more-panel');
    await eventually(async () => assert.equal(await page.evaluate("[...document.querySelectorAll('.mobile-more-panel')].filter(el => el.checkVisibility()).length"), 1));
    const panel = await page.evaluate("(() => { const { x, y, width, height } = [...document.querySelectorAll('.mobile-more-panel')].find(el => el.checkVisibility()).getBoundingClientRect(); return { x, y, width, height }; })()") as Rect;
    within(panel, 'left');
    await shot('tablet-5-keys');
    // with the panel open a tap on the other half only closes it
    const [, right] = await terminals();
    await tap(middle(right));
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.mobile-more-layer:popover-open')"), null));
    await shows('gamma*', 'beta');
    await tap(middle(right));
    await shows('gamma', 'beta*');
  });

  await step('dragging a header across swaps the two, and what is typed goes along with the one that was dragged', async () => {
    await markTerminals();
    const from = middle(await rectOf('.mobile-header[data-side=left] strong')), to = { x: WIDTH - 200, y: 300 };
    // a finger that rests first picks no words and opens no menu; taken away by the system halfway: nothing has happened
    await touch(from);
    await sleep(700);
    await touchMove(...along(from, to));
    await offers(/right.*gamma/);
    assert.equal(await page.evaluate("getSelection().toString()"), '');
    await touchMove({ x: WIDTH - 3, y: 300 });
    await eventually(async () => {
      const held = await rectOf('.tablet-held'), end = held.x + held.width;
      assert.ok(end > WIDTH - 20 && end < WIDTH, `the name stops at the edge: ${JSON.stringify(held)}`);
    });
    await shot('tablet-6-swap');
    await tablet.cancelTouch();
    await eventually(async () => assert.equal(await page.evaluate("document.querySelector('.tablet-held')"), null));
    await shows('gamma', 'beta*');

    await focusField('right');
    sent.length = 0;
    await touch(...along(from, to));
    await offers(/right.*gamma/);
    await lift();
    await shows('beta', 'gamma*');
    await eventually(async () => assert.equal(await field(), 'right'));
    await type('echo hi');
    await press('.mobile-send', null, 'right');
    await eventually(() => assert.match(typed().join(''), /^gamma:echo hi/));
    assert.equal(await sameTerminals(), true);
    await blur();
    // down, or not far enough aside: nothing
    const at = middle(await rectOf('.mobile-header[data-side=left] strong'));
    await touch(...along(at, { x: at.x + 20, y: at.y + 200 }));
    await lift();
    await sleep(300);
    await shows('beta', 'gamma*');
    assert.deepEqual(sent.filter(message => message.type === 'terminal_resize'), [], 'the halves are equally wide: no program is told a new size');
  });

  await step('the border: it springs back to the middle, a tap pairs the two, dragged to an edge it closes that side', async () => {
    const at = middle(await rectOf('.tablet-divider')), pressed = () => page.evaluate("document.querySelector('.tablet-divider').getAttribute('aria-pressed')");
    const springsBack = () => eventually(async () => assert.equal(middle(await rectOf('.tablet-divider')).x, WIDTH / 2));
    assert.equal(at.x, WIDTH / 2);
    await touch(...along(at, { x: at.x + 200, y: at.y }));
    await lift();
    await springsBack();
    await shows('beta', 'gamma*');
    assert.equal(await pressed(), 'false');
    await tap(at);
    await eventually(async () => assert.equal(await pressed(), 'true'));
    await shot('tablet-7-paired');
    // another session in place of one of the pair, and the other half closed
    await press('button', 'Sessions', 'left');
    await press('.sess-name', 'alpha', 'left');
    await shows('alpha*', 'gamma');
    assert.equal(await pressed(), 'false');
    await touch(...along(at, { x: WIDTH - 40, y: at.y }));
    await offers(/^Release to close this side$/);
    await shot('tablet-8-closing');
    await tablet.cancelTouch();
    await springsBack();
    await touch(...along(at, { x: WIDTH - 40, y: at.y }));
    await lift();
    await shows('alpha');
  });

  await step('a half closed with its button while typing: the keyboard stays, for the session that is left', async () => {
    await press('.mobile-header-split', null);
    await press('.sess-name', 'beta', 'right');
    await shows('alpha', 'beta*');
    await focusField('right');
    await press('.mobile-header-split', null, 'right');
    await shows('alpha');
    await eventually(async () => assert.equal(await field(), 'elsewhere'));
    sent.length = 0;
    await type('ls');
    await press('.mobile-send', null);
    await eventually(() => assert.match(typed().join(''), /^alpha:ls/));
  });
  assert.deepEqual(page.logs.filter((entry: { type: string }) => entry.type === 'exception' || entry.type === 'error'), []);
});
