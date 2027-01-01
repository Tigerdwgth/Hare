// 在终端里点一下、滚一下：是点还是拖，指着哪一格，程序收到什么。鼠标和手指、桌面版和手机版共用。
// 事件接线：鼠标在 terminal-pointer.js，手指在 TerminalPanel.jsx、MobileTerminal.jsx、terminal-touch-scroll.js。

/** xterm 的 CoreMouseButton 和 CoreMouseAction。滚轮往上是 WHEEL + UP，往下是 WHEEL + DOWN */
export const LEFT = 0, RIGHT = 2, NO_BUTTON = 3, WHEEL = 4;
export const UP = 0, DOWN = 1;

/** mousedown 先不决定，攒到位移超过它再判：动了是拖着选字，没动是点一下 */
export const CLICK_DRAG_THRESHOLD_PX = 5;

/** 位移是否达到「拖选」阈值。start/cur 为按下点与当前点的 clientX/Y。 */
export function shouldTreatAsDrag(startX, startY, curX, curY) {
  return Math.hypot(curX - startX, curY - startY) > CLICK_DRAG_THRESHOLD_PX;
}

/** 一格多大。终端一次都没显示过时 xterm 还没量，先按常用的字号估 */
export function cellSize(term) {
  const { width, height } = term._core._renderService.dimensions.css.cell;
  return { w: width || 8, h: height || 18 };
}

/**
 * 指着的那一格（从 1 起，指到外面就算边上那一格），和它在画面里的像素位置。
 * @param screen .xterm-screen 那一刻在哪：先问过开发机再来的，这时终端可能已经挪了、收起来了
 */
export function cellAt(term, screen, { clientX, clientY }) {
  const { w, h } = cellSize(term), x = clientX - screen.left, y = clientY - screen.top;
  const cell = (at, count) => Math.max(1, Math.min(count, Math.floor(at) + 1));
  return { col: cell(x / w, term.cols), row: cell(y / h, term.rows), x: Math.max(0, Math.floor(x)), y: Math.max(0, Math.floor(y)) };
}

/** 老编码一个坐标占一个字节，而发出去的是 UTF-8：第 95 列、第 95 行以外写不出来，那里就不报（空串） */
export const sendableReport = (report) => (/^[\0-\x7f]*$/.test(report) ? report : '');   // eslint-disable-line no-control-regex

/** 报给程序的一下，用它要的那种编码：没要 SGR 的程序（vim 8 一类）会把 SGR 当成按键，一下下地执行 */
export function mouseReport(term, cell, button, action) {
  return sendableReport(term._core.mouseStateService.encodeMouseEvent({ ...cell, button, action, ctrl: false, alt: false, shift: false }));
}

/**
 * 点了一下终端要发的字节。程序收鼠标就报给它；否则点在光标那一行，用左右方向键把光标挪过去。
 * 点在别的行是空串：跨行会发出错误数量的箭头。正往回翻着时光标那一行不在屏幕上，也是空串。
 */
export function tapInput(term, screen, point) {
  const cell = cellAt(term, screen, point), mode = term.modes.mouseTrackingMode;
  if (mode !== 'none') return mouseReport(term, cell, LEFT, DOWN) + (mode === 'x10' ? '' : mouseReport(term, cell, LEFT, UP));
  const { cursorX, cursorY, viewportY, baseY } = term.buffer.active, steps = cell.col - 1 - cursorX;
  return cell.row - 1 === cursorY && viewportY === baseY ? (steps > 0 ? '\x1b[C' : '\x1b[D').repeat(Math.min(Math.abs(steps), 200)) : '';
}

/**
 * 点击 vs 拖选 的判定状态机。
 * 调用序：down(x,y) → move(x,y)* → up(button)，任意时刻可 cancel()。
 *
 * 返回值：
 *  - down: 无
 *  - move: 'drag'（位移首次超过阈值，此时应把原始 mousedown 交给 xterm 原生选区）；
 *          'none'（还没到阈值，或已经在拖）
 *  - dragging: 现在是不是在拖
 *  - up:   'click'（纯点击）；'select'（拖选结束，取选区复制）；'cancel'（非左键松开）；'none'（没 down 过）
 */
export function createPointerTracker() {
  let _down = null;      // { x, y }
  let _dragging = false;
  return {
    down(x, y) {
      _down = { x, y };
      _dragging = false;
    },
    move(x, y) {
      if (!_down || _dragging) return 'none';
      if (shouldTreatAsDrag(_down.x, _down.y, x, y)) {
        _dragging = true;
        return 'drag';
      }
      return 'none';
    },
    dragging: () => _dragging,
    up(button) {
      if (!_down) return 'none';
      const action = button === LEFT ? (_dragging ? 'select' : 'click') : 'cancel';
      _down = null;
      _dragging = false;
      return action;
    },
    cancel() {
      _down = null;
      _dragging = false;
    },
  };
}
