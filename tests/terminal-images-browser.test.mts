import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { createDaemonRig } from './helpers/daemon-rig.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';
import { terminalInItsFont } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { ROWS } from './fixtures/image-tui.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;

/** The picture as painted, in terminal cells; null when nothing is painted. `painted` counts every pixel, leftovers included. */
const picture = (page: Page) => page.evaluate(`(() => {
  const rows = [...document.querySelectorAll('.xterm-rows')].find(el => el.getBoundingClientRect().width > 0);
  const screen = rows?.closest('.xterm-screen'), layer = screen?.querySelector('canvas');
  if (!layer?.width) return null;
  const cell = rows.children[0].getBoundingClientRect().height * layer.height / screen.getBoundingClientRect().height;
  const { data, width } = layer.getContext('2d').getImageData(0, 0, layer.width, layer.height);
  let red = 0, painted = 0, top = -1, bottom = -1;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    painted++;
    if (data[i] < 200 || data[i + 1] > 60) continue;
    red++;
    const y = Math.floor(i / 4 / width);
    if (top < 0) top = y;
    bottom = y;
  }
  return painted ? { red, painted, top: Math.round(top / cell), rows: Math.round((bottom - top + 1) / cell) } : null;
})()`) as Promise<{ red: number; painted: number; top: number; rows: number } | null>;

test('pictures from a full-screen program show up, move, survive a page reload and leave nothing behind', {
  skip: zmxSkipReason() || (!fs.existsSync(chrome) && 'Chromium unavailable'),
}, async t => {
  const cleanup = new FixtureCleanup();
  t.after(() => cleanup.close());
  const zmx = createIsolatedZmx()!;
  cleanup.defer(() => zmx.kill());
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-img-', zmx, owned: ['images'] });
  cleanup.defer(() => rig.close());
  rig.writeConfig();
  await serveFrontend(rig.relay.server, rig.data);
  const log = path.join(rig.data, 'images.log');
  zmx.start('cc-images', [process.execPath, path.join(import.meta.dirname, 'fixtures/image-tui.mts')],
    { env: rig.env({ IMAGE_TUI_LOG: log }), cwd: rig.data });
  await rig.startDaemon();
  const browser = await cdp.launch(['--no-proxy-server']);
  cleanup.defer(() => browser.close());
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  const address = (url: string) => rig.relay.httpBase + url + '?open=workbox%3A%3Aimages';
  const open = async (url: string, options: object) => {
    const page = await browser.newPage({ scale: 1, signal: t.signal, ...options });
    await page.goto(rig.relay.httpBase + '/favicon-32.png', 0);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(login.body.token)}); localStorage.setItem('hare:locale', 'en')`);
    await page.goto(address(url), 0);
    return page;
  };
  const shows = async (page: Page, top: number, when: string) => {
    await page.s('Page.bringToFront', {});   // Chrome does not paint a page behind another one
    await t.waitFor(async () => {
      const seen = await picture(page);
      assert.deepEqual({ top: seen?.top, rows: seen?.rows }, { top, rows: ROWS }, when);
      assert.equal(seen!.red, seen!.painted, when);
    }, { timeout: 15000 });
  };
  const key = (data: string) => assert.equal(zmx.zmx(['send', 'cc-images', data]).status, 0);

  const desktop = await open('/', { width: 1300, height: 900 });
  await shows(desktop, 3, 'first open');
  key('m');
  await shows(desktop, 11, 'after moving');

  // zmx replays text only, so the program has to draw again for a page that has just loaded
  await desktop.goto('about:blank', 0);
  await desktop.goto(address('/'), 0);
  await shows(desktop, 11, 'after a reload');

  const phone = await open('/m', { width: 390, height: 800, mobile: true });
  await shows(phone, 11, 'on the phone');
  await shows(desktop, 11, 'on the desktop once the phone joined');

  await phone.s('Page.bringToFront', {});
  await terminalInItsFont(t, phone);
  // One finger moves the program's view once: xterm.js and Hare must not both turn the swipe into wheel reports
  fs.writeFileSync(log, '');
  const { x, y, height } = await phone.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.xterm-rows')].find(el => el.getBoundingClientRect().width > 0);
    const box = rows.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + 40, height: rows.children[0].getBoundingClientRect().height };
  })()`) as { x: number; y: number; height: number };
  // A quick swipe, stamped as one: a slow machine delivers the moves so late that they would look like a held finger
  const pressed = Date.now() / 1000;
  const touch = (type: string, step: number, touchPoints: { x: number; y: number }[]) =>
    phone.s('Input.dispatchTouchEvent', { type, touchPoints, timestamp: pressed + step * 0.016 });
  await touch('touchStart', 0, [{ x, y }]);
  for (let i = 1; i <= 20; i++) await touch('touchMove', i, [{ x, y: y + i * height / 2 }]);
  await touch('touchEnd', 21, []);
  const wheel = () => fs.readFileSync(log, 'latin1').match(/\x1b\[<6[45];/g)?.length ?? 0;
  await t.waitFor(() => assert.ok(wheel() >= 9), { timeout: 5000 });
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.ok(wheel() <= 11, `10 rows of travel sent ${wheel()} wheel reports`);

  key('d');
  for (const page of [phone, desktop]) {   // the phone is in front; leaving it gives its size back and resizes the program
    await page.s('Page.bringToFront', {});
    await t.waitFor(async () => assert.equal(await picture(page), null), { timeout: 5000 });
  }
});
