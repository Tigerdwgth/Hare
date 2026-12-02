const DEFAULT_CELL_HEIGHT = 18;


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
  const raw = Math.trunc(accum / px);
  if (raw === 0) return { steps: 0, accum };
  const steps = Math.max(-MAX_WHEEL_STEPS_PER_MOVE, Math.min(MAX_WHEEL_STEPS_PER_MOVE, raw));
  return { steps, accum: accum - steps * px };
}

/**
 * 合成 SGR 滚轮序列。SGR: 64 = 滚轮上，65 = 滚轮下；按下+释放各一条。
 * @param {number} steps 带符号步数，>0 滚轮上
 */
export function buildWheelSequence(steps, col, row) {
  const n = Math.abs(steps);
  if (n === 0) return '';
  const btn = steps > 0 ? 64 : 65;
  const one = `\x1b[<${btn};${col};${row}M\x1b[<${btn};${col};${row}m`;
  return one.repeat(n);
}
