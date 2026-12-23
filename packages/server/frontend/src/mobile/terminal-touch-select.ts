// 触屏上在终端里选文字。xterm 的选区服务只接鼠标事件，且程序一开鼠标上报就停用，所以自己算出行列、用公开接口去选：
//  · 长按：选中按住的那一行；
//  · 按住接着上下拖：从那一行选到手指所在的行，整行整行地选，拖到边上往历史里滚；
//  · 按住接着左右拖：只选那一行里从按下处到手指的一段。

import type { IMarker, Terminal } from '@xterm/xterm';

/** 手指动了这么多才算拖，长按时手抖不改变选中的那一行 */
const DRAG_PX = 10;
/** 离终端上下边缘这么近就开始滚 */
const EDGE_PX = 24;
const EDGE_SCROLL_MS = 60;

interface Point { x: number; y: number }

export interface TouchSelection {
  /** 长按到点了：选中按住的那一行，之后的移动归选择，不再是滚动 */
  start(point: Point): void;
  move(point: Point): void;
  stop(): void;
  isActive(): boolean;
}

/** 宽字符占两列：起点落在后半格退一列，终点落在前半格进一列 */
function wholeCells(term: Terminal, line: number, from: number, to: number): [number, number] {
  const cells = term.buffer.active.getLine(line)!;
  const start = cells.getCell(from)?.getWidth() === 0 ? from - 1 : from;
  const end = cells.getCell(to)?.getWidth() === 2 ? to + 1 : to;
  return [start, end];
}

export function createTouchSelection(term: Terminal, host: HTMLElement, cellSize: () => { w: number; h: number }): TouchSelection {
  // 起点用标记记：历史存满之后每来一行新输出，前面的行号都会往前挪一位
  let anchor: IMarker | undefined;
  let pressed: Point = { x: 0, y: 0 };
  let finger = pressed;
  let edgeTimer: ReturnType<typeof setInterval> | undefined;

  function cellAt({ x, y }: Point) {
    const rect = host.querySelector('.xterm-rows')!.getBoundingClientRect();
    const { w, h } = cellSize();
    const buffer = term.buffer.active;
    const row = Math.min(Math.floor((y - rect.top) / h), term.rows - 1, buffer.length - buffer.viewportY - 1);
    return {
      line: buffer.viewportY + Math.max(0, row),
      col: Math.max(0, Math.min(term.cols - 1, Math.floor((x - rect.left) / w))),
    };
  }

  function select() {
    const from = Math.max(0, anchor!.line);   // 起点那一行已经被挤出历史：从最早的一行算起
    const dragged = Math.hypot(finger.x - pressed.x, finger.y - pressed.y) > DRAG_PX;
    const to = dragged ? cellAt(finger) : { line: from, col: 0 };
    if (to.line !== from) term.selectLines(Math.min(from, to.line), Math.max(from, to.line));
    else if (dragged && Math.abs(finger.x - pressed.x) > DRAG_PX) {
      const col = cellAt(pressed).col;
      const [start, end] = wholeCells(term, from, Math.min(col, to.col), Math.max(col, to.col));
      term.select(start, from, end - start + 1);
    } else term.selectLines(from, from);
    return dragged;
  }

  /** 手指停在边上时 touchmove 不再来，靠定时器接着滚。备用屏没有历史可滚 */
  function edgeDirection() {
    if (term.buffer.active.type !== 'normal') return 0;
    const rect = host.getBoundingClientRect();
    if (finger.y < rect.top + EDGE_PX) return -1;
    return finger.y > rect.bottom - EDGE_PX ? 1 : 0;
  }

  function stopEdge() {
    clearInterval(edgeTimer);
    edgeTimer = undefined;
  }

  function stop() {
    stopEdge();
    anchor?.dispose();
    anchor = undefined;
  }

  return {
    start(point) {
      stop();
      pressed = finger = point;
      const buffer = term.buffer.active;
      anchor = term.registerMarker(cellAt(point).line - buffer.baseY - buffer.cursorY);
      select();
    },
    move(point) {
      finger = point;
      const dragged = select();
      if (!dragged || !edgeDirection()) stopEdge();
      else edgeTimer ??= setInterval(() => {
        term.scrollLines(edgeDirection());
        select();
      }, EDGE_SCROLL_MS);
    },
    stop,
    isActive: () => anchor !== undefined,
  };
}
