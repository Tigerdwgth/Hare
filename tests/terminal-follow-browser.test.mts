// A terminal nobody has scrolled stays at its end, on the phone page and on the desktop page: after a changed window, behind another
// session, after a tap that slips or a hand that brushes the trackpad. Somebody who does read further up moves by as much as the hand did. Real relay, real build, real Chrome.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { eventually, terminalInItsFont } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
/** What a terminal of either page keeps above its screen (`scrollback`) */
const HISTORY = 2000;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe('a terminal stays at its end', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startRelay>>, browser: Awaited<ReturnType<typeof cdp.launch>>;
  let machine: Awaited<ReturnType<typeof relay.machine>>;

  before(async () => {
    relay = await taskRelay.startRelay({ users: [['alice', 'password']], machines: ['workbox'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    machine = await relay.machine('workbox', [taskRelay.S('notes'), taskRelay.S('other')]);
    for (const session of ['notes', 'other']) relay.owners.setOwner('workbox', session, 'alice');
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  for (const device of [
    { name: 'phone', pathname: '/m', mobile: true, width: 390, height: 844, wider: 780, latest: '.mobile-key-scroll > [title="Jump to the latest output"]' },
    { name: 'desktop', pathname: '/', mobile: false, width: 1000, height: 800, wider: 1600, latest: 'button[title="Jump to the latest output"]' },
  ]) {
    async function open(t: TestContext) {
      const { width, height, mobile } = device;
      const page = await browser.newPage({ width, height, mobile, scale: 2, isolated: true, signal: t.signal });
      t.after(() => page.close());
      const origin = `http://127.0.0.1:${relay.port}`;
      await page.goto(origin + '/favicon-32.png', 0);
      await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en' })}); true`);
      await page.goto(`${origin}${device.pathname}?open=workbox%3A%3Anotes`, 0);
      await page.waitForEl('.xterm-rows');
      await terminalInItsFont(t, page);
      let printed = 0;
      /** Lines of all lengths: most of them fill two rows in a narrow window and one in a wide one */
      const print = (count: number) => {
        const lines = Array.from({ length: count }, () => `line ${++printed} ${'x'.repeat(printed * 7 % 120)}\r\n`).join('');
        machine.send(JSON.stringify({ type: 'pty_data', sessionId: 'notes', data: Buffer.from(lines).toString('base64') }));
      };
      /** First and last line in sight */
      const sight = async () => {
        const numbers = await page.evaluate(`[...([...document.querySelectorAll('.xterm-rows')].find(rows => rows.checkVisibility())?.textContent ?? '').matchAll(/line (\\d+) /g)].map(m => +m[1])`) as number[];
        return { first: numbers[0], last: numbers.at(-1)! };
      };
      const atEnd = (after = '') => eventually(t, async () => assert.equal((await sight()).last, printed, `not at the end ${after}: ${JSON.stringify(await sight())}`));
      const at = await page.evaluate(`(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))(document.querySelector('.xterm-screen').getBoundingClientRect())`) as { x: number; y: number };
      /** The finger, or two fingers on the trackpad, take the text down by so many pixels; a finger has to leave the place of a tap first */
      const pull = async (pixels: number) => {
        // Made by the page: what the browser's own test input makes of a distance differs between Linux and macOS. xterm goes by
        // wheelDeltaY, 50px for a step of 120
        if (!mobile) return page.evaluate(`document.querySelector('.xterm-screen').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: ${-pixels}, wheelDeltaY: ${pixels / 50 * 120} }))`);
        const touch = (type: string, ...touchPoints: { x: number; y: number }[]) => page.s('Input.dispatchTouchEvent', { type, touchPoints });
        await touch('touchStart', at);
        for (let y = 0; y < pixels + 10;) await touch('touchMove', { x: at.x, y: at.y + (y = Math.min(y + 20, pixels + 10)) });
        await touch('touchEnd');
      };
      const resize = async (to: number) => {
        await page.setViewport(to, height);
        await pause(400);   // the terminal follows once the window has kept its size for a moment
      };
      const show = async (session: string) => {
        await page.evaluate(`location.hash = 'open=workbox%3A%3A${session}'; true`);
        await eventually(t, async () => assert.equal(Number.isFinite((await sight()).last), session === 'notes'));
      };
      return { page, print, sight, atEnd, pull, resize, show, at, printed: () => printed };
    }

    test(`${device.name}: after the window was another width, a small scroll moves the view by a few rows`, async t => {
      const p = await open(t);
      p.print(HISTORY + 500);
      await p.atEnd();
      await p.pull(300);
      await eventually(t, async () => assert.ok((await p.sight()).last < p.printed() - 3, 'scrolled up'));
      await p.page.clickEl(device.latest);
      await p.atEnd('after a tap on "latest"');
      for (const width of [device.wider, device.width]) {
        await p.resize(width);
        await p.atEnd(`in a window ${width} wide`);
      }
      await p.pull(90);
      await pause(1500);
      const { last } = await p.sight(), up = p.printed() - last;
      assert.ok(up >= 1 && up <= 8, `the hand moved by 90px, the view by ${up} lines`);
      // Still reading: what arrives below does not take the text away
      p.print(30);
      await pause(300);
      assert.equal((await p.sight()).last, last);
    });

    test(`${device.name}: untouched, it is at its end when its session comes back in front, in a window of another height, still printing`, async t => {
      const p = await open(t);
      p.print(HISTORY + 500);
      await p.atEnd();
      for (const height of [device.height - 350, device.height]) {
        await p.show('other');
        p.print(300);
        await p.page.setViewport(device.width, height);
        const printing = setInterval(() => p.print(3), 15);
        await p.show('notes');
        await pause(700);
        clearInterval(printing);
        await p.atEnd(`in a window ${height} high`);
      }
    });

    test(`${device.name}: a hand that hardly moves while lines arrive does not hold the terminal`, async t => {
      const p = await open(t);
      p.print(HISTORY + 500);
      await p.atEnd();
      if (device.mobile) {   // a tap that slips by 8px
        const touch = (type: string, ...touchPoints: { x: number; y: number }[]) => p.page.s('Input.dispatchTouchEvent', { type, touchPoints });
        await touch('touchStart', p.at);
        await touch('touchMove', { x: p.at.x, y: p.at.y + 8 });
        p.print(5);
        await pause(100);
        await touch('touchEnd');
      } else {
        await p.pull(20);   // a row
        p.print(5);
      }
      await pause(1500);
      await p.atEnd('after the touch');
      p.print(HISTORY + 500);
      await p.atEnd('later');
    });

    test(`${device.name}: when the text somebody was reading has left the history, the view goes back to the end`, async t => {
      const p = await open(t);
      p.print(400);
      await p.atEnd();
      await p.pull(300);
      await pause(200);
      const { last } = await p.sight();
      assert.ok(last < p.printed() - 3, 'scrolled up');
      p.print(300);
      await pause(1500);
      assert.equal((await p.sight()).last, last, 'the reader keeps the place');
      p.print(HISTORY + 500);
      await p.atEnd();
    });
  }
});
