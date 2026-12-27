// One set of font sizes (docs/appearance.md): 17, 14, 12 and 11 px come from the theme (T.fontTitle … or var(--hare-title) …).
// Older places still write their own number. This count may only fall: use the theme in new code, and lower LEFT after cleaning up.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const SRC = join(import.meta.dirname, '../src');
const LEFT = 116;
/** Sizes written as a number. 16px stays: a smaller text field makes iOS zoom the page. */
const LITERAL = /(?:fontSize:[^,;}\n]*?|font-size:\s*)(?<![\w.])(?!16px)\d*\.?\d+(?:px|r?em)?\b/g;

test('no new font size of its own', () => {
  const files = readdirSync(SRC, { recursive: true }).map(String)
    .filter(file => /\.(jsx?|tsx?|css)$/.test(file) && !/pixel|^theme\.js$/i.test(file));
  expect(files.length).toBeGreaterThan(100);
  const found = files.flatMap(file => (readFileSync(join(SRC, file), 'utf8').match(LITERAL) ?? []).map(text => `${file}: ${text}`));
  expect(found.length, `font sizes written as a number:\n${found.join('\n')}`).toBe(LEFT);
});
