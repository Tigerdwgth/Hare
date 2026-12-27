// What only a browser's layout and media queries can show: the size of touch fields, dialogs over the narrow sidebar,
// full-screen phone pages next to the notch, and the size a terminal reports. Real relay, real build, real Chrome.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { eventually, terminalInItsFont } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
type Browser = Awaited<ReturnType<typeof cdp.launch>>;
type Page = Awaited<ReturnType<Browser['newPage']>>;

describe('touch and narrow layouts', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>, browser: Browser;
  let machine: Awaited<ReturnType<typeof relay.machine>>;

  before(async () => {
    relay = await taskRelay.startTaskRelay({ users: [['alice', 'password'], ['bob', 'password']], machines: ['workbox'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    machine = await relay.machine('workbox', [taskRelay.S('notes')]);
    relay.owners.setOwner('workbox', 'notes', 'alice');
    browser = await cdp.launch();
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function open(pathname: string, viewport: { width: number; height: number; mobile: boolean }, t: TestContext, storage: Record<string, string> = {}): Promise<Page> {
    const page = await browser.newPage({ ...viewport, scale: 1, isolated: true, signal: t.signal });
    t.after(() => page.close());   // also after a failure: a page left open takes part in the tests that follow
    const origin = `http://127.0.0.1:${relay.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en', ...storage })}); true`);
    await page.goto(origin + pathname, 0);
    return page;
  }
  const PHONE = { width: 390, height: 844, mobile: true };
  const fontSize = (page: Page, selector: string) => page.evaluate(`parseFloat(getComputedStyle(document.querySelector(${JSON.stringify(selector)})).fontSize)`);

  test('tablet: a row of Needs you is one line, high enough for a finger', async t => {
    await machine.sessions([taskRelay.S('notes'), taskRelay.S('deploy', { phase: 'waiting' })]);
    t.after(() => machine.sessions([taskRelay.S('notes')]));
    relay.owners.setOwner('workbox', 'deploy', 'alice');
    const page = await open('/', { width: 1024, height: 768, mobile: true }, t);
    await page.waitForEl('.needs-you .sess-item');
    const row = await page.evaluate(`(e => ({ height: e.offsetHeight, buttons: [...e.querySelectorAll('button')].map(b => [b.className, b.offsetHeight]) }))(document.querySelector('.needs-you .sess-item'))`);
    assert.deepEqual(row.buttons, [['sess-name', 44], ['sess-more', 44]]);
    assert.ok(row.height <= 48, `the row is ${row.height}px`);
  });

  test('phone: a row of Needs you is one line, and a long name gives way to nothing but what it waits for', async t => {
    const long = 'Verify the edge-to-edge layout on a phone with a camera in the middle';
    await machine.sessions([taskRelay.S('notes'), taskRelay.S('deploy', { phase: 'waiting', title: long }), taskRelay.S('docs', { phase: 'waiting' })]);
    t.after(() => machine.sessions([taskRelay.S('notes')]));
    for (const name of ['deploy', 'docs']) relay.owners.setOwner('workbox', name, 'alice');
    const page = await open('/m', { ...PHONE, width: 360 }, t);
    await page.waitForEl('.needs-you .mobile-session-row');
    const rows = await page.evaluate(`[...document.querySelectorAll('.needs-you .mobile-session-row')].map(row => {
      const box = e => e.getBoundingClientRect(), [name, waits, more] = ['.sess-name', '.mobile-sess-waits', '[aria-label="Session actions"]'].map(s => box(row.querySelector(s)));
      return { height: row.offsetHeight, ordered: name.right <= waits.left && waits.right <= more.left && more.right <= 360, name: name.width, buttons: [...row.querySelectorAll('button')].map(b => b.offsetHeight) };
    })`) as { height: number; ordered: boolean; name: number; buttons: number[] }[];
    assert.equal(rows.length, 2);
    for (const row of rows) assert.deepEqual([row.height, row.ordered, row.buttons], [48, true, [44, 44]], JSON.stringify(row));
    assert.ok(rows.some(row => row.name > 190), JSON.stringify(rows));
  });

  for (const [locale, mark] of [['en', 'Auto worker'], ['zh-CN', '自动工作会话']]) test(`phone: an automatic session under Needs you keeps to one line (${locale})`, async t => {
    const title = '检查定价页文案里的错别字并逐条改正';
    const workers = ['new-claude-1111', 'new-claude-2222'].map(sessionId => {
      // What the relay knows of a session it has started for a task
      relay.relay._workerSpawns.workers.set(`workbox\0${sessionId}`, { machineId: 'workbox', sessionId, owner: 'alice', taskId: null, agent: 'claude', cwd: '/w', seen: true });
      return taskRelay.S(sessionId, { phase: 'waiting', title });
    });
    await machine.sessions([taskRelay.S('notes'), ...workers, taskRelay.S('claude-3333', { phase: 'waiting', title: title + '然后提交' })]);
    t.after(() => machine.sessions([taskRelay.S('notes')]));
    // The page speaks the language of the account
    const speak = async (language: string) => assert.equal((await relay.request('PATCH', '/api/profile', { token: relay.jwts.alice, body: { language } })).status, 200);
    await speak(locale);
    t.after(() => speak('en'));
    for (const id of ['new-claude-1111', 'new-claude-2222', 'claude-3333']) relay.owners.setOwner('workbox', id, 'alice');
    for (const width of [360, 390]) {
      const page = await open('/m', { ...PHONE, width }, t, { 'hare:locale': locale });
      const look = () => page.evaluate(`[...[...document.querySelectorAll('.mobile-session-list')].at(-1).querySelectorAll('.needs-you .mobile-session-row')].map(row => {
        const box = e => e.getBoundingClientRect(), all = [...row.firstElementChild.querySelectorAll('.sess-name, .mobile-sess-badges > *, .mobile-sess-waits, [aria-label]:is(button):not(:first-child)')].map(box);
        const auto = [...row.querySelectorAll('.mobile-sess-badges > *')].find(e => e.textContent === ${JSON.stringify(mark)});
        return { height: row.offsetHeight, overlap: all.some((e, i) => i && e.left < all[i - 1].right - .5) || all.at(-1).right > box(row).right,
          lines: auto && Math.round(auto.offsetHeight / 12), gap: auto && box(auto).left - all[0].right, auto: auto && auto.offsetWidth, cut: auto && (range => { range.selectNodeContents(auto); return range.getBoundingClientRect().width > box(auto).width + 1; })(document.createRange()), name: row.querySelector('.sess-name').offsetWidth };
      })`) as Promise<{ height: number; overlap: boolean; lines?: number; gap?: number; auto?: number; cut?: boolean; name: number }[]>;
      const check = async (where: string) => {
        const rows = await look();
        assert.equal(rows.length, 3, where);
        for (const row of rows) {
          assert.deepEqual([row.height, row.overlap], [48, false], `${where} ${width}: ${JSON.stringify(rows)}`);
          assert.ok(row.lines === undefined || row.lines === 1 && row.gap! >= 5 && row.auto! >= 30, `${where} ${width}: ${JSON.stringify(rows)}`);
          assert.ok(row.name >= 70, `${where} ${width}: ${JSON.stringify(rows)}`);
        }
        assert.equal(rows.filter(row => row.lines).length, 2, where);
        if (where === 'list') assert.ok(rows.every(row => !row.cut), `${width}: ${JSON.stringify(rows)}`);
      };
      await page.waitForEl('.needs-you .mobile-session-row');
      await check('list');
      await page.evaluate(`[...document.querySelectorAll('.needs-you .mobile-session-row')].find(row => row.textContent.includes(${JSON.stringify(mark)})).click()`);
      await page.waitForEl('.mobile-terminal-screen');
      await page.evaluate(`document.querySelector('.mobile-header-details button').click()`);
      await page.waitForEl('.needs-you .mobile-session-row');
      await check('drawer');
    }
  });

  test('tablet: a row that was opened leaves Needs you when the terminal is tapped', async t => {
    await machine.sessions([taskRelay.S('notes'), ...[2000, 1000].map((timestamp, i) => taskRelay.S(`done${i}`, { createdAt: 500, statusHook: { hookEvent: 'Stop', timestamp } }))]);
    t.after(() => machine.sessions([taskRelay.S('notes')]));
    for (const name of ['done0', 'done1']) relay.owners.setOwner('workbox', name, 'alice');
    const page = await open('/', { width: 1180, height: 820, mobile: true }, t);
    const needed = () => page.evaluate(`[...document.querySelectorAll('.needs-you .sess-item')].map(e => e.dataset.sessionKey.split('::')[1])`);
    await t.waitFor(async () => assert.deepEqual(await needed(), ['done0', 'done1']), { timeout: 5000 });
    const tap = async (selector: string) => {
      const at = await page.evaluate(`(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 }))(document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect())`) as { x: number; y: number };
      await page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
      await page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    };
    await tap('.needs-you .sess-name');
    await page.waitForEl('.needs-you [aria-current]');
    await page.waitForEl('.xterm-screen');
    assert.deepEqual(await needed(), ['done0', 'done1'], 'nothing moves under the finger');
    await tap('.xterm-screen');
    await t.waitFor(async () => assert.deepEqual(await needed(), ['done1']), { timeout: 3000 });
  });

  /** Opens every tab of the settings in turn; the notifications arrive after their tab itself. */
  const eachSettingsTab = async (t: TestContext, page: Page, look: (tab: string) => Promise<void>) => {
    const tabs = await page.evaluate(`[...document.querySelectorAll('[role=dialog] [role=tab]')].map(e => e.textContent)`) as string[];
    assert.deepEqual(tabs, ['Account', 'Appearance', 'Notifications', 'Machine load', 'Admin']);
    for (const tab of tabs) {
      await page.clickEl('[role=dialog] [role=tab]', tab);
      await t.waitFor(async () => assert.equal(await page.evaluate(`document.querySelector('[role=tab][aria-selected=true]').textContent === ${JSON.stringify(tab)}
        && (${tab !== 'Notifications'} || document.querySelector('[role=dialog]').innerText.includes('Notify me when'))`), true), { timeout: 5000 });
      await look(tab);
    }
  };

  test('text fields are at least 16px on touch, unchanged with a mouse', async t => {
    const search = 'input[type=search]';
    const phone = await open('/m', PHONE, t);
    await phone.waitForEl(search);
    assert.equal(await fontSize(phone, search), 16);
    await phone.clickEl('button[aria-label="Settings"]');
    await phone.waitForEl('[role=dialog] input[type=text], [role=dialog] input:not([type])');
    await eachSettingsTab(t, phone, async tab => assert.deepEqual(await phone.evaluate(`[...document.querySelectorAll('input, select, textarea')]
      .filter(e => !['checkbox', 'radio', 'range', 'color', 'file'].includes(e.type) && parseFloat(getComputedStyle(e).fontSize) < 16).map(e => e.outerHTML)`), [], tab));
    const desktop = await open('/', { width: 1300, height: 900, mobile: false }, t);
    await desktop.waitForEl(search);
    assert.equal(await fontSize(desktop, search), 14);
  });

  /** The outermost element of the dialog's overlay covers the whole window and is what a click there would hit. */
  const covers = (page: Page, dialog: string) => page.evaluate(`(() => {
    const overlay = document.querySelector(${JSON.stringify(dialog)}).closest('[style*="position: fixed"]');
    const r = overlay.getBoundingClientRect();
    return r.width === innerWidth && r.height === innerHeight
      && [[2, 2], [innerWidth - 2, 2], [innerWidth - 2, innerHeight - 2]].every(([x, y]) => overlay.contains(document.elementFromPoint(x, y)));
  })()`);

  test('dialogs opened from the narrow sidebar cover the window, not just the sidebar', async t => {
    const page = await open('/', { width: 600, height: 800, mobile: false }, t);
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
    await page.clickEl('button.sidebar-btn[aria-label="Settings"]');
    const settings = '[role=dialog][aria-label="Settings"]';
    await page.waitForEl(settings + ' [role=tab]');
    await eventually(t, async () => assert.ok(await covers(page, settings)));
    await page.clickEl(settings + ' [role=tab]', 'Admin');
    await page.clickEl(settings + ' button', 'Manage machines');
    const machines = '[role=dialog][aria-label="Dev machines"]';
    await page.waitForEl(machines);
    await eventually(t, async () => assert.ok(await covers(page, machines)));
  });

  test('full-screen phone pages keep clear of the notch, and the status bar stays dark in the light theme', async t => {
    const page = await open('/m', PHONE, t, { theme: 'light' });
    const insets = { top: 59, bottom: 34, left: 0, right: 0 };
    await page.s('Emulation.setSafeAreaInsetsOverride', { insets: { ...insets, topMax: 59, bottomMax: 34 } });
    await page.waitForEl('button[aria-label="Settings"]');
    await page.clickEl('button[aria-label="Settings"]');
    const close = '[role=dialog][aria-label="Settings"] header button';
    await page.waitForEl(close);
    await page.waitForEl('[role=dialog] #profile-nickname');   // the account tab is longer than the screen
    // A click at its centre reaches the button: neither the notch nor the strip behind the status bar covers it
    const reachable = `(() => { const b = document.querySelector(${JSON.stringify(close)}), r = b.getBoundingClientRect();
      return { top: r.top, height: r.height, hit: b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }; })()`;
    assert.deepEqual(await page.evaluate(reachable), { top: 60, height: 44, hit: true });
    const end = await page.evaluate(`(() => { const body = document.querySelector(${JSON.stringify(close)}).closest('[role=dialog]').querySelector('[role=tablist]').nextElementSibling;
      body.scrollTop = body.scrollHeight; return { scrolled: body.scrollTop > 0, bottom: body.getBoundingClientRect().bottom }; })()`);
    // The page goes down to the edge; its last button can be scrolled clear of the gesture bar
    assert.deepEqual(end, { scrolled: true, bottom: PHONE.height });
    const lastButton = await page.evaluate(`[...document.querySelectorAll('[role=dialog][aria-label="Settings"] button')].filter(e => e.checkVisibility()).at(-1).getBoundingClientRect().bottom`);
    assert.ok(lastButton <= PHONE.height - insets.bottom, `the last button ends at ${lastButton}`);
    assert.deepEqual(await page.evaluate(reachable), { top: 60, height: 44, hit: true });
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
  });

  test('buttons and check boxes in the settings and in the sharing dialog are 44px high on touch', async t => {
    const page = await open('/m', PHONE, t);
    const small = (dialog: string) => page.evaluate(`[...document.querySelector(${JSON.stringify(dialog)}).querySelectorAll('button, label:has(input[type=checkbox])')]
      .filter(e => e.checkVisibility() && e.offsetHeight < 44).map(e => (e.getAttribute('aria-label') || e.textContent) + ' ' + e.offsetHeight)`);
    await page.waitForEl('button[aria-label="Settings"]');
    await page.clickEl('button[aria-label="Settings"]');
    const settings = '[role=dialog][aria-label="Settings"]';
    await page.waitForEl(settings + ' [role=tab]');
    await eachSettingsTab(t, page, async tab => assert.deepEqual(await small(settings), [], tab));
    await page.clickEl(settings + ' header button');
    await page.clickEl('button[aria-label="Session actions"]');
    await page.waitForEl('[role=dialog] button');
    await page.clickEl('[role=dialog] button', 'Share session…');
    const share = '[role=dialog][aria-labelledby=session-sharing-title]';
    await page.waitForEl(share + ' button[type=submit]');
    assert.deepEqual(await small(share), []);
  });

  test('a dialog opened from the phone drawer covers the whole page', async t => {
    const page = await open('/m', PHONE, t, {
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
  });

  test('phone: sheets and dialogs stay above the keyboard', async t => {
    const page = await open('/m', PHONE, t);
    await page.waitForEl('button[aria-label="Session actions"]');
    const KEYBOARD_TOP = 500;
    // Headless Chrome has no soft keyboard. What one does by default: the visual viewport shrinks, the layout viewport does not
    const keyboard = (open: boolean) => page.evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => ${open ? KEYBOARD_TOP : PHONE.height} });
      visualViewport.dispatchEvent(new Event('resize')); true`);
    /** The dialog's last button is on the page, above the keyboard, and gets the tap */
    const usable = async (dialog: string) => {
      await page.waitForEl(dialog);
      await keyboard(true);
      await t.waitFor(async () => {   // sheets slide in
        const last = await page.evaluate(`(() => { const b = [...document.querySelectorAll(${JSON.stringify(dialog + ' button')})].at(-1); b.scrollIntoView({ block: 'nearest' });
          const r = b.getBoundingClientRect(); return { bottom: r.bottom, layout: innerHeight, hit: b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }; })()`);
        assert.equal(last.layout, PHONE.height);
        assert.ok(last.hit && last.bottom < KEYBOARD_TOP + 1, `${dialog}: ${JSON.stringify(last)}`);
      }, { timeout: 2000 });
      await keyboard(false);
    };
    const action = async (label: string) => {
      await page.clickEl('button[aria-label="Session actions"]');
      await page.waitForEl('[role=dialog] button');
      // Some items carry a hint after their name
      await page.evaluate(`[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.startsWith(${JSON.stringify(label)})).click(); true`);
    };
    await action('Rename');
    await usable('[role=dialog]:has(input)');
    await page.clickEl('[role=dialog] button', 'Cancel');
    await action('Share session…');
    await usable('[role=dialog][aria-labelledby=session-sharing-title]:has(button[type=submit])');
    await page.clickEl('button[aria-label="Close sharing settings"]');
    await action('Stop session');
    await usable('[role=alertdialog]');
    await page.clickEl('[role=alertdialog] button', 'Cancel');
    await page.clickEl('button[aria-label="Settings"]');
    await usable('[role=dialog][aria-label="Settings"]');
    await page.goto(`http://127.0.0.1:${relay.port}/m?open=workbox%3A%3Anotes`, 0);
    await page.waitForEl('.xterm-rows');
    await page.evaluate("navigator.clipboard.readText = async () => { throw new Error('denied'); }; true");
    await t.waitFor(async () => assert.equal(await page.evaluate(`[...document.querySelectorAll('button')].some(b => b.textContent === 'Paste' && !b.disabled)`), true), { timeout: 5000 });
    await page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Paste').click(); true`);
    await usable('[role=dialog]:has(textarea)');
  });

  test('phone on its side with the keyboard open: a sheet that does not fit scrolls', async t => {
    const page = await open('/m', { width: 844, height: 390, mobile: true }, t);
    await page.waitForEl('button[aria-label="Session actions"]');
    await page.clickEl('button[aria-label="Session actions"]');
    await page.waitForEl('[role=dialog] button');
    await page.evaluate(`[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.startsWith('Rename')).click(); true`);
    await page.waitForEl('[role=dialog] input');
    await page.evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => 150 }); visualViewport.dispatchEvent(new Event('resize')); true`);
    await t.waitFor(async () => {
      const last = await page.evaluate(`(() => { const b = [...document.querySelectorAll('[role=dialog] button')].at(-1); b.scrollIntoView({ block: 'nearest' });
        const r = b.getBoundingClientRect(); return { bottom: r.bottom, hit: b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) }; })()`);
      assert.ok(last.hit && last.bottom < 151, JSON.stringify(last));
    }, { timeout: 2000 });
  });

  const TERMINAL = '.xterm-rows';
  /** Size of the session on its machine, as the relay last asked for it */
  const lastSize = () => machine.msgs.findLast(m => m.type === 'pty_resize' || m.type === 'pty_open');
  const columns = () => lastSize()?.cols, lastRows = () => lastSize()?.rows;
  /** Rows once the terminal has settled: it reports its size again shortly after opening, and when its web font arrives */
  async function settledRows(t: TestContext, page: Page): Promise<number> {
    await terminalInItsFont(t, page);
    await new Promise(resolve => setTimeout(resolve, 600));
    return lastRows();
  }

  test('a phone in the background no longer narrows the same terminal on the computer', async t => {
    const desktop = await open('/?open=workbox%3A%3Anotes', { width: 1300, height: 900, mobile: false }, t);
    await desktop.waitForEl(TERMINAL);
    await t.waitFor(() => assert.ok(columns() > 80), { timeout: 5000 });
    const phone = await open('/m?open=workbox%3A%3Anotes', PHONE, t);
    await t.waitFor(() => assert.ok(columns() < 60), { timeout: 5000 });
    const show = (state: string) => phone.evaluate(`Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => ${JSON.stringify(state)} });
      document.dispatchEvent(new Event('visibilitychange')); true`);
    await show('hidden');
    await t.waitFor(() => assert.ok(columns() > 80), { timeout: 5000 });
    // The keyboard closing after the switch, and a reconnect, do not bring the narrow size back
    await phone.setViewport(PHONE.width, 500);
    for (const b of relay.relay.browsers.values()) b.ws.terminate();
    await t.waitFor(() => assert.equal(relay.relay.browsers.size, 2), { timeout: 5000 });
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.ok(columns() > 80);
    await show('visible');
    await t.waitFor(() => assert.ok(columns() < 60), { timeout: 5000 });
  });

  test('phone: a held finger selects text, scrolls at the edge and leaves the program alone', async t => {
    const page = await open('/m?open=workbox%3A%3Anotes', PHONE, t);
    await page.waitForEl(TERMINAL);
    await settledRows(t, page);
    const output = async (text: string, shown: string) => {
      machine.send(JSON.stringify({ type: 'pty_data', sessionId: 'notes', data: Buffer.from(text).toString('base64') }));
      await t.waitFor(async () => assert.ok((await page.evaluate(`document.querySelector('${TERMINAL}').textContent`)).includes(shown)), { timeout: 5000 });
    };
    await page.evaluate('navigator.clipboard.writeText = async text => { window.copiedText = text; }; true');
    const copied = async () => (await page.evaluate('window.copiedText')).split('\n') as string[];
    /** Rows on the screen with the centre of each, top to bottom */
    const rows = () => page.evaluate(`[...document.querySelectorAll('${TERMINAL} > div')].map(e => { const r = e.getBoundingClientRect(); return { text: e.textContent.trim(), y: r.y + r.height / 2, h: r.height }; })`) as Promise<{ text: string; y: number; h: number }[]>;
    const touch = (type: string, points: { x: number; y: number }[], timestamp?: number) =>
      page.s('Input.dispatchTouchEvent', { type, touchPoints: points, ...(timestamp && { timestamp }) });
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    async function hold(point: { x: number; y: number }) {
      await touch('touchStart', [point]);
      await wait(650);
    }

    await output(Array.from({ length: 300 }, (_, i) => `row ${i}`).join('\r\n'), 'row 299');
    let screen = await rows();
    await hold({ x: 60, y: screen[10].y });
    // Held above the first row the terminal keeps scrolling up, although the finger does not move any more
    await touch('touchMove', [{ x: 60, y: screen[0].y }]);
    await wait(700);
    await touch('touchEnd', []);
    const lines = await copied();
    assert.equal(lines.at(-1), screen[10].text);
    assert.ok(lines.length > 15, `${lines.length} lines`);
    const last = Number(lines.at(-1)!.slice(4));
    assert.deepEqual(lines, lines.map((_, i) => `row ${last - lines.length + 1 + i}`));

    // A full-screen program without mouse reports gets arrow keys for a swipe, but none while text is being selected
    const typed = () => machine.msgs.filter(m => m.type === 'pty_input').map(m => Buffer.from(m.data, 'base64').toString()).join('');
    await output('\x1b[?1049h\x1b[2J\x1b[H' + ['alpha', 'beta', 'gamma', 'delta'].join('\r\n'), 'delta');
    screen = await rows();
    await hold({ x: 60, y: screen[1].y });
    await touch('touchMove', [{ x: 60, y: screen[3].y }]);
    await touch('touchEnd', []);
    assert.deepEqual(await copied(), ['beta', 'gamma', 'delta']);
    assert.equal(typed(), '');
    await touch('touchStart', [{ x: 60, y: screen[3].y }]);
    await touch('touchMove', [{ x: 60, y: screen[0].y }]);
    await touch('touchEnd', []);
    await eventually(t, () => assert.match(typed(), /^(\x1b\[B)+$/));
    // The same swipe on a page so busy that its events arrive after the long-press timer
    const before = typed().length, pressed = Date.now() / 1000;
    await page.evaluate('window.copiedText = ""; true');
    await touch('touchStart', [{ x: 60, y: screen[3].y }], pressed);
    await wait(650);
    await touch('touchMove', [{ x: 60, y: screen[0].y }], pressed + 0.05);
    await touch('touchEnd', [], pressed + 0.1);
    await eventually(t, () => assert.match(typed().slice(before), /^(\x1b\[B)+$/));
    assert.equal(await page.evaluate('window.copiedText'), '');
  });

  for (const [name, pathname, viewport] of [['phone', '/m', PHONE], ['desktop', '/', { width: 1300, height: 900, mobile: false }]] as const) {
    test(`${name}: a terminal too short to open while reconnecting opens once there is room`, async t => {
      const before = machine.msgs.length;
      const opened = () => machine.msgs.slice(before).filter(m => m.type === 'pty_open');
      const page = await open(pathname + '?open=workbox%3A%3Anotes', viewport, t);
      await page.waitForEl(TERMINAL);
      await t.waitFor(() => assert.equal(opened().length, 1), { timeout: 5000 });
      const full = await settledRows(t, page);
      await page.setViewport(viewport.width, 190);
      // Shrink the window until the terminal itself is 60px high: four rows at most
      await t.waitFor(async () => {
        const [windowHeight, terminal] = await page.evaluate(`[innerHeight, document.querySelector('.xterm').parentElement.offsetHeight]`);
        if (terminal !== 60) await page.setViewport(viewport.width, windowHeight - terminal + 60);
        assert.equal(terminal, 60);
      }, { timeout: 5000, interval: 200 });
      const old = [...relay.relay.browsers.keys()];
      for (const b of relay.relay.browsers.values()) b.ws.terminate();
      await t.waitFor(() => assert.ok([...relay.relay.browsers.keys()].some(id => !old.includes(id))), { timeout: 5000 });
      await new Promise(resolve => setTimeout(resolve, 600));
      assert.equal(opened().length, 1);
      await page.setViewport(viewport.width, viewport.height - 200);
      await t.waitFor(() => assert.equal(opened().length, 2), { timeout: 5000 });
      const { rows } = opened()[1];
      assert.ok(rows > 8 && rows < full);
      // Back at the size it had before the reconnect: the session has to hear about that too
      await page.setViewport(viewport.width, viewport.height);
      await t.waitFor(() => assert.equal(lastRows(), full), { timeout: 5000 });
    });
  }

  test('phone: the keyboard opening again after a visit to the background still resizes the session', async t => {
    const page = await open('/m?open=workbox%3A%3Anotes', PHONE, t);
    const show = (state: string) => page.evaluate(`Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => ${JSON.stringify(state)} });
      document.dispatchEvent(new Event('visibilitychange')); true`);
    await page.waitForEl(TERMINAL);
    await t.waitFor(() => assert.ok(lastRows() > 20), { timeout: 5000 });
    const full = await settledRows(t, page);
    await page.setViewport(PHONE.width, 500);   // keyboard open
    await t.waitFor(() => assert.ok(lastRows() < full), { timeout: 5000 });
    const short = lastRows();
    await show('hidden');
    await page.setViewport(PHONE.width, PHONE.height);
    await new Promise(resolve => setTimeout(resolve, 300));
    await show('visible');
    await t.waitFor(() => assert.equal(lastRows(), full), { timeout: 5000 });
    await page.setViewport(PHONE.width, 500);
    await t.waitFor(() => assert.equal(lastRows(), short), { timeout: 5000 });
  });
});
