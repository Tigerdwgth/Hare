// What waits above the input box of the phone and the tablet must leave everything else within reach, however low the window is and however much is
// written: real Chrome with real touches against a real relay. The dev machine takes every file, except the ones called "refused".
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
interface Box { left: number; top: number; right: number; bottom: number }
interface Key extends Box { name: string; free: boolean }
interface Look { terminal: Box; strip: Box | null; cards: Key[]; remove: Key[]; box: Box; boxFree: boolean; answers: Box | null; answerKeys: Key[]; keys: Box; window: { width: number; height: number } }

const QUESTION = ['\x1b[2J\x1b[H', ...Array.from({ length: 40 }, (_, i) => `output line ${i + 1}`), ' Bash command', '   rm -rf build', ' Do you want to proceed?',
  ' ❯ 1. Yes', '   2. Yes, and do not ask again for rm commands in /w/notes', '   3. No, and tell Claude what to do differently (esc)'].join('\r\n');
const ROWS = Array.from({ length: 12 }, (_, i) => `row ${i + 1}`).join('\n');
const COMPOSER = '[data-terminal-composer]', NOTHING_SELECTED = 'Long-press any line of a command to select it, then tap "Copy cmd"';

/** Width, height, and the height the keyboard leaves */
const SCREENS = [[320, 568, 300], [360, 640, 366], [390, 844, 508], [740, 360, 170], [844, 390, 180], [960, 640, 340], [1180, 820, 420]];

describe('what waits above the input box on the phone and the tablet', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startRelay>>;
  let machine: Awaited<ReturnType<typeof relay.machine>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>;
  let files: string;
  const sessions = (phase: string) => ['notes', 'site'].map(id => taskRelay.S(id, { phase }));

  before(async () => {
    files = mkdtempSync(path.join(tmpdir(), 'hare-cards-'));
    cleanup.defer(() => rmSync(files, { recursive: true }));
    relay = await taskRelay.startRelay({ users: [['alice', 'password']], machines: ['workbox'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    for (const session of ['notes', 'site']) relay.owners.setOwner('workbox', session, 'alice');
    machine = await relay.machine('workbox', sessions('idle'));
    machine.on('message', raw => {
      const { type, sessionId, browserId, uploadId, name } = JSON.parse(raw.toString());
      if (type === 'pty_open') machine.send(JSON.stringify({ type: 'pty_data', sessionId, browserId, data: Buffer.from(QUESTION).toString('base64') }));
      if (type === 'upload_file') machine.send(JSON.stringify({ type: 'file_uploaded', browserId, uploadId, sessionId, name,
        ...name.startsWith('refused') ? { error: 'The dev machine is not available right now, so it could not take the file', code: 'machine_unavailable' } : { path: '/home/kai/' + name } }));
    });
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function open(t: TestContext, width: number, height: number) {
    await machine.sessions(sessions('idle'));
    const page = await browser.newPage({ width, height, mobile: true, scale: 1, isolated: true, signal: t.signal });
    /** The window is lower than the screen while the keyboard is up */
    const device = (windowHeight: number) => page.s('Emulation.setDeviceMetricsOverride', { width, height: windowHeight, screenWidth: width, screenHeight: height,
      deviceScaleFactor: 1, mobile: true, screenOrientation: width > height ? { type: 'landscapePrimary', angle: 90 } : { type: 'portraitPrimary', angle: 0 } });
    await device(height);
    const origin = `http://127.0.0.1:${relay.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en' })}); true`);
    await page.goto(`${origin}/m?open=workbox%3A%3Anotes`, 0);
    const wait = (check: () => void | Promise<void>) => t.waitFor(check, { timeout: 15_000, interval: 30 });
    const look = (side = '') => page.evaluate(`(() => {
      const seen = [...document.querySelectorAll('.mobile-terminal${side}')].find(el => el.checkVisibility());
      const all = (selector, from = seen) => [...from.querySelectorAll(selector)].filter(el => el.checkVisibility());
      const box = el => { if (!el) return null; const { left, top, right, bottom } = el.getBoundingClientRect(); return { left, top, right, bottom }; };
      // everywhere a finger could touch it, a little inside of its edge. The key that sends lies in the right end of the box
      const free = (el, end = 0) => { const { left, top, right: edge, bottom } = el.getBoundingClientRect(), right = edge - end; return [.05, .3, .5, .7, .95].every(x => [.1, .5, .9].every(y => el.contains(document.elementFromPoint(left + (right - left) * x, top + (bottom - top) * y)))); };
      const key = el => ({ name: el.getAttribute('aria-label') ?? el.textContent, free: free(el), ...box(el) });
      const list = all('[role=list]')[0], answers = all('.terminal-permission-answers')[0], composer = all('${COMPOSER}')[0];
      return { terminal: box(seen), strip: box(list?.parentElement), cards: all('[role=listitem][data-status]').map(el => ({ ...key(el), name: el.dataset.status })), remove: all('[aria-label^="Remove "]').map(key),
        box: box(composer), boxFree: free(composer, 46) && free(all('.mobile-send')[0]), answers: box(answers), answerKeys: answers ? all('button', answers).map(key) : [], keys: box(all('.mobile-terminal-keys')[0]), window: { width: innerWidth, height: innerHeight } };
    })()`) as Promise<Look>;
    const touch = async (x: number, y: number) => {
      await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    const middle = ({ left, top, right, bottom }: Box): [number, number] => [(left + right) / 2, (top + bottom) / 2];
    const find = async (selector: string) => {
      const found = await page.evaluate(`(() => { const found = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(el => el.checkVisibility()); if (found.length !== 1) return null; const { left, top, right, bottom } = found[0].getBoundingClientRect(); return { left, top, right, bottom }; })()`) as Box | null;
      assert.ok(found, selector);
      return found;
    };
    const bar = {
      page, device, wait, look, touch, middle, find,
      tap: async (selector: string) => { await touch(...middle(await find(selector))); },
      async pick(side: string, ...names: string[]) {
        for (const name of names) writeFileSync(path.join(files, name), 'x'.repeat(2000));
        const { root } = await page.s('DOM.getDocument');
        const { nodeId } = await page.s('DOM.querySelector', { nodeId: root.nodeId, selector: `.mobile-terminal${side} input[type=file]` });
        await page.s('DOM.setFileInputFiles', { nodeId, files: names.map(name => path.join(files, name)) });
      },
      async write(text: string, side = '') {
        await page.evaluate(`(() => { const box = document.querySelector('.mobile-terminal${side} ${COMPOSER}'); box.focus(); box.select(); return true; })()`);
        if (text) await page.s('Input.insertText', { text });
        else await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
        await wait(async () => assert.equal(await page.evaluate(`document.querySelector('.mobile-terminal${side} ${COMPOSER}').value`), text));
      },
      /** Gives the window that height and waits until the page has taken it over */
      async tall(windowHeight: number) {
        await device(windowHeight);
        await wait(async () => assert.equal(await page.evaluate(`getComputedStyle(document.documentElement).getPropertyValue('--app-height')`), windowHeight + 'px'));
      },
      async cards(...status: string[]) { await wait(async () => assert.deepEqual((await look()).cards.map(card => card.name), status)); },
      async removeAll() {
        for (let left = (await look()).remove.length; left; left--) await page.evaluate(`document.querySelector('.mobile-terminal [aria-label^="Remove "]').click()`);
        await bar.cards();
      },
    };
    await wait(async () => assert.match(await page.evaluate(`document.querySelector('.xterm-rows')?.textContent ?? ''`), /Do you want/));
    return bar;
  }

  const apart = (a: Box, b: Box) => a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top;
  /** Everything can be reached, nothing lies over anything else */
  function reachable(seen: Look, at: string) {
    const { terminal: { top }, strip, cards, remove, box, answers, answerKeys, keys, window } = seen;
    assert.ok(strip, `${at}: the strip is there`);
    const text = `${at}: ${JSON.stringify(seen)}`;
    assert.ok(strip.top >= top && strip.left >= 0 && strip.right <= window.width && strip.bottom <= box.top, 'the strip stays between the header and the box, ' + text);
    assert.ok(cards[0].top >= strip.top && cards[0].right <= strip.right, 'the first card starts inside of it, ' + text);
    assert.ok(remove[0].free && remove[0].bottom - remove[0].top >= 44, 'its remove key can be touched, ' + text);
    assert.ok(seen.boxFree && box.bottom - box.top >= 44 && box.top >= top && box.bottom <= window.height, 'the box, ' + text);
    assert.ok(apart(box, keys) && apart(strip, keys), 'the keys, ' + text);
    if (!answers) return;
    assert.ok(apart(strip, answers) && apart(box, answers) && answers.top >= top, 'the answers, ' + text);
    // a low window scrolls them
    for (const key of answerKeys) if (key.top >= answers.top && key.bottom <= answers.bottom) assert.ok(key.free, `answer ${key.name}, ${text}`);
  }

  for (const [width, height, above] of SCREENS) test(`${width}×${height}: with a question or without, much text or none, keyboard up or down, the box, the answers and the key that removes a card stay within reach`, async t => {
    const p = await open(t, width, height);
    for (const file of ['ready.txt', 'refused.txt']) {
      await p.pick('', file);
      await p.cards(file.startsWith('refused') ? 'error' : 'ready');
      for (const phase of ['idle', 'waiting']) {
        await machine.sessions(sessions(phase));
        await p.wait(async () => assert.equal((await p.look()).answerKeys.length, phase === 'waiting' ? 3 : 0));
        for (const text of ['', ROWS]) {
          await p.write(text);
          // The keyboard goes and comes with all of it on the screen
          for (const windowHeight of [height, above, height]) {
            await p.tall(windowHeight);
            await p.wait(async () => reachable(await p.look(), `${file}, ${phase}, ${text ? '12 rows' : 'empty'}, window ${windowHeight}`));
          }
        }
      }
      await p.removeAll();
    }
    await p.page.close();
  });

  test('in two halves, above the keyboard and with a question', async t => {
    const p = await open(t, 960, 640);
    await p.tap('button[aria-label="Split view"]');
    await p.wait(async () => { await p.page.evaluate(`[...document.querySelectorAll('.sess-name')].filter(el => el.checkVisibility() && el.textContent === 'site')[0].click()`); });
    await p.wait(async () => assert.equal(await p.page.evaluate(`[...document.querySelectorAll('.mobile-terminal')].filter(el => el.checkVisibility()).length`), 2));
    await machine.sessions(sessions('waiting'));
    const side = '[data-side=right]';
    await p.pick(side, 'refused.txt');
    await p.write(ROWS, side);
    for (const windowHeight of [640, 340, 640]) {
      await p.tall(windowHeight);
      await p.wait(async () => {
        const seen = await p.look(side);
        assert.deepEqual([seen.cards.map(card => card.name), seen.answerKeys.length], [['error'], 3]);
        reachable(seen, `half, window ${windowHeight}`);
      });
    }
    await p.page.close();
  });

  test('the strip is as wide as its cards: beside it one touches the terminal. Where the last card was, no answer comes under the finger', async t => {
    const p = await open(t, 960, 640);
    await machine.sessions(sessions('waiting'));
    await p.pick('', 'ready.txt');
    await p.cards('ready');
    await p.wait(async () => assert.equal((await p.look()).answerKeys.length, 3));
    const { remove } = await p.look();
    await p.touch(...p.middle(remove[0]));
    await p.cards();
    assert.equal(await p.page.evaluate(`!!document.elementFromPoint(${p.middle(remove[0]).join()}).closest('.terminal-permission-answers')`), false, 'a second tap in the same place answers nothing');
    await machine.sessions(sessions('idle'));
    await p.wait(async () => assert.equal((await p.look()).answers, null));
    await machine.sessions(sessions('waiting'));
    await p.wait(async () => { const { answers } = await p.look(); assert.deepEqual([answers?.left, Math.round(answers?.right ?? 0)], [0, 960], 'the next question has the whole width again'); });
    await p.page.close();

    const phone = await open(t, 390, 844);
    for (const [file, state, widest] of [['ready.txt', 'ready', 200], ['ready, and with a name that is longer than any card.txt', 'ready', 262], ['refused.txt', 'error', 262]] as const) {
      await phone.removeAll();
      await phone.pick('', file);
      await phone.cards(state);
      const { strip, cards } = await phone.look();
      assert.ok(cards[0].right - cards[0].left <= widest && strip!.right - cards[0].right <= 8, JSON.stringify({ file, strip, cards }));
    }
    const strip = (await phone.look()).strip!;
    assert.equal(await phone.page.evaluate(`!!document.elementFromPoint(${strip.right + 20}, ${strip.top + 20}).closest('.xterm')`), true);
    await phone.page.close();
  });

  test('what the page has to say stands above the cards, and nothing moves', async t => {
    const p = await open(t, 390, 844);
    const between = async (notice: Box, at: string) => {
      const { terminal, strip, box } = await p.look();
      assert.ok(notice.top >= terminal.top && notice.bottom <= (strip ?? box).top && notice.bottom - notice.top > 15, `${at}: ${JSON.stringify({ notice, strip, box })}`);
    };
    const said = (text: string) => p.page.evaluate(`(() => { const el = [...document.querySelectorAll('.mobile-terminal *')].find(el => el.checkVisibility() && !el.children.length && el.textContent === ${JSON.stringify(text)}); if (!el) return null; const { left, top, right, bottom } = el.getBoundingClientRect(); return { left, top, right, bottom }; })()`) as Promise<Box | null>;
    for (const [card, text] of [['ready.txt', ''], ['ready.txt', ROWS], [null, ROWS]] as const) {
      await p.write(text);
      if (card) await p.pick('', card);
      await p.cards(...card ? ['ready'] : []);
      await p.tap('.mobile-terminal-keys > [title="More"]');
      await p.wait(async () => { await p.find('.mobile-more-panel [title^="Long-press a command"]'); });
      await p.page.evaluate(`Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))).then(() => true)`);
      await p.tap('.mobile-more-panel [title^="Long-press a command"]');
      await p.wait(async () => assert.ok(await said(NOTHING_SELECTED)));
      await between((await said(NOTHING_SELECTED))!, `${card}, ${text ? '12 rows' : 'empty'}`);
      await p.wait(async () => assert.equal(await said(NOTHING_SELECTED), null));
      await p.removeAll();
    }

    await p.page.close();
  });

  for (const [width, height, windowHeight] of [[390, 844, 844], [360, 640, 366], [844, 390, 180], [960, 640, 340]]) test(`${width}×${windowHeight}: why a file keeps the line from going out can be read, and the key that removes the file stays where it is`, async t => {
    const p = await open(t, width, height);
    await p.write(ROWS);
    await p.pick('', 'refused.txt');
    await p.cards('error');
    await p.tall(windowHeight);
    await p.wait(async () => reachable(await p.look(), 'before'));
    const before = (await p.look()).remove[0];
    await p.tap('.mobile-send');
    await p.wait(async () => {
      const notice = await p.find('[data-composer-notice]'), { terminal, box } = await p.look();
      assert.ok(notice.top >= terminal.top && notice.bottom <= box.top && notice.bottom - notice.top > 15, JSON.stringify({ notice, terminal, box }));
    });
    const seen = await p.look();
    assert.deepEqual(seen.remove[0], before);
    // It takes no touches, so they say nothing about what one sees
    assert.equal(await p.page.evaluate(`(() => { const notice = document.querySelector('[data-composer-notice]'), { left, top, right, bottom } = notice.getBoundingClientRect(); notice.style.pointerEvents = 'auto'; const on = notice.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)); notice.style.pointerEvents = ''; return on; })()`), true, 'nothing lies over it');
    await p.page.close();
  });

  test('a card stays where it is when one beside it fails and is higher', async t => {
    const p = await open(t, 960, 640);
    await p.pick('', 'ready.txt');
    await p.cards('ready');
    const { remove: [before] } = await p.look();
    await p.pick('', 'refused.txt');
    await p.cards('ready', 'error');
    const { remove, cards } = await p.look();
    assert.deepEqual(remove[0], before);
    assert.ok(cards[1].top < cards[0].top && cards[1].bottom === cards[0].bottom, JSON.stringify(cards));
    await p.page.close();
  });

  for (const [width, height] of [[390, 844], [960, 640]]) test(`${width}×${height}: Send brings the card that stops the line into view`, async t => {
    const p = await open(t, width, height);
    await p.pick('', 'one.txt', 'two.txt', 'three.txt', 'refused.txt', 'five.txt');
    await p.cards('ready', 'ready', 'ready', 'error', 'ready');
    const inView = ({ strip, cards, remove }: Look) => cards[3].left >= strip!.left && cards[3].right <= strip!.right && remove[3].free;
    assert.equal(inView(await p.look()), false, 'out of sight to the right');
    await p.tap('.mobile-send');
    await p.wait(async () => { const seen = await p.look(); assert.ok(inView(seen), JSON.stringify(seen)); });
    await p.page.close();
  });

  test('typing directly into the terminal, the cards make way for its last rows; back in the box they are there again', async t => {
    const p = await open(t, 390, 844);
    await p.pick('', 'ready.txt');
    await p.cards('ready');
    await p.tap('.mobile-terminal-keys > [title="More"]');
    await p.wait(async () => { await p.find('.mobile-more-panel [role=switch]'); });
    await p.page.evaluate(`Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))).then(() => true)`);
    await p.tap('.mobile-more-panel [role=switch]');
    await p.wait(async () => assert.equal(await p.page.evaluate(`document.activeElement.className`), 'xterm-helper-textarea'));
    await p.cards();
    await p.page.evaluate(`document.querySelector('${COMPOSER}').focus()`);
    await p.cards('ready');
    await p.page.close();
  });

  test('a second file dropped on the waiting card becomes a second card', async t => {
    const p = await open(t, 960, 640);
    await p.pick('', 'ready.txt');
    await p.cards('ready');
    const [x, y] = p.middle((await p.look()).cards[0]), second = path.join(files, 'second.txt');
    writeFileSync(second, 'two');
    for (const type of ['dragEnter', 'dragOver', 'drop']) await p.page.s('Input.dispatchDragEvent', { type, x, y, data: { items: [], files: [second], dragOperationsMask: 1 } });
    await p.cards('ready', 'ready');
    await p.page.close();
  });
});
