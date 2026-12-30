import { expect, test } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { listOpen, numberedOptions, readPermissionOptions } from '../src/mobile/permission-options';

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

test('a list the agent has open is seen by its footer, also with the box of the agent below it; text about one is not', async () => {
  const openedAt = async (cols: number, ...rows: string[]) => {
    const term = new Terminal({ cols, rows: 12 });
    try {
      await new Promise<void>(resolve => term.write(rows.join('\r\n'), resolve));
      return listOpen(term);
    } finally { term.dispose(); }
  };
  const opened = (...rows: string[]) => openedAt(118, ...rows);
  // As drawn by Claude Code 2.1.358 (asked in the middle of a turn), Codex 0.179.0 and agy 1.6.5
  expect(await opened('  Switch model?', '  ❯ 1. Yes, switch to Opus 5.6', '    2. No, go back', '  enter to confirm · esc to cancel', '─'.repeat(40), '❯ ', '  [Sonnet 5.6] │ shop')).toBe(true);
  expect(await opened('› 1. gpt-a (current)', '  2. gpt-b', '  enter select · esc back')).toBe(true);
  expect(await opened('> Gemini Helium     (current)', 'Keyboard: ↑/↓ Navigate  ←/→ Effort  enter Select  esc Go Back')).toBe(true);
  // Claude's own /model and /effort
  expect(await opened('  ❯ 5.  Haiku 5.5 ✔', '  s to use this session only · enter to save · esc to cancel')).toBe(true);
  expect(await opened('  ←/→ to adjust · enter to use this session only · esc to cancel')).toBe(true);
  // On a phone the footer is broken between words
  expect(await openedAt(44, '  ◐ Medium effort (default) ←/→ to adjust', '  s to use this session only · enter to', '  save · esc to cancel')).toBe(true);
  expect(await openedAt(34, '    2. No, go back', '  enter to confirm · esc to', '  cancel')).toBe(true);
  expect(await openedAt(26, '  s to use this session', '  only · enter to save ·', '  esc to cancel')).toBe(true);
  // Scrolled away: the question was answered long ago
  expect(await opened('  enter to confirm · esc to cancel', ...Array.from({ length: 20 }, (_, i) => `line ${i}`))).toBe(false);
  expect(await opened('❯ ', '  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt')).toBe(false);
  expect(await opened('> /effort      Set the reasoning effort', '  ↑/↓ Navigate · enter Select · tab Complete', 'esc to cancel')).toBe(false);
  expect(await opened('⏺ The dialog closes when you press Enter to confirm; Esc closes it too')).toBe(false);
});
