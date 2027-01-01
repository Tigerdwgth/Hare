// 历史从头重放一遍时，看着的人不觉察：放完之前留着原来那张画面，往回看的人还在原来那几行（src/terminal-place.ts）。
// 真 xterm；重放照 zmx 写的样子。每一帧都看的在 tests/terminal-replay-browser.test.mts。
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { openTerminal } from '../src/open-terminal';
import { createReplayKeeper } from '../src/terminal-place';
import { stubTerminalLayout } from './setup-jsdom';

const ROWS = 10, CLEAR = '\x1bc', END = '\x1b[10;1H\x1b[0m\x1b[0 q';
const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\r\n`).join('');
let term: Terminal, host: HTMLElement, keeper: ReturnType<typeof createReplayKeeper>, restore: () => void;

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
async function write(data: string) { term.write(data); await wait(50); }
const above = () => term.buffer.active.baseY - term.buffer.active.viewportY;
const top = () => term.buffer.active.getLine(term.buffer.active.viewportY)!.translateToString(true);
/** 画在屏幕上的第一行和最后一行 */
const shown = () => [...host.querySelectorAll('.xterm-rows > div')].map(row => row.textContent!.trim()).filter(Boolean).filter((_, i, all) => !i || i === all.length - 1).join(' … ');
/** zmx 写的：历史、会话有几行就几个换行、清屏、当前屏、光标和它的样式 */
const state = (to: number, screen = lines(to - ROWS + 2, to)) => `${lines(1, to - ROWS + 1)}${'\r\n'.repeat(ROWS - 1)}\x1b[2J\x1b[H\x1b[0m${screen}${END}`;
/** 自己打开的：页面清一次屏，开发机又清一次 */
async function open(data = '') {
  keeper.expect(term);
  term.write(CLEAR);
  await write(CLEAR + data);
}

beforeEach(async () => {
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement('div'));
  term = new Terminal({ rows: ROWS, cols: 40 });
  openTerminal(term, host);
  restore = stubTerminalLayout(term, { cols: 40, rows: ROWS });
  keeper = createReplayKeeper();
  await open(state(100));
});
afterEach(() => { keeper.dispose(); restore(); term.dispose(); host.remove(); vi.useRealTimers(); });

test('放完之前屏幕上是原来那张，停得再久一点也是；放完一次换上', async () => {
  const old = shown();
  expect(old).toBe('line 92 … line 100');
  const all = state(120);
  const drawn = vi.fn();   // 「回到最新」那颗键、图片都跟着它
  term.onRender(drawn);
  const listen = vi.spyOn(term.parser, 'registerEscHandler');
  await open(all.slice(0, 300));
  expect(listen).not.toHaveBeenCalled();   // 打开多少次都只听一份
  for (let at = 300; at < all.length; at += 300) {
    await wait(1900);
    expect(shown()).toBe(old);
    expect(drawn).not.toHaveBeenCalled();
    await write(all.slice(at, at + 300));
  }
  expect([shown(), above()]).toEqual(['line 112 … line 120', 0]);
  await write('now\r\n');
  expect(shown()).toBe('line 113 … now');
});

test('往回看的人一直看着那几行；relay 刚连上就升到直连，又从头放一遍也是', async () => {
  term.scrollLines(-30);
  await wait(50);
  const reading = top(), old = shown();
  await open(state(100).slice(0, 500));
  await open(state(100).slice(0, 700));
  expect(shown()).toBe(old);
  await write(state(100).slice(700));
  expect([above(), top(), shown()]).toEqual([30, reading, old]);
});

test('离开时程序又打印了四十行：看的还是那几行，只是离末尾更远了', async () => {
  term.scrollLines(-30);
  await wait(50);
  const old = shown();
  await open(state(140));
  expect([shown(), above()]).toEqual([old, 70]);
  // 只往上翻了一点，下面还露着程序正在改的那块画面
  const box = 'box\r\n'.repeat(ROWS - 1);
  await open(state(140, box));
  term.scrollToBottom();
  term.scrollLines(-3);
  await open(state(150, box));
  expect([top(), above()]).toEqual(['line 129', 13]);
  // 头一行到处都有
  const same = (to: number) => state(to).replace(/line \d+0(?=\r)/g, 'same');
  await open(same(200));
  term.scrollToBottom();
  term.scrollLines(-22);
  await open(same(230));
  expect([top(), above()]).toEqual(['same', 52]);
});

test('原来那几行找不到了（宽度变了、程序改写过历史）：回到离末尾同样远的地方', async () => {
  term.scrollLines(-30);
  await open(state(140).replaceAll('line', 'row'));
  expect(above()).toBe(30);
});

test('上一次的重放还没写完，又重新打开了一次：画面照样不动', async () => {
  const old = shown();
  let now = performance.now();
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now += 20);   // 忙的时候 xterm 写一段就让一让
  keeper.expect(term);
  for (const data of [CLEAR, CLEAR, state(120)]) term.write(data);
  keeper.expect(term);
  for (const data of [CLEAR, CLEAR, state(140).slice(0, 500)]) term.write(data);
  const seen = new Set<string>();
  for (let i = 0; i < 100; i++) { await wait(5); seen.add(shown()); }
  seen.delete('line 112 … line 120');   // 上一次的放完了，可能露一下面
  expect([...seen]).toEqual([old]);
  await write(state(140).slice(500));
  clock.mockRestore();
  expect(shown()).toBe('line 132 … line 140');
});

test('别人也打开了这个会话，给大家重放：往回看的也还在原处，中间停了一秒多也是', async () => {
  term.scrollLines(-30);
  await wait(50);
  const reading = top(), old = shown();
  await write(CLEAR + state(100).slice(0, 500));
  await wait(1500);
  expect(shown()).toBe(old);
  await write(state(100).slice(500));
  expect([above(), top(), shown()]).toEqual([30, reading, old]);
});

test('新的历史短了一屏以上，原来看的已经不在了：留在末尾；只少几行的照样回到最顶上', async () => {
  term.scrollToTop();
  await open(state(50));
  expect(above()).toBe(0);
  await write(lines(51, 100));
  term.scrollToTop();
  await open(state(95));
  expect([above() > 0, term.buffer.active.viewportY]).toEqual([true, 0]);
});

test('断在半路：两秒没有新的，就看得见放到了哪；往回看的位置接着记，重连后再放一遍还回得去', async () => {
  term.scrollLines(-30);
  await wait(50);
  const reading = top(), old = shown();
  await open(state(100).slice(0, 500));
  await wait(1900);
  expect(shown()).toBe(old);
  await wait(200);
  expect(shown()).not.toBe(old);
  await open(state(100));
  expect([top(), shown()]).toEqual([reading, old]);
});

test('放得太慢：十秒后看着它放；屏幕上原来什么都没有的，只等一秒', async () => {
  const old = shown();
  await open();
  for (let i = 1; i <= 11; i++) {
    await write(lines(i * 20, i * 20 + 19));
    expect([i, shown()]).toEqual([i, i < 11 ? old : 'line 231 … line 239']);
    await wait(950);
  }

  await write(CLEAR);
  await wait(3000);
  await open();
  await write(lines(1, 30));
  await wait(800);
  expect(shown()).toBe('');
  await wait(200);
  expect(shown()).toBe('line 22 … line 30');
});

test('刚开的会话没有历史可放：它打印的头一屏马上看得见；同一个终端里重新开的，停一下就换上', async () => {
  await write(CLEAR);
  await wait(3000);
  await open();
  for (let i = 1; i <= 3; i++) {
    await write(`step ${i}\r\n`);
    expect(shown()).toBe(i === 1 ? 'step 1' : `step 1 … step ${i}`);
  }
  await open();
  await wait(1000);
  expect(shown()).toBe('step 1 … step 3');
  await write('again $ ');
  await wait(200);
  expect(shown()).toBe('step 1 … step 3');
  await wait(80);
  expect(shown()).toBe('again $');
  await write('pwd');
  expect(shown()).toBe('again $ pwd');
});

test('这时人自己滚了、点了：马上看得见，也不再替他滚；动的是旁边那个终端不算', async () => {
  const beside = document.body.appendChild(document.createElement('div'));
  for (const [el, type, taken] of [
    [term.element!, 'wheel', true], [term.element!, 'touchstart', true], [term.element!, 'touchmove', true], [term.element!, 'pointerdown', true],
    [beside, 'wheel', false], [beside, 'pointerdown', false],
  ] as const) {
    term.scrollToBottom();
    term.scrollLines(-30);
    await wait(50);
    const old = shown();
    await open(state(100).slice(0, 500));
    el.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { touches: [], targetTouches: [], changedTouches: [] }));
    await wait(50);
    expect([type, shown() !== old]).toEqual([type, taken]);
    await write(state(100).slice(500));
    expect([type, above()]).toEqual([type, taken ? 0 : 30]);
    window.dispatchEvent(new Event('pointerup'));
  }
  beside.remove();
});

test('在终端里打字、发出一行：到末尾去，画面照样等放完；在输入框里打字不算', async () => {
  const box = document.body.appendChild(document.createElement('textarea'));
  for (const [act, left] of [
    [() => term.textarea!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true })), 0],
    [() => keeper.toEnd(), 0],
    [() => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true })), 30],
  ] as const) {
    term.scrollToBottom();
    term.scrollLines(-30);
    await wait(50);
    const old = shown();
    await open(state(100).slice(0, 500));
    act();
    await wait(50);
    expect(shown()).toBe(old);
    await write(state(100).slice(500));
    expect(above()).toBe(left);
  }
  box.remove();
});

test('放的时候焦点来去、原来选着字：画面不动', async () => {
  term.selectLines(92, 94);
  await wait(50);
  const old = shown();
  await open(state(120).slice(0, 500));
  term.focus();
  term.blur();
  await wait(50);
  expect(shown()).toBe(old);
  await write(state(120).slice(500));
  expect(shown()).toBe('line 112 … line 120');
});

test('程序自己清屏，不是重放：写了什么马上看得见；那时正往回看的，过后程序换光标的样式也不会跳回去', async () => {
  for (let i = 1; i <= 3; i++) {
    await write(`${CLEAR}tick ${i}`);
    expect(shown()).toBe(`tick ${i}`);
  }
  await write(`\r\n${lines(1, 100)}`);
  term.scrollLines(-30);
  await write(CLEAR + lines(1, 60));
  await wait(2100);
  await write('\x1b[5 q');
  expect(above()).toBe(0);
});

test('全屏程序不管：清屏前在里面、重放之后进了里面都不滚', async () => {
  const full = `\x1b[?1049hfull screen${END}`;
  await write('\x1b[?1049h\x1b[Hmenu\x1b[H');   // 光标停在左上角的
  await open();
  expect(shown()).toBe('menu');
  await write(full);
  expect([term.buffer.active.type, above(), shown()]).toEqual(['alternate', 0, 'full screen']);
  await write('\x1b[?1049l');
  await write(lines(1, 100));
  term.scrollLines(-30);
  await open(full);
  expect([term.buffer.active.type, above()]).toEqual(['alternate', 0]);
});

test('放到一半关掉终端，先拆哪个都行', async () => {
  await open(state(100).slice(0, 500));
  term.dispose();
  keeper.dispose();
  await wait(20_000);
});
