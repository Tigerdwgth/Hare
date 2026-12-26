// 重放的历史和当前屏接得严不严。真 xterm（不画出来）；字节照 zmx 1.0.2 给的排：历史、换行（连历史最后一行自己的，会话有几行就几个）、清屏、当前屏。
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { alignReplays } from '../src/replay-seam';

let term: Terminal;
const write = (data: string) => new Promise<void>(done => { term.write(data, done); });
const line = (i: number) => `line ${i}`;
const all = (count: number) => Array.from({ length: count }, (_, i) => line(i + 1));
/** 一共 count 行的会话，屏幕 rows 行 */
function replay(count: number, rows: number) {
  const lines = all(count), history = lines.slice(0, Math.max(0, count - rows));
  return `\x1bc\x1bc${history.map(text => text + '\r\n').join('')}${history.length ? '\r\n'.repeat(rows - 1) + '\x1b[2J\x1b[H\x1b[0m' : ''}${lines.slice(-rows).join('\r\n')}`;
}
const held = () => {
  const { active } = term.buffer;
  const lines = Array.from({ length: active.length }, (_, y) => active.getLine(y)!.translateToString(true));
  while (lines.at(-1) === '') lines.pop();
  return lines;
};

beforeEach(() => {
  term = new Terminal({ rows: 38, cols: 40, scrollback: 2000, allowProposedApi: true });
  alignReplays(term);
});
afterEach(() => { term.dispose(); });

test.each([
  ['一样高', 38], ['会话矮：另一个窗口更矮', 20], ['会话矮得只剩几行', 5],
])('%s：每一行都在，中间没有空行', async (_, rows) => {
  for (const count of [rows + 1, rows + 3, 60, 120]) {
    await write(replay(count, rows));
    expect(held()).toEqual(all(count));
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
  }
});

test.each([[43, 38], [38, 43], [38, 20]])('为 %i 行排的重放还在路上，终端变成 %i 行：也是', async (then, now) => {
  term.resize(40, then);
  await write(replay(120, then));
  const bytes = replay(120, then);
  term.resize(40, now);
  await write(bytes);
  expect(held()).toEqual(all(120));
  await write(replay(120, now));
  expect(held()).toEqual(all(120));
});

test('历史末尾本来就有的空行还在；程序自己的清屏不把屏幕推进历史', async () => {
  await write('\x1bcfirst\r\n\r\n\r\n' + '\r\n'.repeat(37) + '\x1b[2J\x1b[Hsecond');
  expect(held()).toEqual(['first', '', '', 'second']);
  await write('\x1b[H\x1b[2Jthird');
  expect(held()).toEqual(['first', '', '', 'third']);
  // 重放里没有历史时没有那次清屏，下一次清屏是程序的
  await write('\x1bcprompt\x1b[H\x1b[2Jcleared');
  expect(held()).toEqual(['cleared']);
  await write('\x1bcprompt\r\n\r\nx\x1b[2J\x1b[Hcleared');
  expect(held()).toEqual(['cleared']);
});
