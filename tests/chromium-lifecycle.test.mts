import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

test('only cancellation during an outstanding command disconnects the shared browser', {
  skip: !existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const browser = await cdp.launch();
  try {
    const finished = new AbortController();
    const first = await browser.newPage({ signal: finished.signal });
    async function targets() {
      const { targetInfos } = await first.s('Target.getTargets', {});
      return targetInfos.filter((target: { type: string }) => target.type === 'page')
        .map((target: { targetId: string }) => target.targetId).sort();
    }
    const initialTargets = await targets();
    await assert.rejects(browser.newPage({ isolated: true, width: -1 }), /width/i);
    assert.deepEqual(await targets(), initialTargets);
    // A command the page never answered ends with the page, not with the browser
    const unanswered = assert.rejects(first.evaluate('window.started = true; new Promise(() => {})'), /page was closed/);
    assert.equal(await first.evaluate('window.started'), true);
    await first.close();
    finished.abort();
    await unanswered;
    // The page of a test that ended without closing it does not stay for the tests after it
    const failed = new AbortController(), observer = await browser.newPage();
    const open = async () => (await observer.s('Target.getTargets', {})).targetInfos.filter((target: { type: string }) => target.type === 'page').length;
    const before = await open();
    for (const isolated of [false, true]) await browser.newPage({ isolated, signal: failed.signal });
    assert.equal(await open(), before + 2);
    failed.abort();
    await t.waitFor(async () => assert.equal(await open(), before), { timeout: 10_000 });
    await observer.close();

    const pending = new AbortController();
    const next = await browser.newPage({ signal: pending.signal });
    const rejected = assert.rejects(next.evaluate('window.started = true; new Promise(() => {})'), /case deadline/);
    assert.equal(await next.evaluate('window.started'), true);
    pending.abort(new Error('case deadline'));
    await rejected;
    await assert.rejects(browser.newPage());
  } finally {
    await browser.close();
  }
});

test('closing does not wait for a program that Chromium started and that outlives it', {
  skip: !existsSync(chrome) && 'Chrome unavailable',
}, t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hare-chromium-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const withUpdater = path.join(dir, 'chrome');   // the updater of a Mac's Chrome keeps its stderr
  writeFileSync(withUpdater, `#!/bin/sh\nsleep 20 &\nexec "${chrome}" "$@"\n`, { mode: 0o755 });
  const driver = path.resolve(import.meta.dirname, '../website/tools/demo-screenshots/cdp.js');
  const { status, signal } = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(driver)}).launch().then(browser => browser.close())`],
    { env: { ...process.env, CHROME_PATH: withUpdater }, stdio: 'ignore', timeout: 15_000 });
  assert.deepEqual([status, signal], [0, null]);
});
