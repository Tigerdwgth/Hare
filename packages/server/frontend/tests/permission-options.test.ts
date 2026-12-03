import { expect, test } from 'vitest';
import { numberedOptions } from '../src/mobile/permission-options';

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
