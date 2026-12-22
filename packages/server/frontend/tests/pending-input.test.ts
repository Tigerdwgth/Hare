// 断线输入缓冲（src/pending-input.ts）里「哪些不是人敲的字」的判定：这些在重连后补发会让程序以为用户刚点了哪里。
import { describe, test, expect } from 'vitest';
import { isTerminalReport, PENDING_INPUT_LIMIT } from '../src/pending-input';

describe('isTerminalReport', () => {
  test('焦点进出、SGR 鼠标、X10 鼠标都算上报', () => {
    expect(isTerminalReport('\x1b[I')).toBe(true);
    expect(isTerminalReport('\x1b[O')).toBe(true);
    expect(isTerminalReport('\x1b[<0;12;5M')).toBe(true);
    expect(isTerminalReport('\x1b[<64;1;1m')).toBe(true);
    expect(isTerminalReport('\x1b[M !!')).toBe(true);
  });

  test('人敲的字、方向键、粘贴的一大段都不算', () => {
    expect(isTerminalReport('ls')).toBe(false);
    expect(isTerminalReport('\x1b[A')).toBe(false);
    expect(isTerminalReport('\x1b[200~echo hi\x1b[201~')).toBe(false);
    expect(isTerminalReport('\x1b')).toBe(false);
  });

  test('上限 4KB', () => {
    expect(PENDING_INPUT_LIMIT).toBe(4096);
  });
});
