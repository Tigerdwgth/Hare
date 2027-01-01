// 历史重放之后回到原来离末尾那么远的地方。真 xterm（不画出来），真定时器。
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { createPlaceKeeper } from '../src/terminal-place';

const sleep = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
const history = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\r\n`).join('');
let term: Terminal, place: ReturnType<typeof createPlaceKeeper>;
const write = (data: string) => new Promise<void>(done => { term.write(data, done); });
const above = () => term.buffer.active.baseY - term.buffer.active.viewportY;
const top = () => term.buffer.active.getLine(term.buffer.active.viewportY)!.translateToString(true);
/** 清屏，从头重放 */
async function replay(data = history(1, 100)) {
  place.beforeClear(term);
  await write('\x1bc');
  await write(data);
}

beforeEach(async () => {
  term = new Terminal({ rows: 10, cols: 40, allowProposedApi: true });
  place = createPlaceKeeper();
  await write(history(1, 100));
});
afterEach(() => { place.forget(); term.dispose(); });

test('往回看的人还在原来那几行；一直在末尾的留在末尾', async () => {
  await replay();
  await sleep(250);
  expect(above()).toBe(0);
  term.scrollLines(-30);
  const reading = top();
  await replay();
  expect(above()).toBe(0);
  await sleep(250);
  expect([above(), top()]).toEqual([30, reading]);
});

test('新的历史短了一屏以上，原来看的已经不在了：留在末尾；只少几行的照样回到最顶上', async () => {
  term.scrollToTop();
  await replay(history(1, 50));
  await sleep(250);
  expect(above()).toBe(0);
  await write(history(51, 100));
  term.scrollToTop();
  await replay(history(1, 95));
  await sleep(250);
  expect(term.buffer.active.viewportY).toBe(0);
});

test('还没回去又重放一次（relay 刚连上就升直连）：记的是最早那次', async () => {
  term.scrollLines(-30);
  await replay();
  await replay();
  await sleep(250);
  expect(above()).toBe(30);
});

test('等输出停下来；程序一直在写，最多等 1.5 秒', async () => {
  term.scrollLines(-30);
  await replay(history(1, 50));
  await sleep(100);
  await write(history(51, 100));
  await sleep(100);
  expect(above()).toBe(0);
  await sleep(150);
  expect(above()).toBe(30);

  term.scrollToBottom();
  term.scrollLines(-20);
  place.beforeClear(term);
  const started = Date.now();
  await write('\x1bc' + history(1, 100));
  while (above() === 0) { await write('\x1b[H*'); await sleep(50); }
  expect(above()).toBe(20);
  expect(Date.now() - started).toBeGreaterThan(1400);
  expect(Date.now() - started).toBeLessThan(2500);
});

test('这时人自己滚了、点了，或者要到末尾去：不再替他滚；动的是旁边那个终端不算', async () => {
  const [own, beside] = [0, 1].map(() => document.body.appendChild(document.createElement('div')));
  Object.defineProperty(term, 'element', { value: own });   // 没画出来的 xterm 没有它
  const on = (el: HTMLElement, type: string) => () => { el.dispatchEvent(new Event(type, { bubbles: true })); };
  for (const [act, left] of [
    [on(own, 'wheel'), 0], [on(own, 'touchstart'), 0], [on(own, 'pointerdown'), 0], [() => place.forget(), 0],
    [on(beside, 'wheel'), 30], [on(beside, 'pointerdown'), 30],
  ] as const) {
    term.scrollToBottom();
    term.scrollLines(-30);
    await replay();
    act();
    await sleep(250);
    expect(above()).toBe(left);
  }
});

test('重放时在终端里按了键（打字、Shift+PageUp）：不再替他滚；在输入框里打字不算', async () => {
  const [keyboard, box] = [0, 1].map(() => document.body.appendChild(document.createElement('textarea')));
  Object.defineProperty(term, 'textarea', { value: keyboard });   // 没画出来的 xterm 没有它；真的见 tests/typing-through-drops-browser.test.mts
  for (const [typedIn, left] of [[keyboard, 0], [box, 30]] as const) {
    term.scrollToBottom();
    term.scrollLines(-30);
    await replay();
    typedIn.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    await sleep(250);
    expect(above()).toBe(left);
  }
});

test('全屏程序不管：清屏前在里面、重放之后进了里面都不滚', async () => {
  await write('\x1b[?1049h');
  await replay('\x1b[?1049h\x1b[Hfull screen');
  await sleep(250);
  expect([term.buffer.active.type, above()]).toEqual(['alternate', 0]);
  await write('\x1b[?1049l');
  await write(history(1, 100));
  term.scrollLines(-30);
  await replay(history(1, 100) + '\x1b[?1049h\x1b[Hfull screen');
  await sleep(250);
  expect([term.buffer.active.type, above()]).toEqual(['alternate', 0]);
});
