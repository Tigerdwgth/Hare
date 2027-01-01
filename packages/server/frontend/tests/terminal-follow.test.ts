// 没有人往上翻，终端就一直停在末尾（src/terminal-follow.ts），以及手指什么时候才算在滚（src/terminal-touch-scroll.js）。
// 真 xterm。窗口变了之后滚一下跳出去几百行，要真浏览器才有：tests/terminal-follow-browser.test.mts。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { openTerminal } from '../src/open-terminal';
import { attachTerminalTouchScroll } from '../src/terminal-touch-scroll';
import { CELL_HEIGHT, stubTerminalLayout } from './setup-jsdom';

const ROWS = 10, HISTORY = 50;
let term: Terminal, host: HTMLElement, printed: number, sent: string, release: () => void, restore: () => void;

const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);
async function write(data: string) { term.write(data); await wait(50); }
const print = (lines: number) => write(Array.from({ length: lines }, () => `\r\nline ${++printed}`).join(''));
const above = () => term.buffer.active.baseY - term.buffer.active.viewportY;
/** 看得见的最后一行 */
const last = () => term.buffer.active.getLine(term.buffer.active.viewportY + term.rows - 1)!.translateToString(true);

beforeEach(async () => {
  vi.useFakeTimers();
  host = document.body.appendChild(document.createElement('div'));
  term = new Terminal({ rows: ROWS, cols: 40, scrollback: HISTORY });
  printed = 0;
  sent = '';
  openTerminal(term, host);
  restore = stubTerminalLayout(term, { cols: 40, rows: ROWS });
  release = attachTerminalTouchScroll(term, host, (text: string) => { sent += text; });
  await print(40);
});
afterEach(() => { release(); restore(); term.dispose(); host.remove(); vi.useRealTimers(); });

describe('翻看与蹭一下', () => {
  test('往上不到两行，停手一秒后回到末尾；这期间来的输出不算', async () => {
    term.scrollLines(-1);
    await print(5);
    expect(above()).toBe(6);
    await wait(1000);
    expect(above()).toBe(0);
    await print(5);
    expect(last()).toBe(`line ${printed}`);
  });

  test('一行一行慢慢往上翻，停顿不到一秒：加起来两行就算翻看，来了输出也留在原处', async () => {
    term.scrollLines(-1);
    await wait(900);
    term.scrollLines(-1);
    const reading = last();
    await wait(1500);
    await print(5);
    expect([above(), last()]).toEqual([7, reading]);
  });

  test('翻回离末尾不到两行就回到末尾；新输出把末尾推远了的，翻回同样多不算', async () => {
    term.scrollLines(-20);
    term.scrollLines(19);
    await wait(1100);
    expect(above()).toBe(0);

    term.scrollLines(-8);
    await print(6);
    term.scrollLines(7);
    await wait(1500);
    expect(above()).toBe(7);
  });
});

test('蹭了一下就打开了全屏程序：退出来时在末尾', async () => {
  term.scrollLines(-1);
  await write('\x1b[?1049h');
  await wait(1500);
  await write('\x1b[?1049l');
  expect(above()).toBe(0);
});

test('手指还按着时画面不动，松手后才回到末尾', async () => {
  const pointer = (type: string, target: EventTarget) => target.dispatchEvent(new PointerEvent(type, { pointerId: 1, isPrimary: true, bubbles: true }));
  pointer('pointerdown', term.element!);
  term.scrollLines(-1);
  await wait(3000);
  expect(above()).toBe(1);
  pointer('pointerup', document.body);   // 鼠标可能已经拖到终端外面
  await wait(900);
  pointer('pointerdown', term.element!);
  await wait(3000);
  expect(above()).toBe(1);
  pointer('pointerup', term.element!);
  await wait(900);
  expect(above()).toBe(1);
  await wait(200);
  expect(above()).toBe(0);
});

test('终端关掉以后不留定时器', async () => {
  term.scrollLines(-1);
  term.dispose();
  await wait(3000);
  expect(vi.getTimerCount()).toBe(0);
});

describe('看着的那一屏被新输出挤出历史', () => {
  test('最后一行也挤掉了才回到末尾', async () => {
    await print(HISTORY);   // 历史满了
    term.scrollLines(-20);
    const reading = term.buffer.active.viewportY + ROWS, seen = last();
    await print(reading - 1);
    expect([term.buffer.active.viewportY, term.buffer.active.getLine(0)!.translateToString(true)]).toEqual([0, seen]);
    await print(1);
    expect([above(), last()]).toEqual([0, `line ${printed}`]);
  });

  test('窗口变窄，历史重新折行、挤掉一大半：还在翻看，从改完时看着的一屏算起', async () => {
    await write(Array.from({ length: HISTORY + ROWS }, () => `\r\nline ${++printed} ${'x'.repeat(25)}`).join(''));
    term.scrollLines(-15);
    term.resize(12, ROWS);   // 一行折成三行
    await wait(1500);
    expect(above()).toBe(15);
    const reading = term.buffer.active.viewportY + ROWS;
    await print(reading - 1);
    expect(term.buffer.active.viewportY).toBe(0);
    await print(1);
    expect(above()).toBe(0);
  });

  test('自己翻到最顶上的，一直留在最顶上', async () => {
    await print(HISTORY);
    term.scrollToTop();
    await print(3 * HISTORY);
    await wait(1500);
    expect(term.buffer.active.viewportY).toBe(0);
  });
});

test('窗口变宽，折成两行的并回一行，翻看的人正好落在末尾：接着跟着输出走', async () => {
  term.reset();
  await write(Array.from({ length: 12 }, (_, i) => `${i} ${'x'.repeat(60)}\r\n`).join(''));
  term.scrollLines(-3);
  term.resize(80, 20);
  expect(above()).toBe(0);
  await print(30);
  expect([above(), last()]).toEqual([0, `line ${printed}`]);
});

describe('手指', () => {
  const finger = (type: 'pointerdown' | 'pointermove' | 'pointerup', y: number, pointerType = 'touch') =>
    host.dispatchEvent(new PointerEvent(type, { pointerId: 1, isPrimary: true, pointerType, clientX: 20, clientY: y }));

  test('挪动不超过 10px 是点一下，终端不动；再往外，画面从那里开始跟手', async () => {
    finger('pointerdown', 200);
    for (const y of [205, 210, 192, 190]) finger('pointermove', y);
    await print(5);
    expect(above()).toBe(0);
    for (const y of [220, 210 + 2 * CELL_HEIGHT, 210 + 3 * CELL_HEIGHT]) finger('pointermove', y);
    expect(above()).toBe(3);
    finger('pointerup', 210 + 3 * CELL_HEIGHT);
    await wait(1500);
    expect(above()).toBe(3);
  });

  test('程序自己管滚动的：滚轮和方向键从手指按下的地方算起', async () => {
    await write('\x1b[?1049h\x1b[?1000h\x1b[?1006h');
    finger('pointerdown', 200);
    finger('pointermove', 210);
    expect(sent).toBe('');
    finger('pointermove', 211);
    expect(sent).toMatch(/^\x1b\[<64;\d+;\d+M$/);
    finger('pointerup', 211);

    await write('\x1b[?1000l');
    sent = '';
    finger('pointerdown', 200);
    finger('pointermove', 200 - CELL_HEIGHT + 1);
    expect(sent).toBe('');
    finger('pointermove', 200 - CELL_HEIGHT);
    expect(sent).toBe('\x1b[B');
  });

  test('往下划是滚轮往上，往上划是往下，划过几行就是几次；程序没要 SGR 编码（vim 8 一类）就用它认得的老编码', async () => {
    const swipe = (to: number) => { sent = ''; finger('pointerdown', 200); finger('pointermove', to); finger('pointerup', to); return sent; };
    await write('\x1b[?1049h\x1b[?1000h\x1b[?1006h');
    expect(swipe(200 + 2 * CELL_HEIGHT)).toBe('\x1b[<64;3;10M'.repeat(2));
    expect(swipe(200 - 3 * CELL_HEIGHT)).toBe('\x1b[<65;3;9M'.repeat(3));
    await write('\x1b[?1006l');
    expect(swipe(200 + CELL_HEIGHT)).toBe('\x1b[M`#*');
    expect(swipe(200 - 3 * CELL_HEIGHT)).toBe('\x1b[Ma#)'.repeat(3));
  });

  test('手写笔：平板上和手指一样；电脑上它是用来选字的鼠标，终端不跟着滚', async () => {
    const drag = () => {
      finger('pointerdown', 200, 'pen');
      for (const y of [215, 210 + 3 * CELL_HEIGHT]) finger('pointermove', y, 'pen');
      finger('pointerup', 210 + 3 * CELL_HEIGHT, 'pen');
      return above();
    };
    expect(drag()).toBe(0);
    release();
    release = attachTerminalTouchScroll(term, host, () => {}, undefined, true);
    expect(drag()).toBe(3);
  });
});
