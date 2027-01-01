// tests/terminal-touch-scroll.test.js
// 手机端终端触摸滚动的换算：手指位移 → 滚轮步数。程序收到的那几个字节：packages/server/frontend/tests/terminal-follow.test.ts。
// 覆盖 2026-08-23 修的两个 bug：① 滚动幅度放大 5~6 倍（一划就跳到很上面）；
// ② 向下滚时 repeat(负数) 抛 RangeError（滚上去回不到最底部）。
// 2026-08-24 再修方向：自然滚动（内容跟手）—— 手指下滑 = 看更早内容（滚轮上），
// 手指上滑 = 回到最新（滚轮下）。方向换算在 fingerDeltaToAccum，加了锁方向链的测试。
const assert = require('node:assert');
const { test, before } = require('node:test');

const CELL_H = 18;          // 14px 字号下 xterm 的典型行高
let mod;

before(async () => {
  mod = await import('../packages/server/frontend/src/terminal-touch-scroll.js');
});

// 一个单元格行高对应一步滚轮输入。
const step = () => CELL_H;

test('手指与内容 1:1：滑一屏的距离就滚一屏，不放大', () => {
  const { takeWheelSteps } = mod;
  const { steps, accum } = takeWheelSteps(step(), CELL_H);
  assert.strictEqual(steps, 1);
  assert.strictEqual(accum, 0);

  // 换算回内容位移，应与手指位移相当（1:1，允许不足一步的余量）
  const fingerPx = step() * 3;
  const r = takeWheelSteps(fingerPx, CELL_H);
  const contentPx = r.steps * CELL_H;
  assert.strictEqual(contentPx, fingerPx, '滑多远就滚多远');
});

test('滚轮下（向最新）得到负步数', () => {
  const { takeWheelSteps } = mod;
  assert.strictEqual(takeWheelSteps(-step() * 2, CELL_H).steps, -2);
});

test('remote scrolling rounds to the nearest step and accounts for the fractional distance both ways', () => {
  const { takeWheelSteps } = mod;
  const small = step() / 2 - 1;
  const r = takeWheelSteps(small, CELL_H);
  assert.strictEqual(r.steps, 0);
  assert.strictEqual(r.accum, small, '没发出去的位移必须原样留着，下一帧接着攒');
  for (const sign of [1, -1]) {
    const crossing = takeWheelSteps(sign * (small + 2), CELL_H);
    assert.equal(crossing.steps, sign);
    assert.equal(crossing.accum + crossing.steps * step(), sign * (small + 2));
  }
});

test('取走整步后余数进位到下一次', () => {
  const { takeWheelSteps } = mod;
  const remainder = step() / 3;
  const r = takeWheelSteps(step() + remainder, CELL_H);
  assert.strictEqual(r.steps, 1);
  assert.strictEqual(r.accum, remainder);
  assert.deepEqual(takeWheelSteps(r.accum + step() - remainder, CELL_H), { steps: 1, accum: 0 });
});

test('单帧步数封顶，但超出部分留在累计里而不是静默丢弃', () => {
  const { takeWheelSteps, MAX_WHEEL_STEPS_PER_MOVE } = mod;
  const huge = step() * 20;                   // 相当于 20 步
  const r = takeWheelSteps(huge, CELL_H);
  assert.strictEqual(r.steps, MAX_WHEEL_STEPS_PER_MOVE);
  assert.strictEqual(r.accum, huge - MAX_WHEEL_STEPS_PER_MOVE * step(),
    '剩下的 12 步位移要留着，否则「划很长只滚一点」');

  const down = takeWheelSteps(-huge, CELL_H);
  assert.strictEqual(down.steps, -MAX_WHEEL_STEPS_PER_MOVE, '向下也要封顶');
});

test('拿不到行高时回落到默认 18px，不会除以 0', () => {
  const { pixelsPerWheelStep } = mod;
  assert.strictEqual(pixelsPerWheelStep(0), 18);
  assert.strictEqual(pixelsPerWheelStep(undefined), 18);
  assert.strictEqual(pixelsPerWheelStep(24), 24);
});

// ── 方向（2026-08-24）：自然滚动，内容跟手 ──
// 手指下滑 = 看更早内容（滚轮上）；手指上滑 = 回到最新（滚轮下）。

test('fingerDeltaToAccum：手指下滑 = 正向位移（看更早）', () => {
  const { fingerDeltaToAccum } = mod;
  assert.strictEqual(fingerDeltaToAccum(100, 180), 80, '下滑（y 增大）应为正');
  assert.strictEqual(fingerDeltaToAccum(180, 100), -80, '上滑（y 减小）应为负');
  assert.strictEqual(fingerDeltaToAccum(50, 50), 0);
});

test('方向链：手指下滑 → 滚轮上（正步数）看更早；手指上滑 → 滚轮下（负步数）回最新', () => {
  const { fingerDeltaToAccum, takeWheelSteps } = mod;
  // 下滑一个滚轮步的距离
  const down = takeWheelSteps(fingerDeltaToAccum(0, step()), CELL_H);
  assert.strictEqual(down.steps, 1, '下滑应是滚轮上方向（正步数）');

  // 上滑同样距离
  const up = takeWheelSteps(fingerDeltaToAccum(step(), 0), CELL_H);
  assert.strictEqual(up.steps, -1, '上滑应是滚轮下方向（负步数）');
});

test('回归见证：旧方向（上滑=看更早）被锁死，不再出现', () => {
  // 旧实现是 dy = startY - curY，下滑得到负位移。现在下滑必须是正位移，
  // 若有人把 fingerDeltaToAccum 改回 startY - curY，这里就会失败。
  const { fingerDeltaToAccum } = mod;
  assert.ok(fingerDeltaToAccum(0, 90) > 0, '下滑必须为正，否则方向又反了');
});

test('both terminal entry points install the shared touch gesture handler', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  for (const file of ['TerminalPanel.jsx', 'mobile/MobileTerminal.jsx']) {
    const src = fs.readFileSync(path.join(__dirname, '../packages/server/frontend/src', file), 'utf8');
    assert.match(src, /attachTerminalTouchScroll\(term, containerRef.current, sendText[,)]/);
  }
});
