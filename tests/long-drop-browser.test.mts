// A terminal on the screen while its page is off the relay for longer than a moment: the title line says so, and nothing around it moves.
// Real relay, daemon, zmx and Chrome (helpers/typing-fixture.mts).
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { sleep } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { startTypingFixture, typingSkipReason } from './helpers/typing-fixture.mts';

const SCREENS = [
  { name: 'desktop', device: 'desktop', width: 1300, height: 844, seconds: 10 },
  { name: 'beside', device: 'desktop', width: 1024, height: 700, seconds: 4, docs: true },
  { name: 'narrow', device: 'desktop', width: 760, height: 844, seconds: 4 },
  { name: 'phone', device: 'phone', width: 360, height: 740, seconds: 10 },
  { name: 'landscape', device: 'phone', width: 740, height: 360, seconds: 4 },
] as const;
const visible = (selector: string) => `[...document.querySelectorAll('${selector}')].find(el => el.checkVisibility())`;

describe('a terminal through a long drop', { skip: typingSkipReason() }, () => {
  const cleanup = new FixtureCleanup();
  let f: Awaited<ReturnType<typeof startTypingFixture>>;
  before(async () => { f = await startTypingFixture(cleanup, SCREENS.map(screen => screen.name)); });
  after(() => cleanup.close());

  for (const { name, device, width, height, seconds, ...screen } of SCREENS) {
    test(`${name}: ${seconds} seconds off the relay stand in the title line, one press connects, and the terminal keeps its size, place and selection`, async t => {
      const p = await f.open(t, name, { device });
      const phone = device === 'phone';
      await p.page.setViewport(width, height);
      if ('docs' in screen) {
        await p.page.clickEl('button', 'Docs');
        await p.page.waitForEl('[data-docs-shell=side]');
      }
      await sleep(600);
      const top = `[...${visible('.xterm-rows')}.children].map(row => row.textContent.trim()).find(Boolean)`;
      if (!phone) {
        const { x, y } = await p.evaluate(`(({ x, y }) => ({ x, y }))(${visible('.xterm-screen')}.getBoundingClientRect())`) as { x: number; y: number };
        await p.page.s('Input.dispatchMouseEvent', { type: 'mouseWheel', x: x + 100, y: y + 100, deltaX: 0, deltaY: -600 });
        await sleep(400);
        for (const [type, dx, buttons] of [['mousePressed', 5, 1], ['mouseMoved', 60, 1], ['mouseReleased', 60, 0]] as const) {
          await p.page.s('Input.dispatchMouseEvent', { type, x: x + dx, y: y + 60, button: 'left', buttons, clickCount: 1 });
        }
      }
      const selected = `!!document.querySelector('.xterm-selection div')`;
      await p.wait(async () => assert.equal(await p.evaluate(selected), !phone));
      const reading = await p.evaluate(top);
      const place = `(({ top, height }) => Math.round(top) + '+' + Math.round(height))(${visible('.xterm')}.getBoundingClientRect())`;
      const before = await p.evaluate(place);
      await p.evaluate(`window.places = new Set(); (function look() { places.add(${place}); requestAnimationFrame(look); })(); true`);
      p.frames.length = 0;
      f.proxy.cut({ then: 'refuse' });
      const cut = Date.now();
      await p.wait(async () => assert.match(await p.title(), /Offline, retrying in \d+s/));
      assert.ok(Date.now() - cut > 1500, 'a short drop is not mentioned');
      const press = visible('.terminal-reconnect');
      const { hit, target, room } = await p.evaluate(`(() => {
        const button = ${press}, { x, y, width, height } = button.getBoundingClientRect();
        const text = [...button.querySelectorAll('span')].at(-1) ?? button, at = text.getBoundingClientRect();
        return { hit: button.contains(document.elementFromPoint(at.right - 4, at.y + at.height / 2)), target: height, room: at.right <= innerWidth && at.width > 60 };
      })()`) as { hit: boolean; target: number; room: boolean };
      assert.deepEqual([hit, room], [true, true], 'the words to press on are whole and reachable');
      // On its side the phone keeps one low strip above the terminal, for the number of questions as well
      assert.ok(target >= (name === 'landscape' ? 22 : phone || name === 'narrow' ? 44 : 28), `${target}px`);
      await sleep(seconds * 1000 - (Date.now() - cut));
      assert.equal(await p.evaluate(selected), !phone);
      assert.equal(await p.evaluate(top), reading);
      f.proxy.accept();
      await p.wait(async () => assert.equal(await p.evaluate(`!!(${press})`), true));
      const attempts = p.connections();
      await p.evaluate(`${press}.click(); true`);
      await p.wait(() => assert.equal(p.connections(), attempts + 1), 2000);   // the page itself would wait for longer
      await p.wait(async () => assert.doesNotMatch(await p.title(), /Offline|Reconnecting/));
      await sleep(1000);
      assert.equal(await p.evaluate(top), reading, 'the reader stays where they were');
      assert.deepEqual(await p.evaluate('[...places]'), [before]);
      assert.deepEqual(p.frames.filter(frame => frame.type === 'terminal_resize'), []);
    });
  }

  for (const { name, device, width, height } of SCREENS.filter(screen => !['beside', 'narrow'].includes(screen.name))) {
    test(`${name}: the place to press stands still while the page tries and fails`, async t => {
      const p = await f.open(t, name, { device });
      await p.page.setViewport(width, height);
      f.proxy.cut({ then: 'refuse' });
      const press = visible('.terminal-reconnect');
      await p.wait(async () => assert.equal(await p.evaluate(`!!(${press})`), true));
      await p.evaluate(`window.presses = []; (function look() {
        const button = ${press};
        if (button) {
          const { left, width } = button.getBoundingClientRect();
          const state = JSON.stringify([/Reconnecting/.test(button.closest('header').innerText), left, width]);
          if (presses.at(-1) !== state) presses.push(state);
        }
        requestAnimationFrame(look);
      })(); true`);
      await p.wait(async () => assert.match(await p.title(), /Offline/));
      f.proxy.cut({ then: 'ignore' });   // the next attempts hang
      await p.evaluate(`${press}.click(); true`);
      await p.wait(async () => assert.match(await p.title(), /Reconnecting/));
      await sleep(300);
      f.proxy.cut({ then: 'refuse' });
      await p.wait(async () => assert.match(await p.title(), /Offline/));
      const seen = (await p.evaluate('presses') as string[]).map(state => JSON.parse(state) as [boolean, number, number]);
      assert.deepEqual([...new Set(seen.map(state => state[0]))].sort(), [false, true]);
      assert.deepEqual([...new Set(seen.map(([, left, wide]) => `${left} ${wide}`))].length, 1, JSON.stringify(seen));
    });
  }

  test('a document over the full width hides the title line: the bar stands above the document, and the terminal below keeps its size', async t => {
    const p = await f.open(t, 'desktop');
    await p.page.clickEl('button', 'Docs');
    await p.page.clickEl('button[title^="Expand to full width"]');
    await p.page.waitForEl('[data-docs-shell=expanded]');
    await sleep(600);
    const place = `(({ top, height }) => Math.round(top) + '+' + Math.round(height))(document.querySelector('.xterm').getBoundingClientRect())`;
    const before = await p.evaluate(place);
    p.frames.length = 0;
    f.proxy.cut({ then: 'refuse' });
    await p.page.waitForEl('[data-docs-shell] .reconnect-banner button');
    await sleep(500);
    assert.equal(await p.evaluate(place), before);
    f.proxy.accept();
    await p.page.clickEl('[data-docs-shell] .reconnect-banner button');
    await p.wait(async () => assert.equal(await p.evaluate(`!document.querySelector('.reconnect-banner')`), true));
    assert.deepEqual(p.frames.filter(frame => frame.type === 'terminal_resize'), []);
  });
});
