import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { eventually, terminalInItsFont } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('HTTP terminal explains a blocked long-drag copy and the Copy button still works', {
  skip: !existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const h = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
  cleanup.defer(() => h.stop());
  await serveFrontend(h.server, h.dataDir);
  h.owners.setOwner('workbox', 'notes', 'alice');
  const machine = await h.machine('workbox', [taskRelay.S('notes')]);
  const text = 'Select this terminal output';
  machine.on('message', raw => {
    if (JSON.parse(raw.toString()).type === 'pty_open') {
      machine.send(JSON.stringify({ type: 'pty_data', sessionId: 'notes', data: Buffer.from(text).toString('base64') }));
    }
  });

  const browser = await cdp.launch(['--no-proxy-server', '--host-resolver-rules=MAP relay.example.com 127.0.0.1']);
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ scale: 1, signal: t.signal });
  const origin = `http://relay.example.com:${h.port}`;
  await page.goto(origin + '/favicon-32.png', 0);
  await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts.alice)}); localStorage.setItem('hare:locale', 'en')`);
  await page.goto(origin + '/?open=workbox%3A%3Anotes', 0);
  assert.deepEqual(await page.evaluate('[window.isSecureContext, typeof navigator.clipboard]'), [false, 'undefined']);
  await t.waitFor(async () => assert.ok(await page.evaluate(`document.querySelector('.xterm-rows')?.textContent.includes(${JSON.stringify(text)})`)), { timeout: 15000 });
  await terminalInItsFont(t, page);
  const point = await page.evaluate(`(() => {
    const { left, top, height } = document.querySelector('.xterm-rows > div').getBoundingClientRect();
    return { x: left + 1, y: top + height / 2 };
  })()`);
  await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
  const end = { x: point.x + 80, y: point.y };
  await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 1, ...end });
  await page.waitForEl('.xterm-selection div');
  // Chromium grants transient activation on mouse-down. Let it expire during the drag.
  await t.waitFor(async () => assert.equal(await page.evaluate('navigator.userActivation.isActive'), false), { timeout: 15000 });
  await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...end });
  await eventually(t, async () => assert.match(await page.evaluate('document.body.innerText'), /Copy failed.*HTTPS/i));

  const button = await page.evaluate(`(() => {
    const el = [...document.querySelectorAll('button')].find(b => b.textContent === 'Copy');
    el.scrollIntoView({block: 'center', inline: 'center'});
    const { left, top, width, height } = el.getBoundingClientRect();
    return { x: left + width / 2, y: top + height / 2 };
  })()`);
  await page.s('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...button });
  await page.s('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...button });
  await eventually(t, async () => assert.match(await page.evaluate('document.body.innerText'), /\bCopied\b/));
  assert.equal(await page.evaluate('document.body.innerText.includes("Copy failed")'), false);

  // The HTTP page cannot read back the clipboard. Read it from a trusted loopback tab.
  const loopback = `http://127.0.0.1:${h.port}`;
  const reader = await browser.newPage({ signal: t.signal });
  await reader.s('Browser.grantPermissions', { origin: loopback, permissions: ['clipboardReadWrite'] });
  await reader.goto(loopback + '/favicon-32.png', 0);
  const copied: string = await reader.evaluate('navigator.clipboard.readText()');
  assert.ok(copied.length > 0 && copied.length < text.length && text.startsWith(copied), 'Copied the dragged selection');
});
