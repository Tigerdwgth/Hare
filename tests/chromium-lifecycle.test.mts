import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import cdp from '../website/tools/demo-screenshots/cdp.js';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('closing Chromium settles outstanding and subsequent DevTools commands', {
  skip: !existsSync(chrome) && 'Chrome unavailable',
}, async () => {
  const browser = await cdp.launch();
  let rejected: Promise<void>;
  try {
    const page = await browser.newPage();
    rejected = assert.rejects(page.evaluate('window.started = true; new Promise(() => {})'));
    assert.equal(await page.evaluate('window.started'), true);
  } finally {
    await browser.close();
  }
  await rejected;
  await assert.rejects(browser.newPage());
});
