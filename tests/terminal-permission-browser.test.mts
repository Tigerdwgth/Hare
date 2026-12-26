import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig } from './helpers/daemon-rig.mts';
import { eventually } from './helpers/eventually.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
test('360px mobile permission shortcuts deliver exactly one byte to zmx and close with the prompt', {
  skip: zmxSkipReason() || (!fs.existsSync(chrome) && 'Chromium unavailable'),
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const machine = 'workbox';
  const rig = await createDaemonRig({ machine, prefix: 'hare-keys-', zmx, owned: ['keys', 'options'] });
  cleanup.defer(() => rig.close());
  rig.writeConfig();
  await serveFrontend(rig.relay.server, rig.data);
  const prompts = { keys: 'Allow this action? [y/n]', options: 'Permission needed\r\n1. Allow once    2. Always allow this action    3. No' };
  for (const [name, prompt] of Object.entries(prompts)) {
    zmx.start('cc-' + name, ['/bin/sh', '-c', 'stty raw -echo; printf "%s\\r\\n" "$1"; exec cat > "$2"',
      'sh', prompt, path.join(rig.data, name + '.bin')], { env: rig.env(), cwd: rig.data });
  }
  await rig.startDaemon();
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const page = await browser.newPage({ width: 360, height: 740, mobile: true, scale: 1, signal: t.signal });
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  assert.equal(login.status, 200);
  const profile = await rig.relay.request('PATCH', '/api/profile', { token: login.body.token, body: { language: 'en' } });
  assert.equal(profile.status, 200);
  await page.goto(rig.relay.httpBase + '/favicon-32.png', 0);
  await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(login.body.token)})`);
  const labels = 'Array.from(document.querySelectorAll(".terminal-permission-answers button"), b => b.textContent)';
  for (const [name, choices] of [
    ['keys', ['1', '2', '3', 'y', 'n']],
    ['options', ['1. Allow once', '2. Always allow this action', '3. No']],
  ] as const) {
    await page.goto(rig.relay.httpBase + '/m?open=' + encodeURIComponent(machine + '::' + name), 0);
    await t.waitFor(async () => assert.ok(await page.evaluate(`[...document.querySelectorAll('.xterm-rows')].some(el => el.getBoundingClientRect().width > 0 && el.textContent.includes(${JSON.stringify(name === 'keys' ? 'Allow this action?' : 'Permission needed')}))`)), { timeout: 15000 });
    const identity = { ZMX_SESSION: 'cc-' + name, ZMX_DIR: zmx.dir };
    rig.hookFrom(identity, { hook_event_name: 'PermissionRequest', session_id: name });
    await t.waitFor(async () => assert.deepEqual(await page.evaluate(labels), choices), { timeout: 15000 });
    assert.equal(await page.evaluate(`(() => {
      const strip = [...document.querySelectorAll('.mobile-key-scroll')].find(el => el.clientWidth);
      return strip.scrollLeft === 0 && strip.lastElementChild.getBoundingClientRect().right <= strip.getBoundingClientRect().right;
    })()`), true);
    let received = '';
    for (const label of choices) {
      const locate = () => page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.terminal-permission-answers button')].find(b => b.textContent === ${JSON.stringify(label)});
        button.scrollIntoView({ block: 'nearest' });
        const r = button.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      })()`);
      // The choices resize the terminal, which moves them once more. Tap after they stop moving.
      let point = await locate();
      await eventually(t, async () => {
        const previous = point;
        point = await locate();
        assert.deepEqual(point, previous);
        assert.equal(await page.evaluate(`document.elementFromPoint(${point.x}, ${point.y})?.closest('button')?.textContent`), label);
      });
      await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      received += label[0];
      await eventually(t, () => assert.deepEqual(fs.readFileSync(path.join(rig.data, name + '.bin')), Buffer.from(received)));
    }
    rig.hookFrom(identity, { hook_event_name: 'UserPromptSubmit', session_id: name, prompt: 'continue' });
    await t.waitFor(async () => assert.deepEqual(await page.evaluate(labels), []), { timeout: 15000 });
  }
});
