// What only a browser's layout and media queries can show: the size of touch fields, dialogs over the narrow sidebar,
// and full-screen phone pages next to the notch. Real relay, real build, real Chrome.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
type Browser = Awaited<ReturnType<typeof cdp.launch>>;
type Page = Awaited<ReturnType<Browser['newPage']>>;

describe('touch and narrow layouts', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>, browser: Browser;

  before(async () => {
    relay = await taskRelay.startTaskRelay({ users: [['alice', 'password'], ['bob', 'password']], machines: ['workbox'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    await relay.machine('workbox', [taskRelay.S('notes')]);
    relay.owners.setOwner('workbox', 'notes', 'alice');
    browser = await cdp.launch();
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function open(pathname: string, viewport: { width: number; height: number; mobile: boolean }, signal: AbortSignal, storage: Record<string, string> = {}): Promise<Page> {
    const page = await browser.newPage({ ...viewport, scale: 1, isolated: true, signal });
    const origin = `http://127.0.0.1:${relay.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en', ...storage })}); true`);
    await page.goto(origin + pathname, 0);
    return page;
  }
  const PHONE = { width: 390, height: 844, mobile: true };
  const fontSize = (page: Page, selector: string) => page.evaluate(`parseFloat(getComputedStyle(document.querySelector(${JSON.stringify(selector)})).fontSize)`);

  test('text fields are at least 16px on touch, unchanged with a mouse', async t => {
    const search = 'input[type=search]';
    const phone = await open('/m', PHONE, t.signal);
    await phone.waitForEl(search);
    assert.equal(await fontSize(phone, search), 16);
    await phone.clickEl('button[aria-label="Profile"]');
    await phone.waitForEl('[role=dialog] input[type=text], [role=dialog] input:not([type])');
    const small = await phone.evaluate(`[...document.querySelectorAll('input, select, textarea')]
      .filter(e => !['checkbox', 'radio', 'range', 'color', 'file'].includes(e.type) && parseFloat(getComputedStyle(e).fontSize) < 16).map(e => e.outerHTML)`);
    assert.deepEqual(small, []);
    const desktop = await open('/', { width: 1300, height: 900, mobile: false }, t.signal);
    await desktop.waitForEl(search);
    assert.equal(await fontSize(desktop, search), 14);
    await Promise.all([phone.close(), desktop.close()]);
  });

  /** The outermost element of the dialog's overlay covers the whole window and is what a click there would hit. */
  const covers = (page: Page, dialog: string) => page.evaluate(`(() => {
    const overlay = document.querySelector(${JSON.stringify(dialog)}).closest('[style*="position: fixed"]');
    const r = overlay.getBoundingClientRect();
    return r.width === innerWidth && r.height === innerHeight
      && [[2, 2], [innerWidth - 2, 2], [innerWidth - 2, innerHeight - 2]].every(([x, y]) => overlay.contains(document.elementFromPoint(x, y)));
  })()`);

  test('dialogs opened from the narrow sidebar cover the window, not just the sidebar', async t => {
    const page = await open('/', { width: 600, height: 800, mobile: false }, t.signal);
    await page.waitForEl('button[aria-label="Open sidebar"]');
    // clickEl skips fixed elements, and the menu button is one
    const openSidebar = () => page.evaluate(`document.querySelector('button[aria-label="Open sidebar"]').click()`);
    await openSidebar();
    await page.waitForEl('.sess-item');
    await page.evaluate(`document.querySelector('.sess-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 200 })); true`);
    await page.waitForEl('[role=menuitem]');
    await page.clickEl('[role=menuitem]', 'Share session…');
    const share = '[role=dialog][aria-labelledby=session-sharing-title]';
    await page.waitForEl(share);
    assert.ok(await covers(page, share));
    await page.clickEl('button[aria-label="Close sharing settings"]');
    await page.clickEl('button[aria-label="Dev machines"]');
    const machines = '[role=dialog][aria-label="Dev machines"]';
    await page.waitForEl(machines);
    await t.waitFor(async () => assert.ok(await covers(page, machines)));
    await page.close();
  });

  test('full-screen phone pages keep clear of the notch, and the status bar stays dark in the light theme', async t => {
    const page = await open('/m', PHONE, t.signal, { theme: 'light' });
    const insets = { top: 59, bottom: 34, left: 0, right: 0 };
    await page.s('Emulation.setSafeAreaInsetsOverride', { insets: { ...insets, topMax: 59, bottomMax: 34 } });
    await page.waitForEl('button[aria-label="Profile"]');
    await page.clickEl('button[aria-label="Profile"]');
    const close = '[role=dialog][aria-label="Profile"] header button';
    await page.waitForEl(close);
    // A click at its centre reaches the button: neither the notch nor the strip behind the status bar covers it
    const reachable = `(() => { const b = document.querySelector(${JSON.stringify(close)}), r = b.getBoundingClientRect();
      return { top: r.top, height: r.height, hit: b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }; })()`;
    assert.deepEqual(await page.evaluate(reachable), { top: 59, height: 44, hit: true });
    const end = await page.evaluate(`(() => { const body = document.querySelector(${JSON.stringify(close)}).closest('[role=dialog]').lastElementChild;
      body.scrollTop = body.scrollHeight; return { scrolled: body.scrollTop > 0, bottom: body.getBoundingClientRect().bottom }; })()`);
    assert.deepEqual(end, { scrolled: true, bottom: PHONE.height - insets.bottom });
    assert.deepEqual(await page.evaluate(reachable), { top: 59, height: 44, hit: true });
    const strip = () => page.evaluate(`(() => { const e = document.querySelector('[data-status-bar]');
      return e && [e.getBoundingClientRect().height, getComputedStyle(e).backgroundColor]; })()`);
    assert.deepEqual(await strip(), [59, 'rgb(10, 10, 15)']);
    assert.equal(await page.evaluate(`document.querySelector('meta[name=theme-color]').content`), '#f4f4f5');
    await page.clickEl(close);
    await page.clickEl('button[aria-label="More"]');
    await page.waitForEl('[role=dialog] button');
    await page.clickEl('[role=dialog] button', 'Toggle theme');
    assert.equal(await strip(), null);
    assert.equal(await page.evaluate(`document.querySelector('meta[name=theme-color]').content`), '#0a0a0f');
    await page.close();
  });

  test('a dialog opened from the phone drawer covers the whole page', async t => {
    const page = await open('/m', PHONE, t.signal, {
      mobileOpenTerminals: JSON.stringify([{ machineId: 'workbox', sessionId: 'notes', cwd: '/work', command: ['bash'] }]),
    });
    await page.waitForEl('.mobile-header[data-terminal=true]');
    await page.clickEl('button[aria-label="Sessions"]');
    await page.waitForEl('button[aria-label="Session actions"]');
    await page.clickEl('button[aria-label="Session actions"]');
    await page.waitForEl('[role=dialog] button');
    await page.clickEl('[role=dialog] button', 'Share session…');
    const share = '[role=dialog][aria-labelledby=session-sharing-title]';
    await page.waitForEl(share);
    assert.ok(await covers(page, share));
    await page.close();
  });
});
