// tests/phone-settings-browser.test.mts — the settings of the phone page, in real Chrome against a real relay, on a phone and
// on a tablet: an administrator shows everyone's sessions and hides them again, and every tab fits the screen.
// SHOTS=<directory> keeps pictures.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import WebSocket from 'ws';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { startRealRelay } from './helpers/real-relay.js';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const SCREENS = { phone: { width: 360, height: 780 }, tablet: { width: 840, height: 1260 } };

test('the phone page has the settings of the desktop page', { skip: !fs.existsSync(chrome) && 'Chrome unavailable', timeout: 120_000 }, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-phone-settings-'));
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const relay = await startRealRelay({ dataDir: dir, machineId: 'workbox' });
  cleanup.defer(() => relay.close());
  await serveFrontend(relay.server, dir);

  const require = createRequire(import.meta.url);
  await require('../packages/server/auth.js').createUser('bob', 'bob-pass', 'user');
  const owners = require('../packages/server/session-owners.js');
  owners.setOwner('workbox', 'notes', 'admin');
  owners.setOwner('workbox', 'shader', 'bob');
  const machine = new WebSocket(relay.wsUrl, { headers: { 'x-machine-token': relay.machineToken, 'x-machine-id': 'workbox' } });
  cleanup.defer(() => machine.close());
  await new Promise((resolve, reject) => { machine.once('open', resolve); machine.once('error', reject); });
  machine.send(JSON.stringify({ type: 'register', machineId: 'workbox', capabilities: ['titles/1'] }));
  machine.send(JSON.stringify({ type: 'active_sessions', sessions: ['notes', 'shader'].map(sessionId => ({ sessionId, cwd: '/work', isRunning: true, mtime: new Date().toISOString() })) }));

  const { token } = (await relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body;
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());

  await Promise.all(Object.entries(SCREENS).map(([screen, size]) => t.test(screen, async t => {
    const page = await browser.newPage({ ...size, mobile: true, isolated: true, signal: t.signal });
    await page.goto(relay.httpBase + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token, 'hare:locale': 'zh-CN' })}); true`);
    await page.goto(relay.httpBase + '/m', 0);
    const reads = (expression: string, expected: unknown) => t.waitFor(async () => assert.deepEqual(await page.evaluate(expression), expected), { timeout: 20_000, interval: 60 })
      .catch(async error => { await shot('failed'); throw error; });
    const sessions = (...expected: string[]) => reads(`[...document.querySelectorAll('.mobile-session-row .sess-name')].map(el => el.textContent).sort()`, expected);
    const shot = async (name: string) => {
      if (!process.env.SHOTS) return;
      await cdp.sleep(500);
      await page.shot(path.join(process.env.SHOTS, `${screen}-${name}.png`));
    };
    const tab = async (label: string) => { await page.clickEl('[role=tab]', label); await reads(`document.querySelector('[role=tab][aria-selected=true]').textContent`, label); };
    const show = (everyone: boolean) => page.clickEl(`[data-setting="sessions-shown"] [data-value="${everyone}"]`);
    const settings = async () => { await page.clickEl('button[aria-label="设置"]'); await page.waitForEl('[role=tablist]'); };
    const leave = () => page.clickEl('[role=dialog] button[aria-label="关闭"]');

    await sessions('notes');
    await settings();
    for (const label of ['账号', '外观', '通知', '开发机负载', '管理']) {
      await tab(label);
      const wide = await page.evaluate(`(() => { const area = document.querySelector('[role=tablist]').nextElementSibling; return area.scrollWidth - area.clientWidth; })()`);
      assert.equal(wide, 0, `${label} is as wide as the screen`);
      await shot(label);
    }
    await show(true);
    await leave();
    await sessions('notes', 'shader');
    await shot('everyone');
    await settings();
    await tab('管理');
    await show(false);
    await leave();
    await sessions('notes');
  })));
});
