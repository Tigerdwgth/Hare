// 点一下终端，程序不收鼠标时：用方向键把光标挪到点的那一格。程序收鼠标的：terminal-pointer.test.js（鼠标）、terminal-follow.test.ts（手指滚动）。
import { describe, expect, it } from 'vitest';
import { cellAt, tapInput } from '../src/terminal-mouse-click';

const LEFT = '\x1b[D', RIGHT = '\x1b[C';
const screen = { left: 100, top: 50 };
const terminal = (cursorX, cursorY, { mouseTrackingMode = 'none', viewportY = 90 } = {}) => ({
  cols: 80, rows: 24, modes: { mouseTrackingMode }, buffer: { active: { cursorX, cursorY, baseY: 90, viewportY } },
  _core: { _renderService: { dimensions: { css: { cell: { width: 10, height: 20 } } } } },
});
/** 第 col 列、第 row 行（都从 0 数）正中那一点 */
const at = (col, row) => ({ clientX: 100 + col * 10 + 5, clientY: 50 + row * 20 + 10 });

describe('点一下终端', () => {
  it('在光标那一行：往左、往右走到点的那一格；点在光标上不动', () => {
    expect(tapInput(terminal(10, 3), screen, at(7, 3))).toBe(LEFT.repeat(3));
    expect(tapInput(terminal(10, 3), screen, at(15, 3))).toBe(RIGHT.repeat(5));
    expect(tapInput(terminal(10, 3), screen, at(10, 3))).toBe('');
  });

  it('别的行不动：跨行的箭头数不对', () => {
    expect(tapInput(terminal(10, 3), screen, at(7, 2))).toBe('');
    expect(tapInput(terminal(10, 3), screen, at(7, 4))).toBe('');
  });

  it('往回翻着历史时不动：屏幕上那一行不是光标所在的行', () => {
    expect(tapInput(terminal(10, 3, { viewportY: 40 }), screen, at(7, 3))).toBe('');
  });

  it('最后一行下面不够一行的空，算最后一行', () => {
    expect(tapInput(terminal(10, 23), screen, at(8, 24))).toBe(LEFT.repeat(2));
  });

  it('指着哪一格从 1 起数，指到外面算边上那一格；像素位置从画面左上角量', () => {
    expect(cellAt(terminal(0, 0), screen, at(7, 5))).toEqual({ col: 8, row: 6, x: 75, y: 110 });
    expect(cellAt(terminal(0, 0), screen, at(-3, -2))).toEqual({ col: 1, row: 1, x: 0, y: 0 });
    expect(cellAt(terminal(0, 0), screen, at(200, 90))).toMatchObject({ col: 80, row: 24 });
  });
});
