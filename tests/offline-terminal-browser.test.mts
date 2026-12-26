import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig } from './helpers/daemon-rig.mts';
import { eventually } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const editor = 'textarea[aria-label="Terminal input box"]';
const box = `document.querySelector('${editor}')`;
const title = "document.querySelector('[data-terminal-heading], .mobile-header').innerText";

test('Chromium retains a desktop draft and attaches a saved mobile tab opened while its machine was offline', {
  skip: zmxSkipReason() || (!fs.existsSync(chrome) && 'Chromium unavailable'),
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-offline-', zmx, owned: ['notes', 'tasks'] });
  cleanup.defer(() => rig.close());
  rig.writeConfig();
  const receiver = `
    const fs = require('node:fs');
    const session = process.argv[1];
    process.stdin.setRawMode(true);
    for (let i = 1; i <= 80; i++) process.stdout.write('history-' + i + ';\\r\\n');
    process.stdin.on('data', bytes => {
      fs.appendFileSync(session, bytes);
      if (bytes.includes(13)) process.stdout.write('received ' + session + '\\r\\n');
    });
  `;
  for (const name of ['tasks', 'notes']) {
    zmx.start('cc-' + name, [process.execPath, '-e', receiver, name], { cwd: rig.data, env: rig.env() });
  }
  await serveFrontend(rig.relay.server, rig.data);
  await rig.startDaemon();
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const desktop = await browser.newPage({ width: 1280, height: 800, signal: t.signal });
  const mobile = await browser.newPage({ width: 360, height: 740, mobile: true, signal: t.signal });
  const { httpBase } = rig.relay;
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  assert.equal(login.status, 200);
  assert.equal((await rig.relay.request('PATCH', '/api/profile', { token: login.body.token, body: { language: 'en' } })).status, 200);
  await desktop.s('Page.bringToFront');
  await desktop.goto(httpBase + '/favicon-32.png', 0);
  await desktop.evaluate(`localStorage.setItem('token', ${JSON.stringify(login.body.token)})`);
  await desktop.evaluate("localStorage.setItem('mobileOpenTerminals', JSON.stringify([{ machineId: 'workbox', sessionId: 'tasks' }]))");
  await desktop.goto(httpBase + '/?open=workbox%3A%3Anotes', 0);
  await desktop.waitForEl('.terminal-toolbar:enabled');
  await desktop.waitForEl('.xterm-helper-textarea:focus');   // the terminal takes the focus once when it opens
  await desktop.evaluate(box + '.focus()');
  await desktop.s('Input.insertText', { text: 'saved draft' });
  /** The Copy button without a selection copies everything the terminal holds, scrolled-off history included. */
  async function historyCopies() {
    await desktop.evaluate("navigator.clipboard.writeText = async text => { window.copiedText = text; }; [...document.querySelectorAll('button')].find(b => b.textContent === 'Copy').click()");
    return (await desktop.evaluate("window.copiedText || ''")).split('history-1;').length - 1;
  }
  await eventually(t, async () => assert.equal(await historyCopies(), 1));
  await rig.stopDaemon();
  // The mobile shell reopens its stored tab on a fresh browser connection.
  let offlineOpen = false;
  mobile.on('Network.webSocketFrameSent', ({ response }: { response: { payloadData: string } }) => {
    const frame = JSON.parse(response.payloadData);
    if (frame.type === 'open_terminal' && frame.sessionId === 'tasks') offlineOpen = true;
  });
  await mobile.s('Page.bringToFront');
  await mobile.goto(httpBase + '/m', 0);
  await eventually(t, () => assert.ok(offlineOpen));
  for (const page of [desktop, mobile]) {
    await page.waitForEl(editor);
    await eventually(t, async () => assert.equal(await page.evaluate("!!document.querySelector('.terminal-toolbar:disabled, .mobile-key-scroll-wrap:disabled')"), true, 'machine offline, browser still connected'));
    await t.waitFor(async () => assert.match(await page.evaluate(title), /workbox is offline/), { timeout: 20_000 });   // the sessions of a machine that has just gone stay for a moment
  }
  assert.equal(await desktop.evaluate(box + '.value'), 'saved draft');

  await rig.startDaemon();
  for (const [page, session, line] of [[desktop, 'notes', 'saved draft'], [mobile, 'tasks', 'mobile input']] as const) {
    // Chromium can suspend painting the inactive tab's xterm DOM.
    await page.s('Page.bringToFront');
    await page.waitForEl('.terminal-toolbar:enabled, .mobile-key-scroll-wrap:enabled');
    await page.evaluate(box + '.focus()');
    if (page === mobile) await page.s('Input.insertText', { text: line });
    assert.equal(await page.evaluate(box + '.value'), line);
    await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await eventually(t, () => assert.equal(fs.readFileSync(path.join(rig.data, session), 'utf8'), line + '\r'));
    await eventually(t, async () => assert.match(await page.evaluate("document.querySelector('.xterm-rows').textContent"), new RegExp('received ' + session)));
    assert.equal(await page.evaluate(box + '.value'), '');
    assert.doesNotMatch(await page.evaluate(title), /is offline/);
  }
  assert.equal(await historyCopies(), 1, 'the new daemon replays the whole history into a terminal that already had it');
});
