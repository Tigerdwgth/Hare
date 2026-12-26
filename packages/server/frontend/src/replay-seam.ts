// 打开一个会话时，zmx 把它从头放一遍：历史、会话有几行就几个换行（把历史顶出屏幕）、清屏、当前屏。
// 只有终端的行数正好是会话的行数，历史和当前屏才接得上：
// - 终端高：另一个窗口更矮，会话跟着最矮的那个。历史的末尾还在屏幕上，被那次清屏抹掉，再也看不到。
// - 终端矮：重放还在路上时变矮了（网页字体刚到、拖窗口）。换行多了，历史和当前屏之间空出一截。
// 所以在那次清屏之前把两边对齐。
import type { Terminal } from '@xterm/xterm';
import { MIN_ROWS } from './terminal-io';

interface Buffer { lines: { splice(start: number, count: number): void }; ybase: number; ydisp: number }

export function alignReplays(term: Terminal) {
  let replaying = false;
  let tallest = term.rows;   // 上次对齐之后，终端最高有过几行
  term.onResize(({ rows }) => { tallest = Math.max(tallest, rows); });
  term.parser.registerEscHandler({ final: 'c' }, () => { replaying = true; return false; });   // 每次重放都从它开始
  term.parser.registerCsiHandler({ final: 'H' }, () => { term.options.scrollOnEraseInDisplay = false; return false; });
  term.parser.registerCsiHandler({ final: 'J' }, params => {
    const { type, baseY, cursorY, getLine } = term.buffer.active;
    if (!replaying || params[0] !== 2 || type !== 'normal') return false;
    replaying = false;
    const blank = (y: number) => !getLine.call(term.buffer.active, y)!.translateToString(true);
    let row = cursorY;
    while (row >= 0 && blank(baseY + row)) row--;
    // 屏幕上还有历史，下面是那几个换行：这次清屏不抹掉它，而是推进历史里（清屏后面紧跟着回到左上角，那时改回来）
    if (row >= 0) term.options.scrollOnEraseInDisplay = cursorY - row >= MIN_ROWS;
    else {
      let extra = 0;
      while (extra < tallest - term.rows && extra < baseY && blank(baseY - 1 - extra)) extra++;
      if (extra) {
        const { buffer, _onScroll } = (term as unknown as { _core: { _bufferService: { buffer: Buffer; _onScroll: { fire(ydisp: number): void } } } })._core._bufferService;
        buffer.lines.splice(baseY - extra, extra);
        buffer.ybase -= extra;
        buffer.ydisp = Math.min(buffer.ydisp, buffer.ybase);
        _onScroll.fire(buffer.ydisp);
      }
    }
    tallest = term.rows;
    return false;
  });
}
