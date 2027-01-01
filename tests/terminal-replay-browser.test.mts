// A machine sends the whole history again whenever a terminal is opened again. Whoever looks at it sees none of that: the picture on
// the screen stays until the new one is complete, and somebody who reads further up goes on reading the same lines.
// Real relay, real build, real Chrome; every frame is looked at.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { eventually, terminalInItsFont } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** What the machine reads from a session at once on a Mac */
const PIECE = 8192;
/** Before the history is written again. The machine sends it by itself */
const CLEAR = '\x1bc';

/**
 * The state of a session as zmx writes it for whoever joins (serializeTerminalState in its terminal.zig): the history, as many line
 * breaks as the session has rows, a cleared screen, the screen, the cursor and its style.
 */
function stateOf(lines: string[], rows: number) {
  const history = lines.slice(0, -(rows - 1)), screen = lines.slice(-(rows - 1));
  return (history.length ? history.join('\r\n') + '\r\n'.repeat(rows) + '\x1b[2J\x1b[H\x1b[0m' : '')
    + screen.map(line => line + '\r\n').join('') + `\x1b[${screen.length + 1};1H\x1b[0m\x1b[0 q`;
}
const fullScreen = (word: string) => `\x1b[?25l\x1b[?1049h${Array.from({ length: 12 }, (_, i) => `${word} ${i + 1}`).join('\r\n')}\x1b[5;7H\x1b[0m\x1b[0 q`;

describe('a terminal that is opened again', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startRelay>>, browser: Awaited<ReturnType<typeof cdp.launch>>;
  let machine: Awaited<ReturnType<typeof relay.machine>>;

  before(async () => {
    relay = await taskRelay.startRelay({ users: [['alice', 'password']], machines: ['workbox'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    machine = await relay.machine('workbox', [taskRelay.S('notes')]);
    relay.owners.setOwner('workbox', 'notes', 'alice');
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  const say = (text: string) => machine.send(JSON.stringify({ type: 'pty_data', sessionId: 'notes', data: Buffer.from(text).toString('base64') }));
  /** In pieces, one every `gap` ms; `from`: the ones before it have been sent */
  async function replay(state: string, { gap = 0, from = 0, pieces = Infinity } = {}) {
    if (!from) say(CLEAR);
    for (let at = from * PIECE; at < state.length && at < pieces * PIECE; at += PIECE) {
      if (gap) await pause(gap);
      say(state.slice(at, at + PIECE));
    }
  }
  const opened = () => machine.msgs.filter((m: { type: string }) => m.type === 'pty_open').length;

  for (const device of [
    { name: 'tablet', pathname: '/m', mobile: true, width: 960, height: 640 },
    { name: 'desktop', pathname: '/', mobile: false, width: 1200, height: 800 },
  ]) {
    async function open(t: TestContext) {
      const { width, height, mobile } = device;
      const page = await browser.newPage({ width, height, mobile, scale: 2, isolated: true, signal: t.signal });
      t.after(() => page.close());
      const origin = `http://127.0.0.1:${relay.port}`, before = opened();
      await page.goto(origin + '/favicon-32.png', 0);
      await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en' })}); true`);
      await page.goto(`${origin}${device.pathname}?open=workbox%3A%3Anotes`, 0);
      await page.waitForEl('.xterm-rows');
      await terminalInItsFont(t, page);
      await eventually(t, () => assert.ok(opened() > before));
      const lines: string[] = [];
      /** Lines of all lengths, none of them longer than a row */
      const grow = (count: number) => Array.from({ length: count }, () => { lines.push(`line ${lines.length + 1} ${'x'.repeat(lines.length * 7 % 50)}`); return `${lines.at(-1)}\r\n`; }).join('');
      const rows = () => page.evaluate("document.querySelector('.xterm-rows').childElementCount") as Promise<number>;
      const sight = () => page.evaluate('window.inSight()') as Promise<string>;
      // First and last line on the screen; the same words instead where a program fills the screen
      await page.evaluate(`window.inSight = () => { const all = [...document.querySelectorAll('.xterm-rows > div')].map(row => row.textContent.trim()).filter(Boolean);
        return all.length ? all[0].split(' x')[0] + ' … ' + all.at(-1).split(' x')[0] : 'empty'; }; true`);
      /** What is on the screen from now on, frame by frame, until the returned function is called: each picture once, with the time it came */
      async function watch() {
        await page.evaluate(`window.pictures = []; window.watching = true; (function look() {
          const now = window.inSight(); if (window.pictures.at(-1)?.text !== now) window.pictures.push({ text: now, at: Math.round(performance.now()) });
          if (window.watching) requestAnimationFrame(look); })(); true`);
        return async () => await page.evaluate('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => { window.watching = false; done(window.pictures); })))') as { text: string; at: number }[];
      }
      /** The connection to the relay ends, as when the device slept; the page comes back by itself and opens the terminal again */
      async function reconnect() {
        const before = opened();
        for (const socket of relay.relay.browsers.values()) socket.ws.terminate();
        await eventually(t, () => assert.ok(opened() > before, 'opened again'));
      }
      const at = await page.evaluate("(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))(document.querySelector('.xterm-screen').getBoundingClientRect())") as { x: number; y: number };
      /** By so many rows towards the beginning */
      async function scrollUp(count: number) {
        const height = await page.evaluate("document.querySelector('.xterm-rows > div').getBoundingClientRect().height") as number;
        if (!mobile) await page.evaluate(`document.querySelector('.xterm-screen').dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: ${-count * height}, wheelDeltaY: ${count * height / 50 * 120} })); true`);
        else {
          const touch = (type: string, ...touchPoints: { x: number; y: number }[]) => page.s('Input.dispatchTouchEvent', { type, touchPoints });
          for (let left = count; left > 0; left -= 10) {
            await touch('touchStart', { x: at.x, y: 150 });
            for (let y = 0; y < Math.min(left, 10) * height + 10;) await touch('touchMove', { x: at.x, y: 150 + (y += 10) });
            await pause(60);   // the finger rests: the text does not roll on
            await touch('touchEnd');
          }
        }
        await pause(300);
      }
      return { page, grow, lines, rows, sight, watch, reconnect, scrollUp, at, shows: (text: RegExp) => eventually(t, async () => assert.match(await sight(), text)) };
    }
    const last = (n: number) => new RegExp(`line ${n}$`);

    for (const [gap, slow] of [[0, 1], [0, 4], [60, 1], [250, 1]] as const) test(`${device.name}: the picture stays until the new one is complete, a piece every ${gap} ms, ${slow} times slower`, async t => {
      const p = await open(t), rows = await p.rows();
      p.grow(900);
      await replay(stateOf(p.lines, rows));
      await p.shows(last(900));
      const old = await p.sight();
      await p.page.s('Emulation.setCPUThrottlingRate', { rate: slow });
      const seen = await p.watch();
      await p.reconnect();
      p.grow(40);   // printed while the page was away
      await replay(stateOf(p.lines, rows), { gap });
      await p.shows(last(940));
      await pause(300 * slow);
      assert.deepEqual((await seen()).map(picture => picture.text), [old, await p.sight()]);
      assert.match(await p.sight(), last(940));
      // and it goes on as ever
      say(p.grow(1));
      await p.shows(last(941));
    });

    test(`${device.name}: somebody who reads further up sees the same lines all the time`, async t => {
      const p = await open(t), rows = await p.rows();
      p.grow(900);
      await replay(stateOf(p.lines, rows));
      await p.shows(last(900));
      await p.scrollUp(60);
      const reading = await p.sight();
      assert.doesNotMatch(reading, last(900));
      let seen = await p.watch();
      await p.reconnect();
      p.grow(40);   // printed while the page was away: the lines are further from the end now
      await replay(stateOf(p.lines, rows), { gap: 250 });
      await pause(700);
      assert.deepEqual((await seen()).map(picture => picture.text), [reading]);
      // The same session is opened on another device: the machine writes it again for everybody
      seen = await p.watch();
      p.grow(40);
      await replay(stateOf(p.lines, rows), { gap: 250 });
      await pause(700);
      assert.deepEqual((await seen()).map(picture => picture.text), [reading]);
      if (device.mobile) return;
      // Who types into the terminal wants to see its end, also when the letter comes in the middle
      await p.reconnect();
      await replay(stateOf(p.lines, rows), { pieces: 3 });
      await pause(200);
      await p.page.evaluate("document.querySelector('.xterm-helper-textarea').focus({ preventScroll: true })");
      for (const type of ['keyDown', 'keyUp']) await p.page.s('Input.dispatchKeyEvent', { type, key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, ...type === 'keyDown' && { text: 'k' } });
      await replay(stateOf(p.lines, rows), { from: 3 });
      await p.shows(last(980));
      await pause(300);
      assert.match(await p.sight(), last(980));
    });

    test(`${device.name}: a session opened for the first time appears as a whole; a slow one is written before one's eyes after a second`, async t => {
      const p = await open(t), rows = await p.rows();
      p.grow(900);
      let seen = await p.watch();
      await replay(stateOf(p.lines, rows), { gap: 60 });
      await p.shows(last(900));
      assert.deepEqual((await seen()).map(picture => picture.text), ['empty', await p.sight()]);

      const q = await open(t);
      q.grow(900);
      seen = await q.watch();
      await replay(stateOf(q.lines, rows), { gap: 400 });
      await q.shows(last(900));
      const pictures = await seen();
      assert.ok(pictures.length > 2, JSON.stringify(pictures));
    });

    test(`${device.name}: a history that is broken off and begins anew, a full screen, a program that clears its screen by itself`, async t => {
      const p = await open(t), rows = await p.rows();
      p.grow(900);
      await replay(stateOf(p.lines, rows));
      await p.shows(last(900));
      const old = await p.sight();
      let seen = await p.watch();
      await p.reconnect();
      p.grow(10);
      await replay(stateOf(p.lines, rows), { gap: 100, pieces: 3 });
      await replay(stateOf(p.lines, rows), { gap: 100 });
      await p.shows(last(910));
      assert.deepEqual((await seen()).map(picture => picture.text), [old, await p.sight()]);

      // A full-screen program has no history: its screen is there with the first piece
      await replay(fullScreen('page'));
      await p.shows(/^page 1 … page 12$/);
      await p.reconnect();
      seen = await p.watch();
      await replay(fullScreen('leaf'));
      await p.shows(/^leaf 1 … leaf 12$/);
      assert.deepEqual((await seen()).map(picture => picture.text), ['page 1 … page 12', 'leaf 1 … leaf 12']);

      // Nobody asked for this: what it prints is there, however often it starts over
      say('\x1b[?1049l');
      for (let i = 1; i <= 5; i++) { say(`\x1bctick ${i}`); await p.shows(new RegExp(`^tick ${i} …`)); }
    });

    test(`${device.name}: a hand on the terminal sees what is there; a history that stops half-way does too`, async t => {
      const p = await open(t), rows = await p.rows();
      p.grow(900);
      await replay(stateOf(p.lines, rows));
      await p.shows(last(900));
      const old = await p.sight();
      await p.reconnect();
      await replay(stateOf(p.lines, rows), { pieces: 3 });
      await pause(400);
      assert.equal(await p.sight(), old);
      if (device.mobile) {
        await p.page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p.at] });
        await p.page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else await p.page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', ...p.at, deltaX: 0, deltaY: -40 });
      await eventually(t, async () => assert.notEqual(await p.sight(), old));
      await p.reconnect();
      await replay(stateOf(p.lines, rows));
      await p.shows(last(900));
      await p.reconnect();
      const seen = await p.watch(), began = await p.page.evaluate('performance.now()') as number;
      await replay(stateOf(p.lines, rows), { pieces: 3 });
      await eventually(t, async () => assert.notEqual(await p.sight(), old));
      const pictures = await seen();
      assert.ok(pictures[0].text === old && pictures[1].at - began > 1900, JSON.stringify({ began, pictures }));
    });
  }
});
