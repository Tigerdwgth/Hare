// Pictures and files on their way into a session, on a tablet in real Chrome with a real relay, daemon and shells: dragged from the app beside Hare,
// or picked. They wait as cards above the input box of their half, and go with its text as one line.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { terminalInItsFont } from './helpers/eventually.mts';
import { middle, skipReason, type Point, type Rect } from './helpers/split-page.mts';
import { GAP, HALF, HEIGHT, tabletPage, WIDTH, within } from './helpers/tablet-page.mts';

const KEYBOARD = 300;

test('Attachments on a tablet', { skip: skipReason() }, async t => {
  const { page, rig, sent, typed, eventually, rectOf, press, tap, shows, step, shot, field, focusField, blur, device, open, type } = await tabletPage(t, ['alpha', 'beta']);
  const icon = readFileSync(new URL('../packages/server/frontend/public/icon-512.png', import.meta.url));
  const picture = (name: string) => { const file = path.join(rig.data, name); writeFileSync(file, icon); return file; };
  const drop = async ({ x, y }: Point, data: { items?: { mimeType: string; data: string }[]; files?: string[] }) => {
    for (const kind of ['dragEnter', 'dragOver', 'drop']) await page.s('Input.dispatchDragEvent', { type: kind, x, y, data: { items: [], dragOperationsMask: 1, ...data } });
  };
  const pick = async (side: string, ...files: string[]) => {
    const { root } = await page.s('DOM.getDocument');
    const { nodeId } = await page.s('DOM.querySelector', { nodeId: root.nodeId, selector: `.mobile-terminal${side} input[type=file]` });
    await page.s('DOM.setFileInputFiles', { nodeId, files });
  };
  /** The cards on the screen: name, state, and where they are */
  const cards = (side = '') => page.evaluate(`[...document.querySelectorAll('.mobile-terminal${side} [role=listitem][data-status]')].filter(el => el.checkVisibility()).map(el => {
    const { x, y, width, height } = el.getBoundingClientRect(); return { name: el.children[1].firstElementChild.textContent, status: el.dataset.status, x, y, width, height }; })`) as Promise<(Rect & { name: string; status: string })[]>;
  const ready = (side: string, ...names: string[]) => eventually(async () => assert.deepEqual((await cards(side)).map(({ name, status }) => [name, status]), names.map(name => [name, 'ready'])));
  const box = (side = '') => page.evaluate(`document.querySelector('.mobile-terminal${side} [data-terminal-composer]').value`);
  /** What a finger would touch in the middle of it */
  const owner = async (selector: string) => {
    const { x, y } = middle(await rectOf(selector));
    return page.evaluate(`document.querySelector(${JSON.stringify(selector)}).contains(document.elementFromPoint(${x}, ${y}))`);
  };

  /** Nothing lies over the box and its key */
  const free = (where: string, side = '') => eventually(async () => {
    for (const part of ['[data-terminal-composer]', '.mobile-send']) assert.ok(await owner(`.mobile-terminal${side} ${part}`), `${part}, ${where}`);
  });

  await open();
  await press('.sess-name', 'alpha');
  await terminalInItsFont(t, page);
  await shows('alpha');

  await step('dragged onto the terminal: a picture waits above the box, words and a link go into it, nothing is typed or sent', async () => {
    const terminal = await rectOf('.mobile-terminal-screen');
    sent.length = 0;
    await drop(middle(terminal), { files: [picture('chart.png')] });
    await ready('', 'chart.png');
    await drop(middle(terminal), { items: [{ mimeType: 'text/plain', data: 'two\nlines ' }] });
    await drop(middle(terminal), { items: [{ mimeType: 'text/uri-list', data: 'https://example.com/a' }] });
    await eventually(async () => assert.equal(await box(), 'two\nlines https://example.com/a'));
    assert.deepEqual([typed(), await field()], [[], null], 'nothing typed, no keyboard');
    assert.deepEqual(await rectOf('.mobile-terminal-screen'), terminal, 'the terminal keeps its size');
    await shot('attachments-1-one');
  });

  await step('a card opens over the whole screen and closes again; the keyboard is as it was before', async () => {
    for (const typing of [false, true]) {
      if (typing) await page.evaluate("document.querySelector('[data-terminal-composer]').focus()");
      await press('button', 'Preview chart.png');
      await eventually(async () => assert.deepEqual(await rectOf('[role=dialog][aria-label="Preview chart.png"]'), { x: 0, y: 0, width: WIDTH, height: HEIGHT }));
      await shot('attachments-2-preview');
      await press('[role=dialog] button', 'Close');
      await eventually(async () => assert.equal(await page.evaluate("!!document.querySelector('[role=dialog]')"), false));
      assert.equal(await page.evaluate("document.activeElement.matches('[data-terminal-composer]')"), typing);
    }
    await blur();
  });

  await step('in two halves each has its own; many lie in one row that slides, also above the keyboard', async () => {
    await press('button', 'Split view');
    await press('.sess-name', 'beta', 'right');
    await shows('alpha', 'beta*');
    const names = ['one.png', 'two.png', 'three.png', 'four.png'];
    await pick('[data-side=right]', ...names.map(picture));
    await ready('[data-side=right]', ...names);
    await ready('[data-side=left]', 'chart.png');
    const tall = async (height: number) => {
      await device(WIDTH, HEIGHT, height);
      await eventually(async () => assert.equal(await page.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--app-height')"), height + 'px'));
    };
    for (const height of [HEIGHT, HEIGHT - KEYBOARD]) {
      await tall(height);
      const row = await rectOf('.mobile-terminal[data-side=right] [role=list]'), all = await cards('[data-side=right]');
      within(row, 'right');
      within(all[0], 'right');
      assert.equal(new Set(all.map(({ y }) => y)).size, 1, 'one row');
      assert.ok(all[3].x > HALF + GAP + HALF, 'the last one is beyond the edge');
      assert.ok(row.height < 90, `${row.height}px`);
      await shot(`attachments-3-row-${height}`);
      await free(`${height}px`, '[data-side=right]');
    }
    await tall(HEIGHT);
    await press('button', 'Remove four.png', 'right');   // slides it into view first
    await press('button', 'Remove three.png', 'right');
    await ready('[data-side=right]', 'one.png', 'two.png');
  });

  await step('Send takes the pictures and the text of its half, and leaves the other half alone', async () => {
    await focusField('right');
    await type('look');
    sent.length = 0;
    await tap(middle(await rectOf('.mobile-terminal[data-side=right] .mobile-send')));
    await eventually(() => assert.match(typed().join(''), /^beta:\S+one\.png \S+two\.png lookbeta:\r$/));
    await ready('[data-side=right]');
    await ready('[data-side=left]', 'chart.png');
    assert.equal(await box('[data-side=left]'), 'two\nlines https://example.com/a');
  });

  await step('on a phone: the same row above the box', async () => {
    await device(360, 740);
    await open('?open=workbox%3A%3Abeta');
    await terminalInItsFont(t, page);
    const names = ['a picture with a long name.png', 'five.png', 'six.png'];
    await pick('', ...names.map(picture));
    await ready('', ...names);
    await free('phone');
    const [first, second] = await cards(), { x, width } = await rectOf('[role=list]');
    assert.ok(first.x >= x && first.x + first.width <= x + width && second.y === first.y, JSON.stringify([first, second]));
    assert.ok(x >= 0 && x + width <= 360, `the row ends at the edge of the screen and slides: ${x} ${width}`);
    await shot('attachments-4-phone');
  });
});
