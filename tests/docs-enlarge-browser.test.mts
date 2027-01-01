// 手机、平板上点文档里的图放大看（docs/project-docs.md），在真 Chrome 里用真的触摸事件：手指底下的那一处不挪，四个边都滚得到，关掉后文档还在原处。
import { after, before, describe, it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deflateSync, crc32 } from 'node:zlib';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { chrome, startDocsInChrome, turn, until, type Docs, type Page } from './fixtures/docs-in-chrome.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';

/** A PNG in squares of 100 px, each of another colour. */
function png(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width); head.writeUInt32BE(height, 4); head.set([8, 2], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.set([x / width * 255, y / height * 255, (Math.floor(x / 100) + Math.floor(y / 100)) % 2 * 160 + 60], y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const TEXT = `# Pictures\n\n${'Some words above the map. '.repeat(20)}\n\n![A map](map.png)\n\n[![A badge](map.png)](https://example.com/map)\n\n![Small](small.png) in a line.\n\n`
  + `\`\`\`mermaid\nflowchart TD\n  A[Order] --> B{Paid?}\n  B -->|yes| C[Ship it]\n  B -->|no| D[Ask again]\n  D --> B\n  C --> E[Tell the shopper]\n  click D "notes.md"\n  click E "https://example.com/shopper"\n\`\`\`\n\n${'More words below it. '.repeat(200)}\n`;

/** Diagrams that do not fit a window, a picture in a node, a picture whose written height no longer fits its width on a narrow screen. */
const steps = (direction: string, count: number) => `\`\`\`mermaid\nflowchart ${direction}\n${Array.from({ length: count }, (_, i) => `  S${i}[Step number ${i}]${i ? `\n  S${i - 1} --> S${i}` : ''}`).join('\n')}\n\`\`\`\n\n`;
const SHAPES = `# Shapes\n\n${steps('LR', 14)}${steps('TD', 16)}${steps('LR', 5)}<img src="map.png" alt="Written" width="1234" height="567">\n\n`
  + `\`\`\`mermaid\nflowchart LR\n  A["<img src='data:image/png;base64,${png(60, 60).toString('base64')}' width='60' height='60'/> Database"] --> B[Backup]\n\`\`\`\n`;
const diagram = (nth: number) => `document.querySelectorAll('.md-mermaid > svg')[${nth}]`, [WIDE, TALL, FLAT, , LABELLED] = [diagram(0), diagram(1), diagram(2), '', diagram(3)];

interface Box { x: number; y: number; width: number; height: number }

describe('a picture of a document over the whole window', { skip: !fs.existsSync(chrome) && 'Chrome unavailable' }, () => {
  let demo: Docs['demo'], open: Docs['open'], openOnDevice: Docs['openOnDevice'];
  const cleanup = new FixtureCleanup();
  after(() => cleanup.close());
  before(async () => {
    ({ demo, open, openOnDevice } = await startDocsInChrome(cleanup, { 'pictures.md': TEXT, 'shapes.md': SHAPES, 'notes.md': '# Notes\n\nFrom the diagram.\n' }));
    fs.writeFileSync(path.join(demo.project, 'map.png'), png(1600, 1000));
    fs.writeFileSync(path.join(demo.project, 'small.png'), png(60, 20));
  });

  const SHOWN = `document.querySelector('.enlarged > div > *')`, MAP = `document.querySelector('.md-body img[alt="A map"]')`;
  function fingers(page: Page) {
    const touch = (type: string, points: number[][]) => page.s('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
    const box = (element: string) => page.evaluate(`(() => { const { x, y, width, height } = ${element}.getBoundingClientRect(); return { x, y, width, height }; })()`) as Promise<Box>;
    const tap = async (x: number, y: number) => { await touch('touchStart', [[x, y]]); await touch('touchEnd', []); };
    /** Where on the picture this point of the window is, from 0 to 1. */
    const spot = async (x: number, y: number) => { const at = await box(SHOWN); return [(x - at.x) / at.width, (y - at.y) / at.height]; };
    return {
      box, tap, spot, touch,
      opened: () => page.evaluate(`!!document.querySelector('.enlarged')`) as Promise<boolean>,
      async press(key: string, code: number) { for (const type of ['rawKeyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: code }); },
      /** Brings it to the middle of the document and says where it is. */
      async show(element: string) { await page.evaluate(`${element}.scrollIntoView({ block: 'center' })`); await cdp.sleep(300); return box(element); },
      /** Once it is there it has come to rest. */
      async openAt(x: number, y: number) { await tap(x, y); await until(page, SHOWN); await cdp.sleep(350); return box(SHOWN); },
      async close() { await page.clickEl('.enlarged-close'); await until(page, `!document.querySelector('.enlarged')`); },
      async twice(x: number, y: number) { await tap(x, y); await cdp.sleep(80); await tap(x, y); await cdp.sleep(350); },
      async spread([ax, ay]: number[], [bx, by]: number[], [cx, cy]: number[], [dx, dy]: number[]) {
        await touch('touchStart', [[ax!, ay!], [bx!, by!]]);
        for (let i = 1; i <= 10; i++) await touch('touchMove', [[ax! + (cx! - ax!) * i / 10, ay! + (cy! - ay!) * i / 10], [bx! + (dx! - bx!) * i / 10, by! + (dy! - by!) * i / 10]]);
      },
      shot: async (name: string) => { if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `enlarged-${name}.png`)); },
    };
  }
  const near = (actual: number[], expected: number[], within: number, what: string) =>
    assert.ok(actual.every((value, i) => Math.abs(value - expected[i]!) < within), `${what}: ${actual.map(v => v.toFixed(3))} instead of ${expected.map(v => v.toFixed(3))}`);

  for (const [width, height] of [[960, 640], [1024, 1366], [390, 844]] as const) it(`is enlarged where the finger is, and every edge can be reached, at ${width}x${height}`, async t => {
    const page = await openOnDevice(t, 'pictures.md', width, height), { box, openAt, twice, spot, spread, touch, opened, press, show, shot } = fingers(page);
    await until(page, `${MAP}?.complete && document.querySelector('[data-mermaid=ok] svg')`);
    const before = await show(MAP), place = await page.evaluate(`document.querySelector('[data-doc-scroll]').scrollTop`);
    const whole = await openAt(before.x + before.width / 4, before.y + before.height / 4);
    assert.ok(whole.width >= before.width && whole.x >= 0 && whole.y >= 0 && whole.x + whole.width <= width && whole.y + whole.height <= height, JSON.stringify({ before, whole }));
    await shot(`${width}-opened`);

    // twice at a spot: that spot stays, and it is larger
    const at = [whole.x + whole.width * 0.6, whole.y + whole.height * 0.4] as const, there = await spot(...at);
    await twice(...at);
    // where the picture is still lower than the window it stays in the middle instead
    const centered = ({ y, height: high }: Box) => high < height && Math.abs(y + high / 2 - height / 2) < 1, large = await box(SHOWN);
    near((await spot(...at)).slice(0, centered(large) ? 1 : 2), there, 0.01, 'the spot that was tapped twice');
    assert.ok(Math.abs((await box(SHOWN)).width / whole.width - 2.5) < 0.05, `${(await box(SHOWN)).width} after ${whole.width}`);
    await shot(`${width}-larger`);
    const reach = await page.evaluate(`(() => { const box = document.querySelector('.enlarged'), at = () => ${SHOWN}.getBoundingClientRect(); box.scrollTo(0, 0); const a = at(); box.scrollTo(1e6, 1e6); const b = at(); return [a.left, a.top, innerWidth - b.right, innerHeight - b.bottom]; })()`) as number[];
    assert.ok(reach.every(gap => gap >= -1), `the edges end at ${reach}`);
    await twice(width / 2, height / 2);
    near([(await box(SHOWN)).width], [whole.width], 1, 'back to the size it opened with');

    // two fingers: what was between them stays between them, also when they wander
    const a = [width / 2 - 40, height / 2 - 20], b = [width / 2 + 40, height / 2 + 20], c = [width / 2 - 100, height / 2 - 20], d = [width / 2 + 60, height / 2 + 60];
    const between = await spot(width / 2, height / 2), middle = [(c[0]! + d[0]!) / 2, (c[1]! + d[1]!) / 2] as const;
    await spread(a, b, c, d);
    near(await spot(...middle), between, 0.01, 'the spot between the fingers');
    const held = await box(SHOWN);
    assert.ok(held.width > whole.width * 1.8, `${held.width} after ${whole.width}`);
    await touch('touchEnd', []);
    await cdp.sleep(350);
    near([(await box(SHOWN)).width], [held.width], 1, 'the size when they let go');
    if (!centered(await box(SHOWN))) near(await spot(...middle), between, 0.01, 'the same spot when they let go');
    await shot(`${width}-pinched`);

    // the agent takes the picture out of the document meanwhile: as large as before, at the same place
    const pinched = await box(SHOWN);
    fs.writeFileSync(path.join(demo.project, 'pictures.md'), TEXT.replace('![A map](map.png)', 'The map is gone.'));
    t.after(() => fs.writeFileSync(path.join(demo.project, 'pictures.md'), TEXT));
    await until(page, `!${MAP}`);
    assert.deepEqual(await box(SHOWN), pinched, 'a picture being looked at stays as it is');
    fs.writeFileSync(path.join(demo.project, 'pictures.md'), TEXT);
    await until(page, `${MAP}?.complete`);
    await spread([width / 2 - 100, height / 2], [width / 2 + 100, height / 2], [width / 2 - 2, height / 2], [width / 2 + 2, height / 2]);
    await touch('touchEnd', []);
    await cdp.sleep(350);
    const least = await box(SHOWN);
    assert.ok(least.width <= whole.width + 1 && least.x >= 0 && least.x + least.width <= width && least.height <= height, `as small as all of it in sight: ${JSON.stringify(least)}`);

    assert.equal(await opened(), true);
    await press('Escape', 27);
    await until(page, `!document.querySelector('.enlarged')`);
    assert.ok(await page.evaluate(`document.querySelector('[data-doc-scroll]').checkVisibility()`), 'Escape closes the picture, not the document');
    near([await page.evaluate(`document.querySelector('[data-doc-scroll]').scrollTop`) as number], [place as number], 2, 'where the document was');
  });

  it('is enlarged where the finger is, at once, when the system asks for less motion', async t => {
    const page = await openOnDevice(t, 'pictures.md', 390, 844), { box, openAt, tap, spot, spread, touch, show } = fingers(page);
    await page.s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await until(page, `${MAP}?.complete`);
    const before = await show(MAP), whole = await openAt(before.x + before.width / 2, before.y + before.height / 2), at = [whole.x + whole.width * 0.6, whole.y + whole.height * 0.4] as const;
    const [there] = await spot(...at);
    await tap(...at);
    await tap(...at);
    near([(await box(SHOWN)).width], [whole.width * 2.5], 1, 'the size after two taps');
    near((await spot(...at)).slice(0, 1), [there!], 0.01, 'the spot that was tapped twice');
    await spread([155, 422], [235, 422], [35, 422], [355, 422]);
    const [between] = await spot(195, 422);
    await touch('touchEnd', []);
    near((await spot(195, 422)).slice(0, 1), [between!], 0.01, 'the spot between the fingers when they let go');
  });

  it('opens a diagram too long for the window larger than in the document, where it was tapped', async t => {
    const page = await openOnDevice(t, 'shapes.md', 390, 844), { box, spot, show, openAt, close, shot, spread, touch } = fingers(page);
    await until(page, `document.querySelectorAll('[data-mermaid=ok] svg').length === 4`);
    for (const [name, element] of [['wide', WIDE], ['tall', TALL]] as const) {
      await page.evaluate(`{ const { parentElement: box } = ${element}; box.scrollLeft = box.scrollWidth * .6; }`);
      const before = await show(element), at = [250, (Math.max(before.y, 100) + Math.min(before.y + before.height, 800)) / 2] as const, there = [(at[0] - before.x) / before.width, (at[1] - before.y) / before.height];
      const whole = await openAt(...at), now = await spot(...at);
      assert.ok(whole.width > before.width * 1.1, JSON.stringify({ name, before, whole }));
      near(name === 'wide' ? now.slice(0, 1) : now.slice(1), name === 'wide' ? there.slice(0, 1) : there.slice(1), 0.01, `the spot of the ${name} one that was tapped`);
      await shot(name);
      await spread([95, 422], [295, 422], [193, 422], [197, 422]);
      await touch('touchEnd', []);
      await cdp.sleep(350);
      const all = await box(SHOWN);
      assert.ok(all.x >= 0 && all.y >= 0 && all.x + all.width <= 390 && all.y + all.height <= 844, `pinched, all of it: ${JSON.stringify(all)}`);
      await close();
    }
  });

  it('keeps what is looked at when the window is turned', async t => {
    const page = await openOnDevice(t, 'shapes.md', 844, 390), { box, spot, show, twice, openAt, close } = fingers(page);
    await until(page, `document.querySelectorAll('[data-mermaid=ok] svg').length === 4 && ${MAP.replace('A map', 'Written')}?.complete`);
    const inside = ({ x, y, width, height }: Box, [wide, high]: number[]) => x >= 0 && y >= 0 && x + width <= wide! && y + height <= high!;
    const turned = async (width: number, height: number) => { await turn(page, width, height); await cdp.sleep(600); return box(SHOWN); };
    // all of it stays all of it, and two taps twice come back to that
    const flat = await show(FLAT), whole = await openAt(flat.x + flat.width / 2, flat.y + flat.height / 2);
    assert.ok(whole.width > 600 && inside(whole, [844, 390]), JSON.stringify({ flat, whole }));
    const upright = await turned(390, 844);
    assert.ok(upright.width > 300 && inside(upright, [390, 844]), `after turning: ${JSON.stringify(upright)}`);
    await twice(195, 422);
    assert.ok((await box(SHOWN)).width > upright.width * 2);
    await twice(195, 422);
    near([(await box(SHOWN)).width], [upright.width], 1, 'back to all of it');
    near([(await turned(844, 390)).width], [whole.width], 1, 'and back');
    await close();
    // enlarged: as large as before, the same spot in the middle; where that is too far, up to the edge
    await turned(390, 844).catch(() => null);
    const map = await show(MAP.replace('A map', 'Written')), first = await openAt(map.x + map.width / 2, map.y + map.height / 2);
    near([map.width / map.height, first.width / first.height], [1.6, 1.6], 0.02, 'as wide and as high as the picture itself');
    await twice(195, 422);
    const large = await box(SHOWN), middle = await spot(195, 422), sideways = await turned(844, 390);
    near([sideways.width], [large.width], 1, 'as large');
    near(await spot(422, 195), middle, 0.01, 'the middle');
    await turned(390, 844);
    await page.evaluate(`document.querySelector('.enlarged').scrollLeft = 1e6`);
    await cdp.sleep(200);
    const edge = await turned(844, 390);
    assert.ok(Math.abs(edge.x + edge.width - 832) < 1.5, `the right edge stays in sight: ${JSON.stringify(edge)}`);
  });

  // DevTools lifts all fingers together. Here the page gets the events a screen sends when they come and go one by one.
  it('follows the two fingers that came last, and then the one that is left', async t => {
    const page = await openOnDevice(t, 'pictures.md', 960, 640), { box, spot, show, openAt } = fingers(page);
    await until(page, `${MAP}?.complete`);
    const map = await show(MAP), whole = await openAt(map.x + map.width / 2, map.y + map.height / 2), width = async () => (await box(SHOWN)).width;
    const send = (type: string, ...points: number[][]) => page.evaluate(`{
      const target = document.querySelector('.enlarged'), touches = ${JSON.stringify(points)}.map(([clientX, clientY, identifier]) => new Touch({ target, clientX, clientY, identifier }));
      target.dispatchEvent(new TouchEvent('${type}', { bubbles: true, cancelable: true, touches, targetTouches: touches }));
    }`);
    // a thumb holds the tablet at its edge, two fingers of the other hand spread
    const thumb = [6, 600, 0];
    await send('touchstart', thumb);
    await send('touchstart', thumb, [430, 320, 1]);
    await send('touchstart', thumb, [430, 320, 1], [530, 320, 2]);
    const held = await spot(480, 320);
    for (let i = 1; i <= 10; i++) await send('touchmove', thumb, [430 - 5 * i, 320, 1], [530 + 5 * i, 320, 2]);
    near([await width()], [whole.width * 2], 1, 'twice as far apart');
    near(await spot(480, 320), held, 0.005, 'the spot between them');
    // the thumb leaves, then one of the two: nothing jumps, and the last one moves it on
    await send('touchend', [380, 320, 1], [580, 320, 2]);
    await send('touchmove', [380, 321, 1], [580, 321, 2]);
    near([await width()], [whole.width * 2], 1, 'without the thumb');
    await send('touchend', [580, 321, 2]);
    await cdp.sleep(350);
    const before = await box(SHOWN);
    near([before.width], [whole.width * 2], 1, 'with one left');
    for (let i = 1; i <= 10; i++) await send('touchmove', [580 - 10 * i, 321 - 4 * i, 2]);
    const after = await box(SHOWN);
    near([after.x - before.x, after.y - before.y], [-100, -40], 1.5, 'moved with the finger');
    // and another one joins it again
    await send('touchstart', [480, 281, 2], [280, 281, 3]);
    await send('touchmove', [480, 281, 2], [380, 281, 3]);
    near([await width()], [whole.width], 1, 'half as far apart');
    await send('touchend');
    await cdp.sleep(350);
    const all = await box(SHOWN);
    near([all.x + all.width / 2, all.y + all.height / 2, all.width], [480, 320, whole.width], 1, 'all of it again');
  });

  it('shows a diagram no smaller than the document does, and nothing in it leads away', async t => {
    const page = await openOnDevice(t, 'pictures.md', 960, 640), { box, tap, twice, show, press, opened, openAt, shot } = fingers(page);
    const DIAGRAM = `document.querySelector('.md-mermaid > svg')`;
    await until(page, `document.querySelector('[data-mermaid=ok] svg')`);
    await page.evaluate('window.opened = []; window.open = url => { opened.push(url); return null; }');
    const before = await show(DIAGRAM), whole = await openAt(before.x + before.width / 2, before.y + 30), place = await box(`${SHOWN}.parentElement`), address = await page.evaluate('location.href');
    assert.ok(whole.width >= before.width - 1, JSON.stringify({ before, whole }));
    near([whole.width, whole.height], [place.width, place.height], 1, 'the diagram fills its place');
    await shot('diagram');
    for (const text of ['Tell the shopper', 'Ask again']) {
      const node = await box(`[...${SHOWN}.querySelectorAll('.node')].find(el => el.textContent.includes('${text}'))`);
      await tap(node.x + node.width / 2, node.y + node.height / 2);
      await cdp.sleep(400);
    }
    assert.deepEqual([await opened(), await page.evaluate('location.href'), await page.evaluate('opened')], [true, address, []]);
    await twice(480, 320);
    assert.ok((await box(SHOWN)).width > whole.width * 2);
    // letters typed meanwhile go nowhere
    await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'x', code: 'KeyX', text: 'x', windowsVirtualKeyCode: 88 });
    await cdp.sleep(200);
    assert.equal(await page.evaluate(`[...document.querySelectorAll('[data-terminal-composer]')].map(box => box.value).join()`), '');
    assert.equal(await opened(), true);
    await press('Escape', 27);
    await until(page, `!document.querySelector('.enlarged')`);
  });

  it('opens the diagram when a picture in one of its nodes is tapped; words selected in it with a mouse stay selected', async t => {
    const page = await openOnDevice(t, 'shapes.md', 960, 640), { box, show, openAt, close, opened } = fingers(page);
    await until(page, `${LABELLED}?.querySelector('img')?.complete`);
    await show(LABELLED);
    const icon = await box(`${LABELLED}.querySelector('img')`);
    await openAt(icon.x + icon.width / 2, icon.y + icon.height / 2);
    assert.equal(await page.evaluate(`${SHOWN}.tagName`), 'svg');
    await close();
    const words = await box(`[...${LABELLED}.querySelectorAll('.nodeLabel')].find(el => el.textContent.includes('Backup'))`), y = words.y + words.height / 2;
    await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', x: words.x + 1, y, button: 'left', clickCount: 1 });
    for (const part of [.3, .6, 1]) await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: words.x + words.width * part - 1, y, button: 'left', buttons: 1 });
    await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', x: words.x + words.width - 1, y, button: 'left', clickCount: 1 });
    await cdp.sleep(300);
    assert.deepEqual([await opened(), await page.evaluate('String(getSelection())')], [false, 'Backup']);
  });

  it('leaves alone what is not a picture to look at: one in a link, a small one in a line, one under selected words', async t => {
    const page = await openOnDevice(t, 'pictures.md', 960, 640), { tap, show, opened } = fingers(page);
    await until(page, `${MAP}?.complete && document.querySelector('.md-body img[alt="Small"]')?.complete`);
    await page.evaluate(`document.querySelector('.md-body a').addEventListener('click', e => { window.followed = true; e.preventDefault(); })`);
    for (const alt of ['A badge', 'Small']) {
      const at = await show(`document.querySelector('.md-body img[alt="${alt}"]')`);
      await tap(at.x + at.width / 2, at.y + at.height / 2);
      await cdp.sleep(300);
      assert.equal(await opened(), false, alt);
    }
    assert.equal(await page.evaluate('window.followed'), true, 'the link was followed');
    const at = await show(MAP);
    await page.evaluate(`getSelection().selectAllChildren(document.querySelector('.md-body p')); true`);
    await tap(at.x + at.width / 2, at.y + at.height / 2);
    await cdp.sleep(300);
    assert.equal(await opened(), false, 'this tap was for the selection');
    await page.evaluate('getSelection().removeAllRanges()');
    await tap(at.x + at.width / 2, at.y + at.height / 2);
    await until(page, SHOWN);
    await page.clickEl('.enlarged-close');
    await until(page, `!document.querySelector('.enlarged')`);
  });

  for (const device of ['a tablet', 'the desktop page']) it(`opens a link in a diagram as any other, on ${device}`, async t => {
    const page = device === 'a tablet' ? await openOnDevice(t, 'pictures.md', 960, 640) : await open(t, 'pictures.md');
    const node = (text: string) => `[...document.querySelectorAll('[data-mermaid=ok] .node')].find(el => el.checkVisibility() && el.textContent.includes('${text}'))`;
    await until(page, node('Ask again'));
    await page.evaluate('window.opened = []; window.open = (...args) => { opened.push(args); return null; }');
    for (const text of ['Tell the shopper', 'Ask again']) {
      await page.evaluate(`${node(text)}.scrollIntoView({ block: 'center' })`);
      await cdp.sleep(300);
      const at = await page.evaluate(`(() => { const r = ${node(text)}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`) as { x: number; y: number };
      for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
      await cdp.sleep(200);
    }
    await until(page, `[...document.querySelectorAll('.md-body h1')].some(el => el.checkVisibility() && el.textContent === 'Notes')`);
    assert.deepEqual(await page.evaluate('opened'), [['https://example.com/shopper', '_blank', 'noopener,noreferrer']]);
    assert.equal(await page.evaluate(`!!document.querySelector('.enlarged')`), false);
  });

  it('changes nothing on the desktop page', async t => {
    const page = await open(t, 'pictures.md'), MAP_THERE = `document.querySelector('.docs-panel[data-active=true] .md-body img[alt="A map"]')`;
    await until(page, `${MAP_THERE}?.complete`);
    await page.evaluate(`${MAP_THERE}.scrollIntoView({ block: 'center' })`);
    await cdp.sleep(300);
    const at = await page.evaluate(`(() => { const r = ${MAP_THERE}.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`) as { x: number; y: number };
    for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 });
    await cdp.sleep(400);
    assert.equal(await page.evaluate(`!!document.querySelector('.enlarged')`), false);
  });
});
