import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SHIFT = 8;

type Page = { s(method: string, params?: object): Promise<unknown> };

async function press(page: Page, key: string, code: string, keyCode: number, text: string, modifiers = 0) {
  if (modifiers & SHIFT) {
    await page.s('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, modifiers: SHIFT });
  }
  await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, text, unmodifiedText: text, modifiers });
  await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers });
  if (modifiers & SHIFT) {
    await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 });
  }
}

test('typing in the desktop terminal sends every key exactly once, uppercase letters included', {
  skip: !existsSync(chrome) && 'Chrome unavailable',
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const h = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
  cleanup.defer(() => h.stop());
  await serveFrontend(h.server, h.dataDir);
  h.owners.setOwner('workbox', 'notes', 'alice');
  const machine = await h.machine('workbox', [taskRelay.S('notes')]);
  const received: string[] = [];
  machine.on('message', raw => {
    const msg = JSON.parse(raw.toString());
    if (msg.type === 'pty_open') {
      machine.send(JSON.stringify({ type: 'pty_data', sessionId: 'notes', data: Buffer.from('$ ').toString('base64') }));
    }
    if (msg.type === 'pty_input' && msg.sessionId === 'notes') received.push(Buffer.from(msg.data, 'base64').toString());
  });

  const browser = await cdp.launch(['--no-proxy-server', '--host-resolver-rules=MAP relay.example.com 127.0.0.1']);
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ scale: 1, signal: t.signal });
  const origin = `http://relay.example.com:${h.port}`;
  await page.goto(origin + '/favicon-32.png', 0);
  await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts.alice)}); localStorage.setItem('hare:locale', 'en')`);
  await page.goto(origin + '/?open=workbox%3A%3Anotes', 0);
  await t.waitFor(async () => assert.ok(await page.evaluate(`document.querySelector('.xterm-rows')?.textContent.includes('$')`)), { timeout: 15000 });
  await page.evaluate(`document.querySelector('.xterm-helper-textarea').focus()`);

  await press(page, 'H', 'KeyH', 72, 'H', SHIFT);
  await press(page, 'i', 'KeyI', 73, 'i');
  await press(page, '+', 'Equal', 187, '+', SHIFT);
  await press(page, 'Z', 'KeyZ', 90, 'Z', SHIFT);
  await press(page, '!', 'Digit1', 49, '!', SHIFT);
  await press(page, 'b', 'KeyB', 66, 'b');

  const expected = 'Hi+Z!b';
  await t.waitFor(() => assert.equal(received.join(''), expected), { timeout: 5000 });
  // Give a late duplicate the chance to arrive before the final check.
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(received.join(''), expected);
});
