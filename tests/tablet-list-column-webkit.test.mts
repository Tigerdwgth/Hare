// The session list beside the terminal on a large tablet (docs/split-view.md) in WebKit, the engine of the iPad app. The column is a matter of
// layout: what is beside it is laid out from its edge, also what is position: fixed, and nothing is loaded again when the column goes and comes.
// The rest is in tablet-list-column-browser.test.mts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { buildWebKitPage, webkitPage } from './helpers/webkit-page.mts';
import { startWithheldFiles } from './helpers/withheld-files.mts';

test('the session list beside the terminal of an iPad, in WebKit', { skip: process.platform !== 'darwin' && 'WebKit is only on a Mac' }, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const { relay, origin } = await startWithheldFiles(cleanup), WIDTH = 1210, HEIGHT = 834, COLUMN = 320;
  const { evaluate, wait, shows } = await webkitPage(t, buildWebKitPage(relay.dataDir), origin, relay.jwts.alice, { width: WIDTH, height: HEIGHT });
  const click = (selector: string) => evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  const at = (selector: string, box: number[]) => wait(async () => assert.deepEqual(await evaluate(`
    const { x, y, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [x, y, width, height]`), box, selector));
  /** From one edge of what is beside the list to the other, whatever its height */
  const across = (selector: string, left: number) => wait(async () => assert.deepEqual(await evaluate(`
    const { left, right } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [left, right]`), [left, WIDTH], selector));

  await click('.mobile-column .mobile-session-row');
  await shows('.mobile-terminal');
  await at('.mobile-column', [0, 0, COLUMN, HEIGHT]);
  for (const selector of ['.mobile-header', '.mobile-terminal']) await across(selector, COLUMN);

  // a page over the terminal with a document in an iframe, as the documents and the project page have it
  await evaluate(`
    const over = document.createElement('div'), frame = document.createElement('iframe');
    over.id = 'over'; over.style.cssText = 'position: fixed; inset: 0; z-index: 60; pointer-events: none';
    window.loads = 0; frame.onload = () => loads++; frame.srcdoc = '<p>A document';
    over.append(frame); document.querySelector('.mobile-stage').append(over)`);
  await wait(async () => assert.equal(await evaluate('return loads'), 1));
  await at('#over', [COLUMN, 0, WIDTH - COLUMN, HEIGHT]);
  for (const left of [0, COLUMN]) {
    await click('button[aria-label=Sessions]');
    await at('#over', [left, 0, WIDTH - left, HEIGHT]);
    for (const selector of ['.mobile-header', '.mobile-terminal']) await across(selector, left);
  }
  assert.equal(await evaluate('return loads'), 1);

  // under a note, as when the sign-in could not be saved, the list and what is beside it are less high. What covers them is as high as they are
  await evaluate(`
    const note = document.createElement('div');
    note.setAttribute('role', 'alert'); note.textContent = 'A note'; document.querySelector('#root').prepend(note);
    for (const part of ['.mobile-column', '.mobile-stage']) {
      const cover = document.createElement('div');
      cover.className = 'cover'; cover.style.cssText = 'position: fixed; top: 0; height: var(--app-height); width: 1px'; document.querySelector(part).append(cover);
    }`);
  await wait(async () => assert.deepEqual(await evaluate(`
    const { bottom: top } = document.querySelector('#root > [role=alert]').getBoundingClientRect();
    return [top > 0, ...[...document.querySelectorAll('.cover')].map(cover => { const { y, bottom } = cover.getBoundingClientRect(); return [y - top, bottom]; })]`), [true, [0, HEIGHT], [0, HEIGHT]]));
  await evaluate(`for (const el of document.querySelectorAll('#root > [role=alert], .cover')) el.remove()`);

  await click('.mobile-header button[aria-label=More]');
  await shows('[role=dialog]');
  await wait(async () => assert.ok(await evaluate(`const { left, right } = document.querySelector('[role=dialog]').getBoundingClientRect(); return left >= ${COLUMN} && right <= ${WIDTH}`)));
});
