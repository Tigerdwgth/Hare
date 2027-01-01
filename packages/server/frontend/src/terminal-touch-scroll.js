const DEFAULT_CELL_HEIGHT = 18;

/** 手指挪动不超过这么多算点了一下，终端不跟着滚 */
export const TAP_MAX_MOVE_PX = 10;

// 单个 touchmove 最多合成几个滚轮事件，防止一帧刷屏。超出的位移**留在 accum 里**
// 下一帧接着用，不静默丢弃（丢了就会出现「划了很长却只滚一点」）。
export const MAX_WHEEL_STEPS_PER_MOVE = 8;

/**
 * 手势方向 → 滚动语义位移。自然滚动（内容跟手）：
 * 手指下滑（curY > startY）= 看更早内容 = 正向累积（滚轮上）。
 */
export function fingerDeltaToAccum(startY, curY) {
  return curY - startY;
}

/** 一个滚轮事件对应多少像素的手指位移。 */
export function pixelsPerWheelStep(cellHeight) {
  return cellHeight > 0 ? cellHeight : DEFAULT_CELL_HEIGHT;
}

/**
 * 从累计位移里取出可以发出去的滚轮步数。
 * @param {number} accum 累计位移（>0 = 看更早内容，对应滚轮上）
 * @param {number} cellHeight 终端单元格行高（px）
 * @returns {{steps:number, accum:number}} steps 带符号（>0 滚轮上）；accum 是剩余未用位移
 */
export function takeWheelSteps(accum, cellHeight) {
  const px = pixelsPerWheelStep(cellHeight);
  const raw = Math.sign(accum) * Math.floor(Math.abs(accum / px) + 0.5);
  if (raw === 0) return { steps: 0, accum };
  const steps = Math.max(-MAX_WHEEL_STEPS_PER_MOVE, Math.min(MAX_WHEEL_STEPS_PER_MOVE, raw));
  return { steps, accum: accum - steps * px };
}

/**
 * SGR wheel reports carry direction (64/65) and position. A wheel has no
 * button release. Sending an extra lowercase m makes less scroll twice.
 * @param {number} steps 带符号步数，>0 滚轮上
 */
export function buildWheelSequence(steps, col, row) {
  const n = Math.abs(steps);
  if (n === 0) return '';
  const btn = steps > 0 ? 64 : 65;
  const one = `\x1b[<${btn};${col};${row}M`;
  return one.repeat(n);
}

// A history viewport can move one row while the DOM renderer recreates every
// cell on the screen. Move overlapping historical rows intact.
// A marker follows the old first row through trims even while output is live.
function reuseHistoryRows(term, renderer, rows) {
  const render = renderer.renderRows;
  let marker;
  let paintedCols;
  let paintedRows;
  function invalidate() {
    if (marker) { marker.dispose(); marker = undefined; }
  }
  const core = term._core;
  const listeners = [
    term.onResize(invalidate), term.buffer.onBufferChange(invalidate),
    core.optionsService.onOptionChange(invalidate), core._themeService.onChangeColors(invalidate),
    core._charSizeService.onCharSizeChange(invalidate), core._coreBrowserService.onDprChange(invalidate),
  ];
  renderer.renderRows = (start, end) => {
    if (start === term.rows) return render.call(renderer, start, end); // fractional edge
    const b = term.buffer.active;
    if (start !== 0 || end !== term.rows - 1 || b.type !== 'normal' ||
        b.viewportY + term.rows > b.baseY || term.hasSelection() || core.linkifier.currentLink) {
      invalidate();
      return render.call(renderer, start, end);
    }
    const sameGrid = term.cols === paintedCols && term.rows === paintedRows;
    const delta = sameGrid && marker && !marker.isDisposed ? b.viewportY - marker.line : term.rows;
    if (delta === 0) return;
    invalidate();
    const elements = renderer._rowElements;
    if (Math.abs(delta) >= term.rows) {
      render.call(renderer, start, end);
    } else if (delta > 0) {
      const next = elements.at(-1).nextSibling; // the optional fractional edge
      for (const el of elements.splice(0, delta)) {
        elements.push(el);
        rows.insertBefore(el, next);
      }
      render.call(renderer, term.rows - delta, end);
    } else {
      const exposed = elements.splice(delta);
      elements.unshift(...exposed);
      rows.prepend(...exposed);
      render.call(renderer, 0, -delta - 1);
    }
    marker = term.registerMarker(b.viewportY - b.baseY - b.cursorY);
    paintedCols = term.cols;
    paintedRows = term.rows;
  };
  return () => {
    renderer.renderRows = render;
    invalidate();
    for (const listener of listeners) listener.dispose();
  };
}

// Normal-buffer history is already in the browser. xterm 6's DOM renderer
// normally paints whole rows. While a finger is down, render the one extra
// exposed row with the same renderer (colors, wide cells and selection).
// isSelecting(pointermove): a finger that is selecting text neither scrolls nor sends wheel reports or arrow keys.
export function attachTerminalTouchScroll(term, host, sendText, isSelecting = () => false) {
  const renderer = term._core._renderService._renderer.value;
  const rows = host.querySelector('.xterm-rows');
  const selection = host.querySelector('.xterm-selection');
  const edge = document.createElement('div');
  let pointerId = null;
  let lastY = 0;
  let tapping = false;   // 还没挪出「点一下」的范围
  let remainder = 0;
  let offset = 0;
  const releaseRows = reuseHistoryRows(term, renderer, rows);

  function align() {
    offset = 0;
    rows.style.translate = '';
    selection.style.translate = '';
    edge.remove();
  }

  function drawEdge() {
    if (!offset) return;
    if (term.buffer.active.viewportY >= term.buffer.active.baseY) { align(); return; }
    edge.style.cssText = renderer._rowElements[0].style.cssText;
    edge.style.position = 'absolute';
    edge.style.top = '100%';
    if (!edge.parentNode) rows.appendChild(edge);
    renderer._rowElements.push(edge);
    try { renderer.renderRows(term.rows, term.rows); }
    finally { renderer._rowElements.pop(); }
  }

  const onDown = e => {
    if (e.pointerType !== 'touch' || !e.isPrimary) return;
    pointerId = e.pointerId;
    lastY = e.clientY;
    tapping = true;
    remainder = 0;
  };
  const onMove = e => {
    if (e.pointerId !== pointerId) return;
    if (tapping) {
      const moved = fingerDeltaToAccum(lastY, e.clientY);
      if (Math.abs(moved) <= TAP_MAX_MOVE_PX) return;
      tapping = false;
      // 画面从这里开始跟手，不一下子补上前面那段；发给程序的滚轮和方向键还从按下的地方算
      remainder = Math.sign(moved) * TAP_MAX_MOVE_PX;
      lastY += remainder;
    }
    const dy = fingerDeltaToAccum(lastY, e.clientY);
    lastY = e.clientY;
    if (!dy || isSelecting(e)) return;
    const cell = renderer.dimensions.css.cell;
    const buffer = term.buffer.active;
    const mode = term.modes;
    // Only VT200/drag/any-event tracking accept wheel reports. X10 handles clicks.
    const reportsWheel = mode.mouseTrackingMode !== 'none' && mode.mouseTrackingMode !== 'x10';
    if (reportsWheel || buffer.type === 'alternate') {
      if (offset) align();
      if (!reportsWheel) {
        remainder += dy;
        const lines = Math.trunc(remainder / cell.height);
        if (lines) {
          const prefix = mode.applicationCursorKeysMode ? '\x1bO' : '\x1b[';
          sendText((prefix + (lines > 0 ? 'A' : 'B')).repeat(Math.abs(lines)));
          remainder -= lines * cell.height;
        }
        return;
      }
      const taken = takeWheelSteps(remainder + dy, cell.height);
      remainder = taken.accum;
      if (!taken.steps) return;
      const rect = term._core.screenElement.getBoundingClientRect();
      const col = Math.max(1, Math.min(term.cols, Math.floor((e.clientX - rect.left) / cell.width) + 1));
      const row = Math.max(1, Math.min(term.rows, Math.floor((e.clientY - rect.top) / cell.height) + 1));
      sendText(buildWheelSequence(taken.steps, col, row));
      return;
    }
    const pos = Math.max(0, Math.min(buffer.baseY * cell.height, buffer.viewportY * cell.height + offset - dy));
    const top = Math.floor(pos / cell.height);
    const previousOffset = offset;
    offset = pos - top * cell.height;
    const crossedRow = top !== buffer.viewportY;
    if (crossedRow) term.scrollToLine(top);
    if (offset) {
      rows.style.translate = selection.style.translate = `0 ${-offset}px`;
      if (!previousOffset || crossedRow) drawEdge();
    } else if (previousOffset) align();
  };
  const onUp = e => {
    if (e.pointerId !== pointerId) return;
    pointerId = null;
    if (offset) {
      const roundUp = offset >= renderer.dimensions.css.cell.height / 2;
      align();
      if (roundUp) term.scrollLines(1);
    }
  };
  // touch-action:none selects the terminal at pointerdown. A non-passive
  // touchmove would make Chromium wait for the renderer to acknowledge each move.
  const render = term.onRender(drawEdge);
  const resetGrid = () => { remainder = 0; if (offset) align(); };
  const resize = term.onResize(resetGrid);
  const buffers = term.buffer.onBufferChange(resetGrid);
  host.addEventListener('pointerdown', onDown, {passive:true});
  host.addEventListener('pointermove', onMove, {passive:true});
  host.addEventListener('pointerup', onUp);
  host.addEventListener('pointercancel', onUp);
  return () => {
    host.removeEventListener('pointerdown', onDown);
    host.removeEventListener('pointermove', onMove);
    host.removeEventListener('pointerup', onUp);
    host.removeEventListener('pointercancel', onUp);
    render.dispose();
    releaseRows();
    resize.dispose();
    buffers.dispose();
    align();
  };
}
