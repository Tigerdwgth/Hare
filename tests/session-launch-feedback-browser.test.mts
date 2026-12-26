import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig } from './helpers/daemon-rig.mts';
import { eventually } from './helpers/eventually.mts';
import { sessionOwners } from './helpers/legacy.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

test('Chromium shows the launch deadline, lists late zmx sessions and names a disconnected machine', {
  skip: zmxSkipReason() || (!fs.existsSync(chrome) && 'Chromium unavailable'),
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-launch-', zmx, owned: [] });
  cleanup.defer(() => rig.close());
  rig.writeConfig();
  await serveFrontend(rig.relay.server, rig.data);
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ width: 1280, height: 800, signal: t.signal });
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  assert.equal(login.status, 200);
  assert.equal((await rig.relay.request('PATCH', '/api/profile', { token: login.body.token, body: { language: 'en' } })).status, 200);
  await page.goto(rig.relay.httpBase + '/favicon-32.png', 0);
  await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(login.body.token)})`);
  await page.goto(rig.relay.httpBase, 0);
  await page.waitForEl('button[aria-label="New"]');
  await page.clickEl('button[aria-label="New"]');
  const daemon = await rig.startDaemon();
  await page.waitForEl('[role=dialog] input');
  await page.clickEl('[role=dialog] button', 'bash');
  await page.evaluate("document.querySelector('[role=dialog] input').select()");
  await page.s('Input.insertText', { text: rig.data });
  assert.equal(await page.evaluate("document.querySelector('[role=dialog] input').value"), rig.data);
  const hasButton = (label: string, disabled: boolean) => page.evaluate(
    `Array.from(document.querySelectorAll('[role=dialog] button')).some(b => b.textContent === ${JSON.stringify(label)} && b.disabled === ${disabled})`);
  const alert = () => page.evaluate("document.querySelector('[role=dialog] [role=alert]')?.textContent");
  // Launches queued before the first report deliberately pause their deadline.
  await t.waitFor(() => assert.ok(rig.browser.msgs.some(m => m.type === 'active_sessions' && m.machineId === 'workbox')), { timeout: 20_000 });
  // Only suspend the child created above. Keep its WebSocket connected while the browser deadline expires.
  assert.ok(daemon.kill('SIGSTOP'));
  try {
    const started = Date.now();
    await page.clickEl('[role=dialog] button', 'Launch here');
    await eventually(t, async () => assert.ok(await hasButton('Starting…', true)));
    await t.waitFor(async () => assert.match(String(await alert()), /workbox did not respond/), { timeout: 22_000 });
    assert.ok(Date.now() - started >= 15_000);
    assert.ok(await hasButton('Launch here', false));
  } finally {
    assert.ok(daemon.kill('SIGCONT'));
  }
  await t.waitFor(async () => assert.ok(await page.evaluate(
    `Array.from(document.querySelectorAll('.sess-item')).some(row => row.textContent.includes(${JSON.stringify(rig.data)}))`)), { timeout: 15_000 });
  assert.ok(zmx.names().some(name => name.startsWith('cc-new-bash-')));
  assert.ok(await hasButton('Launch here', false));
  await page.clickEl('[role=dialog] button', 'Cancel');
  const rename = async (name: string) => {
    await page.evaluate("document.querySelector('.sess-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }))");
    await page.waitForEl('[role=menuitem]');
    await page.clickEl('[role=menuitem]', 'Rename');
    await page.waitForEl('.sess-item input:focus');
    await page.s('Input.insertText', { text: name });
    await page.s('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await page.s('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  };
  const notices = () => page.evaluate("Array.from(document.querySelectorAll('[role=status]'), el => el.textContent).join(' ')");
  await rename('cc-reserved');
  const row = () => page.evaluate("document.querySelector('.sess-item').innerText + ' | focus: ' + document.activeElement.tagName");
  await eventually(t, async () => assert.match(String(await notices()), /Rename failed: Names starting with "cc-" are reserved/, String(await row())));
  await rename('work-notes');
  await eventually(t, async () => assert.match(String(await notices()), /Session renamed/));
  await eventually(t, async () => assert.equal(await page.evaluate("document.querySelector('.sess-name').textContent"), 'work-notes'));
  await page.clickEl('.sess-name', 'work-notes');
  const stop = '[data-terminal-heading] button[aria-label="Stop session"]';
  await page.waitForEl(stop);
  await page.clickEl(stop);
  await page.clickEl('[role=alertdialog] button', 'Stop');
  await eventually(t, async () => assert.match(String(await notices()), /Session stopped/));

  // An offline, pinned recipient accepts a message into the real relay's delivery queue.
  sessionOwners().setOwner('laptop-a', 'notes', 'admin');
  rig.toRelay({ type: 'pin_session', machineId: 'laptop-a', sessionId: 'notes', pinned: true });
  await page.clickEl('button[aria-label="Messages"]');
  const editor = 'textarea[aria-label="Message"]';
  await page.waitForEl(editor);
  await page.evaluate(`document.querySelector('${editor}').focus()`);
  await page.s('Input.insertText', { text: 'First message' });
  let responseId: string | undefined;
  const unsubscribe = page.on('Fetch.requestPaused', (event: { requestId: string }) => { responseId = event.requestId; });
  await page.s('Fetch.enable', { patterns: [{ urlPattern: '*/api/messages/send', requestStage: 'Response' }] });
  await page.clickEl('button[type=submit]', 'Send');
  await eventually(t, () => assert.ok(responseId));
  await page.evaluate(`document.querySelector('${editor}').select()`);
  await page.s('Input.insertText', { text: 'Next draft' });
  await page.s('Fetch.continueResponse', { requestId: responseId });
  await page.s('Fetch.disable');
  unsubscribe();
  await eventually(t, async () => assert.match(String(await notices()), /Queued for 1 recipient/));
  assert.equal(await page.evaluate(`document.querySelector('${editor}').value`), 'Next draft');
  await page.clickEl('button[aria-label="Messages"]');

  await page.clickEl('button[aria-label="New"]');
  await page.clickEl('[role=dialog] button', 'bash');
  await page.evaluate("document.querySelector('[role=dialog] input').select()");
  await page.s('Input.insertText', { text: rig.data });
  assert.ok(daemon.kill('SIGSTOP'));
  try {
    await page.clickEl('[role=dialog] button', 'Launch here');
    await eventually(t, async () => assert.ok(await hasButton('Starting…', true)));
    // Close this private machine connection, keeping the browser connected to the same relay.
    const connection = rig.relay.relay.machines.get('workbox') as unknown as { ws: { terminate(): void } };
    connection.ws.terminate();
    await eventually(t, async () => assert.match(String(await alert()), /Dev machine workbox is offline/));
  } finally {
    assert.ok(daemon.kill('SIGCONT'));
  }
  assert.deepEqual(page.logs.filter((entry: {type: string}) => entry.type === 'exception'), []);
});
