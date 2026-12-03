import { expect, test } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { numberedOptions, readPermissionOptions } from '../src/mobile/permission-options';

test('reads a zmx screen redraw spanning the right margin, preserving spaces inside choices', async () => {
  const term = new Terminal({ cols: 24, rows: 8 });
  try {
    const rows = ['Permission needed', '  Run command: list the ', 'files',
      '  1. Yes    2. Remember ', 'this answer    3. No'];
    const redraw = rows.map((text, i) => `\x1b[${i + 1};1H${text}`).join('');
    await new Promise<void>(resolve => term.write(redraw, resolve));
    expect(readPermissionOptions(term)).toEqual(['1. Yes', '2. Remember this answer', '3. No']);
  } finally {
    term.dispose();
  }
});

test('uses the live permission choices even after an unrelated numbered list', () => {
  expect(numberedOptions(['2. Previous step', 'Permission needed', '  Run command: ls',
    '  1. Yes    2. Always allow    3. No'])).toEqual(['1. Yes', '2. Always allow', '3. No']);
});

test('keeps an unrelated plan, incomplete choices, and an expired menu out of the keybar', () => {
  for (const screen of [
    ['Permission needed', '1. Yes', '2. No', 'Resuming work'],
    ['Permission needed', 'Writing the audit plan', '1. List files', '2. Read files'],
    ['Do you want to proceed?', '1. Yes', '3. No'],
  ]) expect(numberedOptions(screen)).toEqual([]);
});

test('preserves each selected menu label verbatim', () => {
  expect(numberedOptions(['❯ 1) 仅此次允许', '  2) 取消', 'Esc to cancel'])).toEqual(['1) 仅此次允许', '2) 取消']);
});
