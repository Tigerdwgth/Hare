// 点一下终端要发什么：程序收鼠标就报给它，否则用方向键把光标挪到点的那一格。桌面版和手机版共用。
import { describe, expect, it } from 'vitest';
import { tapInput } from '../src/terminal-mouse-click';

const LEFT = '\x1b[D', RIGHT = '\x1b[C';
const container = { left: 100, top: 50 };   // 里面还有 4px 内边距
const terminal = (cursorX, cursorY, { mouseTrackingMode = 'none', viewportY = 90 } = {}) => ({
  cols: 80, rows: 24, modes: { mouseTrackingMode }, buffer: { active: { cursorX, cursorY, baseY: 90, viewportY } },
  _core: { _renderService: { dimensions: { css: { cell: { width: 10, height: 20 } } } } },
});
/** 第 col 列、第 row 行（都从 0 数）正中那一点 */
const at = (col, row) => ({ clientX: 100 + 4 + col * 10 + 5, clientY: 50 + 4 + row * 20 + 10 });

describe('点一下终端', () => {
  it('在光标那一行：往左、往右走到点的那一格；点在光标上不动', () => {
    expect(tapInput(terminal(10, 3), container, at(7, 3))).toBe(LEFT.repeat(3));
    expect(tapInput(terminal(10, 3), container, at(15, 3))).toBe(RIGHT.repeat(5));
    expect(tapInput(terminal(10, 3), container, at(10, 3))).toBe('');
  });

  it('别的行不动：跨行的箭头数不对', () => {
    expect(tapInput(terminal(10, 3), container, at(7, 2))).toBe('');
    expect(tapInput(terminal(10, 3), container, at(7, 4))).toBe('');
  });

  it('往回翻着历史时不动：屏幕上那一行不是光标所在的行', () => {
    expect(tapInput(terminal(10, 3, { viewportY: 40 }), container, at(7, 3))).toBe('');
  });

  it('最后一行下面不够一行的空，算最后一行', () => {
    expect(tapInput(terminal(10, 23), container, at(8, 24))).toBe(LEFT.repeat(2));
  });

  it('程序开着鼠标上报：报一次左键点击，不管光标在哪', () => {
    expect(tapInput(terminal(10, 3, { mouseTrackingMode: 'any' }), container, at(7, 5))).toBe('\x1b[<0;8;6M\x1b[<0;8;6m');
  });
});
