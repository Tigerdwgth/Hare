import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const editor = 'textarea[aria-label="Terminal input box"]';
const box = `document.querySelector('${editor}')`;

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
  for (const name of ['tasks', 'notes']) {
    zmx.start('cc-' + name, ['/bin/sh', '-c', 'stty raw -echo; printf "ready %s\r\n" "$1"; exec cat > "$1"', 'sh', name], { cwd: rig.data, env: rig.env() });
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
  await desktop.goto(httpBase + '/favicon-32.png', 0);
  await desktop.evaluate(`localStorage.setItem('token', ${JSON.stringify(login.body.token)})`);
  await desktop.evaluate("localStorage.setItem('mobileOpenTerminals', JSON.stringify([{ machineId: 'workbox', sessionId: 'tasks' }]))");
  await desktop.goto(httpBase + '/?open=workbox%3A%3Anotes', 0);
  await desktop.waitForEl(editor + ':enabled');
  await desktop.evaluate(box + '.focus()');
  await desktop.s('Input.insertText', { text: 'saved draft' });
  await rig.stopDaemon();
  // The mobile shell reopens its stored tab on a fresh browser connection.
  let offlineOpen = false;
  mobile.on('Network.webSocketFrameSent', ({ response }: { response: { payloadData: string } }) => {
    const frame = JSON.parse(response.payloadData);
    if (frame.type === 'open_terminal' && frame.sessionId === 'tasks') offlineOpen = true;
  });
  await mobile.goto(httpBase + '/m', 0);
  await t.waitFor(() => assert.ok(offlineOpen));
  for (const page of [desktop, mobile]) {
    await page.waitForEl(editor);
    await t.waitFor(async () => assert.equal(await page.evaluate(box + '.disabled'), true, 'machine offline, browser still connected'));
    assert.match(await page.evaluate("document.querySelector('.reconnect-banner').textContent"), /workbox.*offline/i);
  }
  assert.equal(await desktop.evaluate(box + '.value'), 'saved draft');

  await rig.startDaemon();
  for (const [page, session, line] of [[desktop, 'notes', 'saved draft'], [mobile, 'tasks', 'mobile input']] as const) {
    await page.waitForEl(editor + ':enabled');
    await page.evaluate(box + '.focus()');
    if (page === mobile) await page.s('Input.insertText', { text: line });
    assert.equal(await page.evaluate(box + '.value'), line);
    await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await t.waitFor(() => assert.equal(fs.readFileSync(path.join(rig.data, session), 'utf8'), line + '\r'));
    await t.waitFor(async () => assert.ok(await page.evaluate(`document.querySelector('.xterm-rows').textContent.includes(${JSON.stringify('ready ' + session)})`)));
    assert.equal(await page.evaluate(box + '.value'), '');
    assert.equal(await page.evaluate("document.querySelector('.reconnect-banner') === null"), true);
  }
});
