// 没有人往上翻，终端就一直停在最底下。openTerminal 给每个终端都装上，桌面版、手机版、平板共用。
import type { Terminal } from '@xterm/xterm';

/** 往上不到这么多行的不算翻看：手指、触控板蹭了一下 */
const GLANCE_ROWS = 2;
/** 停手这么久才回到末尾：慢慢转滚轮时，每两格之间也会停一下 */
const REST_MS = 1000;

interface Buffer { ydisp: number; ybase: number; lines: { length: number; onTrim(listener: (count: number) => void): { dispose(): void } } }
interface Internals {
  coreService: { decPrivateModes: { synchronizedOutput: boolean } };
  _renderService: { dimensions: { css: { cell: { height: number } } } };
  _bufferService: { cols: number; rows: number; buffer: Buffer; buffers: { normal: Buffer }; isUserScrolling: boolean };
  _viewport: {
    _scrollableElement: {
      getScrollPosition(): { scrollTop: number };
      setScrollPosition(position: { scrollTop: number }): void;
      setScrollDimensions(size: { height: number; scrollHeight: number }): void;
    };
    _onRequestScrollLines: { fire(lines: number): void };
    _handleScroll(event: { scrollTop: number; oldScrollTop: number }): void;
    _sync(): void;
    scrollLines(lines: number): void;
    scrollToLine(line: number): void;
  };
}

export function followEnd(term: Terminal) {
  const { coreService, _renderService: renderer, _bufferService: buffers, _viewport: viewport } = (term as unknown as { _core: Internals })._core;
  const bar = viewport._scrollableElement;
  const rowAt = (top: number) => Math.round(top / renderer.dimensions.css.cell.height);
  let placing = false;     // 滚动条正由我们摆，不是人动的
  let held = false;        // 手指或鼠标还按在终端上
  let up = 0;              // 离开末尾以后，人一共往上挪了几行；这期间来的新输出不算
  let reading = false;
  let seen: { dispose(): void } | undefined;
  let rest: ReturnType<typeof setTimeout>;

  /** 往下挪几行，负数往上。0 行也要传下去：已经在末尾时，它让 xterm 重新跟着输出走 */
  function move(lines: number) {
    viewport._onRequestScrollLines.fire(lines);
    const { ydisp, ybase } = buffers.buffer, away = ydisp < ybase;
    if (away) up -= lines;
    reading ||= up >= GLANCE_ROWS;
    seen?.dispose();
    seen = away && ydisp ? watch() : undefined;   // 自己翻到最顶上的，新输出怎么挤都留在那里
    settle();
  }

  /** 停手后，没挪出两行的、离末尾不到两行的，回到末尾 */
  function settle() {
    clearTimeout(rest);
    const { ydisp, ybase } = buffers.buffer;
    if (!held && ydisp < ybase && (!reading || ybase - ydisp < GLANCE_ROWS)) rest = setTimeout(() => move(buffers.buffer.ybase - buffers.buffer.ydisp), REST_MS);
  }

  /** 他看着的这一屏全被新输出挤出历史以后，不再算翻看 */
  function watch() {
    const { cols, rows, buffers: { normal } } = buffers;
    let left = normal.ydisp + rows;
    return normal.lines.onTrim(count => {
      if (buffers.cols !== cols || buffers.rows !== rows) return;   // 正在改尺寸：历史按新的宽度重新折行，改完从那时看着的一屏算起
      if ((left -= count) <= 0) buffers.isUserScrolling = false;
    });
  }

  const life = new AbortController(), options = { capture: true, signal: life.signal };
  term.element!.addEventListener('pointerdown', () => { held = true; clearTimeout(rest); }, options);
  for (const type of ['pointerup', 'pointercancel']) window.addEventListener(type, () => { if (held) { held = false; settle(); } }, options);
  term.loadAddon({ activate() {}, dispose() { life.abort(); clearTimeout(rest); seen?.dispose(); } });

  // xterm 把「看到哪一行」记了两份：缓冲区的 ydisp 和滚动条的像素位置。改尺寸、换字体、清历史时两份会错开，
  // 之后滚轮或手指只动一点点，它也按滚动条重新算，一下子跳出去几百行，常常跳到最顶上。
  // 这里只认缓冲区：它变了，滚动条照着摆；滚动条被人动了几行，缓冲区就挪几行。
  // 上游还没修（xterm.js 的 issue 6172、6117），修好以后下面这些可以删。
  viewport._sync = () => {
    const { rows, buffer, buffers: { normal } } = buffers;
    if (buffer === normal) {
      if (buffer.ydisp >= buffer.ybase) {   // 列数变了重新折行，翻看的人也会正好落在末尾
        buffers.isUserScrolling = reading = false;
        up = 0;
      } else if (!buffers.isUserScrolling) {   // 全屏程序开着的时候放开的
        move(buffer.ybase - buffer.ydisp);
        return;
      }
    }
    if (coreService.decPrivateModes.synchronizedOutput) return;   // 整帧画完时 onRender 会再来一次
    const { height } = renderer.dimensions.css.cell;
    placing = true;
    bar.setScrollDimensions({ height: height * rows, scrollHeight: height * buffer.lines.length });
    if (rowAt(bar.getScrollPosition().scrollTop) !== buffer.ydisp) bar.setScrollPosition({ scrollTop: height * buffer.ydisp });
    placing = false;
  };
  viewport._handleScroll = ({ scrollTop, oldScrollTop }) => {
    const lines = rowAt(scrollTop) - rowAt(oldScrollTop);
    if (lines && !placing) move(lines);
  };
  viewport.scrollLines = move;
  viewport.scrollToLine = line => move(line - buffers.buffer.ydisp);
  term.onResize(() => {
    if (seen) { seen.dispose(); seen = watch(); }
    viewport._sync();
  });
  term.onRender(() => viewport._sync());
}
