import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

/** Waits for what a page, a relay or a daemon does in its own time. `t.waitFor` alone gives up after one second, which a busy machine needs for a single step. */
export const eventually = (t: TestContext, check: () => void | Promise<void>) => t.waitFor(check, { timeout: 15_000 });

/**
 * True once the web font is there and the terminal has been laid out in it. A terminal is drawn before in another font, with other rows
 * and columns: a point or a line taken then is somewhere else a moment later.
 */
export const IN_ITS_FONT = `document.fonts.check('14px "JetBrains Mono"') && document.fonts.status === 'loaded'
  && new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`;

/** Waits for that */
export const terminalInItsFont = (t: TestContext, page: { evaluate(expression: string): Promise<unknown> }) =>
  eventually(t, async () => assert.equal(await page.evaluate(IN_ITS_FONT), true, 'the web font has not arrived'));
