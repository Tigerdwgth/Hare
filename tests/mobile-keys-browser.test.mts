// The keys below the phone terminal, in real Chrome with real touches against a real relay: where everything is, how big it is,
// and what reaches the machine when a key is tapped, held or slid off.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import { contrast } from '../packages/server/frontend/src/accent/color.ts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { cutOff, letBack } from './helpers/cut-off.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
type Box = { left: number; top: number; right: number; bottom: number };
const FOUR_LINES = 'one\ntwo\nthree\nfour';
const SEND = '.mobile-send', LATEST = '.mobile-key-scroll > [title="Jump to the latest output"]', MORE = '.mobile-terminal-keys [popovertarget]', PANEL = '.mobile-more-panel';
const COMPOSER = '[data-terminal-composer]', UP = '.mobile-arrow-keys > :nth-child(3)';

describe('keys below the phone terminal', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startRelay>>;
  let machine: Awaited<ReturnType<typeof relay.machine>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>;
  let viewer: { sessionId: string; browserId: string };

  before(async () => {
    relay = await taskRelay.startRelay({ users: [['alice', 'password']], machines: ['workbox'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    for (const session of ['notes', 'agy']) relay.owners.setOwner('workbox', session, 'alice');
    machine = await relay.machine('workbox', [taskRelay.S('notes'), taskRelay.S('agy', { tool: 'agy', agent: 'agy' })]);
    machine.on('message', raw => {
      const { type, sessionId, browserId } = JSON.parse(raw.toString());
      if (type === 'pty_open') viewer = { sessionId, browserId };
      const data = Buffer.from(Array.from({ length: 90 }, (_, i) => `line ${i + 1}`).join('\r\n')).toString('base64');
      if (type === 'pty_open') machine.send(JSON.stringify({ type: 'pty_data', sessionId, browserId, data }));
    });
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function open(t: TestContext, session: string, { width = 400, height = 869, bottom = 24 } = {}) {
    const page = await browser.newPage({ width, height, mobile: true, scale: 1, isolated: true, signal: t.signal });
    await page.s('Emulation.setSafeAreaInsetsOverride', { insets: { bottom, bottomMax: bottom } });
    const origin = `http://127.0.0.1:${relay.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en' })}); true`);
    await page.goto(`${origin}/m?open=${encodeURIComponent('workbox::' + session)}`, 0);
    const wait = (check: () => void | Promise<void>) => t.waitFor(check, { timeout: 10_000, interval: 30 });
    await wait(async () => assert.match(await page.evaluate(`document.querySelector('.xterm-rows')?.textContent ?? ''`), /line 90/));
    const already = machine.msgs.length;
    const boxes = (selector: string) => page.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.checkVisibility())
      .map(e => { const { left, top, right, bottom } = e.getBoundingClientRect(); return { left, top, right, bottom }; })`) as Promise<Box[]>;
    const box = async (selector: string) => {
      const [found, ...more] = await boxes(selector);
      assert.ok(found && !more.length, `${selector}: ${more.length + (found ? 1 : 0)} elements`);
      return found;
    };
    const touch = (type: string, ...touchPoints: { x: number; y: number }[]) => page.s('Input.dispatchTouchEvent', { type, touchPoints });
    const press = async (selector: string) => {
      const { left, top, right, bottom } = await box(selector);
      const point = { x: (left + right) / 2, y: (top + bottom) / 2 };
      await touch('touchStart', point);
      return point;
    };
    return {
      page, wait, boxes, box, touch, press,
      tap: async (selector: string) => { await press(selector); await touch('touchEnd'); },
      typed: () => machine.msgs.slice(already).filter(m => m.type === 'pty_input').map(m => Buffer.from(m.data, 'base64').toString()).join(''),
      write: async (text: string) => {
        await page.evaluate(`document.querySelector('${COMPOSER}').focus()`);
        await page.s('Input.insertText', { text });
      },
      enter: async () => {
        for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...type === 'keyDown' && { text: '\r' } });
      },
      value: () => page.evaluate(`document.querySelector('${COMPOSER}').value`) as Promise<string>,
      icon: () => page.evaluate(`document.querySelector('${SEND} svg').dataset.icon`) as Promise<string>,
      open: () => page.evaluate(`document.querySelector('.mobile-more-layer').matches(':popover-open')`) as Promise<boolean>,
      settle: () => page.evaluate(`Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))).then(() => true)`),
      focused: () => page.evaluate(`document.activeElement === document.querySelector('${COMPOSER}')`) as Promise<boolean>,
      color: (selector: string, property: string) => page.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)}))[${JSON.stringify(property)}]`) as Promise<string>,
    };
  }
  const inside = (a: Box, b: Box) => a.left >= b.left && a.top >= b.top && a.right <= b.right && a.bottom <= b.bottom;
  const near = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) <= 1, `${what}: ${a} and ${b}`);

  test('all nine keys are in sight at 360, 390 and 400 px, in one line with the input box', async t => {
    for (const session of ['notes', 'agy']) for (const width of [360, 390, 400]) {
      const p = await open(t, session, { width }), at = `${session} at ${width}`;
      assert.deepEqual(await p.page.evaluate(`[...document.querySelectorAll('.mobile-terminal-keys button')].filter(e => e.checkVisibility()).map(b => b.title)`),
        ['Escape', 'Ctrl+C (interrupt the current command)', 'Tab', 'Left arrow', 'Down arrow', 'Up arrow', 'Right arrow', 'Jump to the latest output', 'More'], at);
      const keys = await p.boxes('.mobile-terminal-keys button'), caps = await p.boxes('.mobile-key-cap'), input = await p.box(COMPOSER);
      for (const [i, key] of keys.entries()) {
        assert.ok(key.right - key.left >= 38 && key.bottom - key.top >= 44, `${at}: ${JSON.stringify(key)}`);
        assert.equal(key.bottom, 869, at);   // the color and the touch area run down to the edge of the screen
        if (i) near(key.left, keys[i - 1].right, `${at}: no dead gap before key ${i}`);
        assert.ok(inside(caps[i], key) && caps[i].bottom <= 869 - 16, at);
        near(caps[i].bottom - caps[i].top, 40, `${at}: height of cap ${i}`);
        near(caps[i].top, caps[0].top, `${at}: top of cap ${i}`);
        if (i) near(caps[i].left - caps[i - 1].right, i > 3 && i < 7 ? 0 : 4, `${at}: gap before cap ${i}`);
      }
      near(caps[0].left, input.left, `${at}: left edge`);
      near(caps[8].right, input.right, `${at}: right edge`);
      assert.equal(await p.page.evaluate(`(e => e.scrollWidth - e.clientWidth)(document.querySelector('.mobile-key-scroll'))`), 0, at);
      assert.deepEqual(await p.page.evaluate(`[...document.querySelectorAll('.mobile-key-cap svg')].filter(e => e.checkVisibility()).map(e => [e.getAttribute('width'), e.getAttribute('stroke-width')].join())
        .filter((v, i, all) => all.indexOf(v) === i)`), ['20,1.75'], at);
      await p.page.close();
    }
  });

  test('on a tablet, half of its screen too, /clear and /compact are in the row and not in More', async t => {
    const inRow = '.mobile-key-wide', inPanel = '.mobile-key-in-bar';
    for (const [width, height] of [[600, 900], [640, 900], [640, 500], [800, 1280], [1280, 800]]) {
      const p = await open(t, 'notes', { width, height }), at = `${width}x${height}`;
      const keys = await p.boxes(inRow), row = await p.box('.mobile-key-scroll');
      assert.equal(keys.length, 2, at);
      for (const key of keys) assert.ok(inside(key, row) && key.bottom - key.top >= 44, `${at}: ${JSON.stringify({ key, row })}`);
      assert.deepEqual(await p.page.evaluate(`[...document.querySelectorAll('${inRow} .mobile-key-cap')].map(e => [e.innerText, e.scrollWidth <= e.clientWidth])`), [['/clear', true], ['/compact', true]], at);
      await p.tap(MORE);
      await p.wait(async () => assert.equal(await p.open(), true));
      assert.equal((await p.boxes(inPanel)).length, 0, at);
      await p.page.close();
    }
    const phone = await open(t, 'notes', { width: 400 });
    assert.equal((await phone.boxes(inRow)).length, 0);
    await phone.tap(MORE);
    await phone.wait(async () => assert.equal((await phone.boxes(inPanel)).length, 2));
    await phone.page.close();
  });

  test('at 320 px the row scrolls and More stays; sideways the keys are beside the input', async t => {
    const narrow = await open(t, 'notes', { width: 320, height: 640, bottom: 0 });
    for (const key of await narrow.boxes('.mobile-terminal-keys button')) assert.ok(key.right - key.left >= 38, JSON.stringify(key));
    assert.ok((await narrow.box(MORE)).right <= 320);
    await narrow.page.evaluate(`document.querySelector('.mobile-key-scroll').scrollLeft = 999; true`);
    const strip = await narrow.box('.mobile-key-scroll');
    assert.ok((await narrow.box(LATEST)).right <= strip.right + 1);
    await narrow.page.close();

    const wide = await open(t, 'agy', { width: 869, height: 400, bottom: 16 });
    const input = await wide.box(COMPOSER), caps = await wide.boxes('.mobile-key-cap');
    for (const cap of caps) {
      assert.ok(cap.left >= input.right && cap.right <= 869);
      near(cap.top, input.top, 'top'); near(cap.bottom, input.bottom, 'bottom');
    }
    await wide.tap(MORE);
    await wide.wait(async () => assert.equal(await wide.open(), true));
    assert.ok(await wide.page.evaluate(`(e => e.scrollHeight <= e.clientHeight)(document.querySelector('${PANEL}'))`), 'nothing to scroll in the panel');
    await wide.page.close();
  });

  test('the send key sits in the box beside its last line, never over text, and keeps the focus where it is', async t => {
    for (const session of ['notes', 'agy']) {
      const p = await open(t, session);
      const checkPlace = async (what: string) => {
        const input = await p.box(COMPOSER), send = await p.box(SEND), circle = await p.box(SEND + ' > span');
        assert.ok(inside(send, input) && send.right - send.left >= 44 && send.bottom - send.top >= 44, what);
        assert.deepEqual([circle.right - circle.left, circle.bottom - circle.top], [36, 36], what);
        // The middle of the last line: the padding and half a line above the bottom border
        near((circle.top + circle.bottom) / 2, input.bottom - 1 - 11 - 10, `${what}: last line`);
        const keys = await p.boxes('.mobile-send-keys');
        assert.ok(input.right - 1 - parseFloat(await p.color(COMPOSER, 'paddingRight')) <= keys[0].left, `${what}: text ends before the keys`);
      };
      assert.equal(await p.icon(), 'corner-down-left');
      await checkPlace('empty');
      await p.tap(SEND);
      await p.wait(() => assert.equal(p.typed(), '\r'));
      assert.equal(await p.page.evaluate('document.activeElement === document.body'), true, 'the box did not take the focus: no keyboard');

      await p.write(FOUR_LINES);
      assert.equal(await p.icon(), 'arrow-up');
      near((await p.box(COMPOSER)).bottom - (await p.box(COMPOSER)).top, 104, 'four lines');
      await checkPlace('four lines');
      await p.tap(session === 'agy' ? '.mobile-send-now' : SEND);
      await p.wait(() => assert.equal(p.typed(), '\r' + FOUR_LINES.replaceAll('\n', '\r') + (session === 'agy' ? '\x1bm' : '\r')));
      assert.equal(await p.value(), '');
      assert.equal(await p.icon(), 'corner-down-left');
      assert.equal(await p.focused(), true, 'the keyboard stays');
      assert.equal((await p.boxes('.mobile-send-now')).length, session === 'agy' ? 1 : 0);
      await p.page.close();
    }
  });

  test('text an input method still holds counts as text, is sent once, and leaves nothing behind', async t => {
    const compose = (p: Awaited<ReturnType<typeof open>>, text: string) => p.page.s('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
    for (const [session, key, submit] of [['notes', SEND, '\r'], ['agy', '.mobile-send-now', '\x1bm']]) {
      const p = await open(t, session);
      await p.page.evaluate(`document.querySelector('${COMPOSER}').focus()`);
      await compose(p, '你好');
      await p.wait(async () => assert.equal(await p.icon(), 'arrow-up'));
      await p.tap(key);
      await p.wait(() => assert.equal(p.typed(), '你好' + submit));
      await new Promise(resolve => setTimeout(resolve, 400));
      assert.equal(p.typed(), '你好' + submit);
      assert.equal(await p.value(), '');
      assert.equal(await p.icon(), 'corner-down-left');
      // Clearing the box ended the composition without a compositionend. The keyboard's Enter is an Enter again ...
      await p.enter();
      await p.wait(() => assert.equal(p.typed(), `你好${submit}\r`));
      // ... and the first word of the next message stays in the box
      await compose(p, '再');
      await p.page.s('Input.insertText', { text: '再' });
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.deepEqual([p.typed(), await p.value()], [`你好${submit}\r`, '再']);
      await p.page.close();
    }

    // The newline key in More writes into the box as well
    const p = await open(t, 'notes');
    await p.page.evaluate(`document.querySelector('${COMPOSER}').focus()`);
    await compose(p, '你好');
    await p.tap(MORE);
    await p.wait(async () => assert.equal(await p.open(), true));
    await p.tap(PANEL + ' > :first-child .mobile-key:last-child');
    await p.wait(async () => assert.match(await p.value(), /^你好\n$/));
    await p.enter();
    await p.wait(() => assert.equal(p.typed(), '你好\r\r'));
    await p.page.close();
  });

  test('a held arrow repeats until the finger lifts, slides off, or the connection drops', async t => {
    const p = await open(t, 'notes');
    const count = () => p.typed().length / 3;
    const settled = async () => { const n = count(); await new Promise(resolve => setTimeout(resolve, 300)); assert.equal(count(), n); return n; };
    await p.tap(UP);
    await p.wait(() => assert.equal(p.typed(), '\x1b[A'));
    assert.equal(await settled(), 1);

    // Far enough for the browser not to call it a tap, and still on the key
    const start = await p.press(UP);
    await p.touch('touchMove', { x: start.x, y: start.y + 18 });
    await p.touch('touchEnd');
    await p.wait(() => assert.equal(count(), 2));
    assert.equal(await settled(), 2);

    let from = 2;
    const hold = async () => {
      const point = await p.press(UP);
      await p.wait(() => assert.ok(count() >= from + 8));   // well past the time Chrome takes for a long press
      assert.equal(await p.page.evaluate(`document.querySelector('${UP}').hasAttribute('data-pressed')`), true);
      return point;
    };
    const point = await hold();
    // A finger is never quite still
    await p.touch('touchMove', { x: point.x + 14, y: point.y - 12 });
    const moved = count();
    await p.wait(() => assert.ok(count() >= moved + 3));
    await p.touch('touchEnd');
    from = await settled();

    const { x, y } = await hold();
    await p.touch('touchMove', { x, y: y - 120 });
    await p.wait(async () => assert.equal(await p.page.evaluate(`document.querySelector('${UP}').hasAttribute('data-pressed')`), false));
    from = await settled();
    await p.touch('touchEnd');
    assert.equal(await settled(), from);

    await hold();
    await cutOff(p.page, relay.relay.browsers);
    await p.page.waitForEl('.mobile-key-scroll-wrap:disabled');
    assert.equal(await p.page.evaluate(`document.querySelector('${SEND}').disabled`), false, 'it says why nothing is sent');
    await p.touch('touchEnd');
    from = await settled();
    assert.equal(p.typed(), '\x1b[A'.repeat(from));
    await p.wait(async () => assert.equal(await p.page.evaluate(`document.querySelectorAll('[data-pressed]').length`), 0));
    assert.equal(await p.page.evaluate('getSelection().toString()'), '');

    // A finger that came down on a grey key starts nothing, not even once the connection is back
    await p.press(UP);
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal(await p.page.evaluate(`document.querySelectorAll('[data-pressed]').length`), 0);
    await letBack(p.page);
    await p.page.waitForEl('.mobile-key-scroll-wrap:enabled');
    assert.equal(await settled(), from);
    await p.touch('touchEnd');
    await p.page.close();
  });

  test('"latest output" lights up while the terminal is scrolled up', async t => {
    const p = await open(t, 'notes');
    const lit = () => p.page.evaluate(`document.querySelector('${LATEST}').classList.contains('on')`);
    assert.equal(await lit(), false);
    await p.touch('touchStart', { x: 200, y: 200 });
    for (const y of [240, 300, 360, 420]) await p.touch('touchMove', { x: 200, y });
    await p.touch('touchEnd');
    await p.wait(async () => assert.equal(await lit(), true));
    await p.tap(LATEST);
    await p.wait(async () => assert.equal(await lit(), false));
    assert.equal(p.typed(), '');
    await p.page.close();
  });

  test('More opens above the grown box, in equal tiles; a tap beside it closes it', async t => {
    for (const [width, height] of [[400, 869], [360, 640]]) {
      const p = await open(t, 'notes', { width, height });
      await p.write(FOUR_LINES);
      await p.tap(MORE);
      await p.wait(async () => assert.equal(await p.open(), true));
      await p.settle();
      const panel = await p.box(PANEL), input = await p.box(COMPOSER);
      assert.ok(panel.bottom <= input.top && panel.top >= 0 && panel.left >= 0 && panel.right <= width, JSON.stringify({ panel, input }));
      const tiles = await p.boxes('.mobile-more-grid > button');
      assert.equal(tiles.length, 9);
      for (const tile of tiles) {
        assert.ok(inside(tile, panel));
        near(tile.right - tile.left, tiles[0].right - tiles[0].left, 'width'); near(tile.bottom - tile.top, tiles[0].bottom - tiles[0].top, 'height');
      }
      assert.deepEqual(await p.page.evaluate(`[...document.querySelectorAll('${PANEL} span')].filter(e => e.scrollWidth > e.clientWidth && e.clientWidth).map(e => e.textContent)`), []);
      // Beside the panel is the terminal, whose program must not get this tap; the box keeps the focus, so the keyboard stays
      const before = p.typed();
      await p.page.evaluate(`document.querySelector('.xterm-screen').addEventListener('touchstart', () => { window.reached = true; }, true); true`);
      await p.touch('touchStart', { x: width / 2, y: 60 });
      await p.touch('touchEnd');
      await p.wait(async () => assert.equal(await p.open(), false));
      assert.deepEqual([await p.value(), p.typed(), await p.page.evaluate('window.reached')], [FOUR_LINES, before, undefined]);
      assert.equal(await p.focused(), true);

      // Turned while open, the panel follows the box
      await p.tap(MORE);
      await p.wait(async () => assert.equal(await p.open(), true));
      for (const [w, h] of [[height, width], [width, height]]) {
        await p.page.setViewport(w, h);
        await p.wait(async () => {
          const [turned, input, whole] = [await p.box(PANEL), await p.box(COMPOSER), await p.box('.mobile-terminal-dock')];
          assert.ok(whole.right === w && whole.bottom === h && turned.bottom <= input.top && input.top - turned.bottom < 20 && turned.top >= 0, JSON.stringify({ turned, input, whole }));
        });
      }
      await p.tap('.mobile-direct');
      await p.wait(async () => assert.deepEqual([await p.open(), await p.page.evaluate(`document.querySelector('.mobile-direct').getAttribute('aria-checked')`)], [false, 'true']));
      await p.page.close();
    }
  });

  test('with More open the keys and the box still work at the first tap, which closes it', async t => {
    const p = await open(t, 'notes');
    const more = async () => { await p.tap(MORE); await p.wait(async () => assert.equal(await p.open(), true)); };
    const closed = () => p.wait(async () => assert.equal(await p.open(), false));
    let sent = '';
    for (const [key, bytes] of [[SEND, '\r'], ['.mobile-key-scroll > :first-child', '\x1b'], [UP, '\x1b[A']]) {
      await more();
      await p.tap(key);
      sent += bytes;
      await p.wait(() => assert.equal(p.typed(), sent));
      await closed();
    }
    await more();
    await p.tap(MORE);
    await closed();
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(await p.open(), false, 'More itself closes it for good');
    await more();
    assert.equal(await p.focused(), false);
    await p.tap(COMPOSER);
    await p.wait(async () => assert.equal(await p.focused(), true));
    await closed();
    assert.equal(p.typed(), sent);
    await p.page.close();
  });

  test('More makes way for a question that arrives, and uses the room an iPhone keyboard leaves', async t => {
    const p = await open(t, 'notes');
    const above = async () => {
      const panel = await p.box(PANEL), input = await p.box(COMPOSER);
      assert.ok(panel.bottom <= input.top && input.top - panel.bottom < 20 && panel.top >= 0, JSON.stringify({ panel, input }));
      return panel;
    };
    await p.tap(MORE);
    await p.wait(async () => assert.equal(await p.open(), true));
    await p.settle();
    const whole = await above(), before = await p.box(COMPOSER);
    const report = (phase: string) => machine.sessions([taskRelay.S('notes', { phase }), taskRelay.S('agy', { tool: 'agy', agent: 'agy' })]);
    await report('waiting');
    machine.send(JSON.stringify({ type: 'pty_data', ...viewer, data: Buffer.from('\x1b[2J\x1b[HDo you want to proceed?\r\n> 1. Yes\r\n  2. Yes, always\r\n  3. No').toString('base64') }));
    await p.wait(async () => assert.equal((await p.boxes('.terminal-permission-answers.numbered > button')).length, 3));
    await p.wait(async () => { assert.ok((await p.box(COMPOSER)).top < before.top - 100); await above(); });
    await report('idle');
    await p.wait(async () => { near((await p.box(COMPOSER)).top, before.top, 'the box is back'); await above(); });

    // iOS keeps the layout viewport as it is when the keyboard comes up; only --app-height shrinks
    await p.page.evaluate(`document.documentElement.style.setProperty('--app-height', '560px'); true`);
    await p.wait(async () => { assert.ok((await p.box('.mobile-terminal-dock')).bottom <= 560); await above(); });
    const small = await above();
    near(small.bottom - small.top, whole.bottom - whole.top, 'there is room for the whole panel');
    await p.page.close();
  });

  test('keys stay readable with every kind of accent color', async t => {
    const hex = (rgb: string) => '#' + rgb.match(/[\d.]+/g)!.slice(0, 3).map(v => Math.round(Number(v)).toString(16).padStart(2, '0')).join('');
    const fills = new Set<string>();
    for (const accent of ['indigo', '#ffff00', '#000000', '#ff0000']) {
      assert.equal((await relay.request('PATCH', '/api/profile', { token: relay.jwts.alice, body: { accent } })).status, 200);
      const p = await open(t, 'agy');
      await p.write('text');
      await p.wait(async () => assert.equal(await p.icon(), 'arrow-up'));
      await p.settle();
      for (const part of [SEND + ' > span', '.mobile-send-now > span', '.mobile-key-cap', '.mobile-more-grid > button']) {
        const [color, fill] = [hex(await p.color(part, 'color')), hex(await p.color(part, 'backgroundColor'))];
        assert.ok(contrast(color, fill) >= 4.5, `${part} with ${accent}: ${color} on ${fill}`);
      }
      for (const key of [SEND, '.mobile-send-now']) {
        const width = async () => { const { left, right } = await p.box(key + ' > span'); return right - left; };
        const idle = await width();
        await p.press(key);
        await p.settle();
        assert.ok(await width() < idle - 2, `${key} with ${accent}: a pressed key shows without any color`);
        await p.touch('touchCancel');
      }
      await p.page.evaluate(`document.querySelector('.mobile-direct').click(); true`);
      await p.wait(async () => assert.equal(await p.page.evaluate(`document.querySelector('.mobile-direct').getAttribute('aria-checked')`), 'true'));
      const [edge, tile] = [hex(await p.color('.mobile-switch', 'borderTopColor')), hex(await p.color('.mobile-direct', 'backgroundColor'))];
      assert.ok(contrast(edge, tile) >= 3, `the switch with ${accent}: ${edge} on ${tile}`);
      fills.add(await p.color(SEND + ' > span', 'backgroundColor'));
      await p.page.close();
    }
    assert.equal(fills.size, 4, 'the accent was applied');
  });
});
