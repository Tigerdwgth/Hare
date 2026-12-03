// 手机端终端触摸滚动：把「手指位移」换算成「SGR 滚轮事件」。
//
// 终端里跑的是 tmux attach，滚动历史的唯一通路是把滚轮事件发进 PTY 交给 tmux
// （见 TerminalPanel.jsx 的说明）。这里只做纯计算，方便单测。
//
// 滚动方向约定（自然滚动，内容跟手）：**手指下滑 = 看更早内容（滚轮上），
// 手指上滑 = 回到最新（滚轮下）**。也就是说要把「手指在屏幕上的位移」先转成
// 「滚轮语义的位移」——手指下滑产生的位移为正、对应滚轮上，再交给 tmux。
// 这个换算抽成 fingerDeltaToAccum，2026-08-24 之前方向反了（上滑=看历史），
// 与手机上浏览文档的习惯相反，专门加了单测锁住。
//
// 2026-08-23 修两个 bug：
//  ① 幅度错得离谱：原来固定「每 16px 手指位移 = 1 个滚轮事件」，而 tmux 的 copy-mode
//     绑定是 `send-keys -X -N 5 scroll-up`，**一个滚轮事件滚 5 行**（tmux 默认值，
//     本机 tmux list-keys 实测一致）。行高约 18px 时，16px 位移换来 ~90px 的内容位移，
//     放大 5~6 倍 —— 手指轻轻一划就跳到很上面。正确的换算是
//     「一个滚轮事件 = 5 行 × 行高」的手指位移，这样手指和内容大致 1:1。
//  ② 向下滚直接抛异常：steps 为负时原代码 `seq.repeat(steps)` 抛 RangeError
//     （'x'.repeat(-3) 是 RangeError），touchmove 处理器中断，一个字节都没发出去
//     —— 表现为「滚上去就回不到最底部」。方向要用符号判断，重复次数取绝对值。
const DEFAULT_CELL_HEIGHT = 18;

// tmux copy-mode 里一个滚轮事件滚多少行。
//
// **这个值必须和开发机 tmux 的实际绑定一致**，不一致的后果是手指和内容不同步
// （比如这里写 2、tmux 是 5，内容就走得比手指快 2.5 倍）。
//
// tmux 默认是 -N 5，5 行 × ~18px = 90px —— 意味着手指要划满 90px 内容才动一格，
// 一屏只有七八格，手感是「一跳一跳」的。2026-09-22 按用户要求统一改成 **2**：
// 格子细到 36px，跳得更密更连贯，同时保持「内容跟手」的 1:1 换算。
//
// 对应的 tmux 侧改动（copy-mode 与 copy-mode-vi 两张表都要，mode-keys vi 时用的是后者）：
//   bind-key -T copy-mode    WheelUpPane   select-pane \; send-keys -X -N 2 scroll-up
//   bind-key -T copy-mode    WheelDownPane select-pane \; send-keys -X -N 2 scroll-down
//   bind-key -T copy-mode-vi WheelUpPane   select-pane \; send-keys -X -N 2 scroll-up
//   bind-key -T copy-mode-vi WheelDownPane select-pane \; send-keys -X -N 2 scroll-down
// 已写进 workbox / gpubox1-dev / relay-host 三台的 ~/.tmux.conf。
// **新增开发机记得一起配**，否则那台机器上的会话滚起来会快 2.5 倍。
export const TMUX_LINES_PER_WHEEL = 2;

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
  const h = cellHeight > 0 ? cellHeight : DEFAULT_CELL_HEIGHT;
  return TMUX_LINES_PER_WHEEL * h;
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
export function attachTerminalTouchScroll(term, host, sendText) {
  const renderer = term._core._renderService._renderer.value;
  const rows = host.querySelector('.xterm-rows');
  const selection = host.querySelector('.xterm-selection');
  const edge = document.createElement('div');
  let pointerId = null;
  let lastY = 0;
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
    remainder = 0;
  };
  const onMove = e => {
    if (e.pointerId !== pointerId) return;
    const dy = fingerDeltaToAccum(lastY, e.clientY);
    lastY = e.clientY;
    if (!dy) return;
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
