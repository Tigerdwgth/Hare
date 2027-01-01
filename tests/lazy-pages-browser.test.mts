// Pages that load when they are opened, while their files cannot be fetched: nobody is shut in behind the notice, half a sentence
// in the input box stays, and once the connection is back the page opens as it should. Real relay, real build, real Chrome.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import { assignSession, createFolder, init as initFolders } from '../packages/server/session-folders.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { pageDriver } from './helpers/project-page.mts';
import { drop, startWithheldFiles } from './helpers/withheld-files.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const { sleep } = cdp;
const BOX = 'textarea[data-terminal-composer]';
const NOT_CONNECTED = 'Not connected. Try again shortly', UPDATED = 'Page updated, click to reload';

describe('pages that load when they are opened', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let browser: Awaited<ReturnType<typeof cdp.launch>>;
  let f: Awaited<ReturnType<typeof startWithheldFiles>>;

  before(async () => {
    f = await startWithheldFiles(cleanup);
    // Pages left behind are kept out of memory, so going back shows them as the disk cache has them
    browser = await cdp.launch(['--no-proxy-server', '--disable-features=BackForwardCache']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function open(t: TestContext, { mobile = false, empty = false, storage = {} } = {}) {
    t.after(() => f.instead.clear());
    const page = await browser.newPage({ width: mobile ? 390 : 1300, height: 844, mobile, scale: 1, isolated: true, signal: t.signal });
    t.after(() => page.close());
    await page.goto(f.origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: f.relay.jwts.alice, 'hare:locale': 'en', ...storage })}); true`);
    await page.goto(f.origin + (mobile ? '/m' : empty ? '/' : '/?open=workbox%3A%3Anotes'), 0);
    if (empty) await page.waitForEl('.sess-name');
    if (!mobile && !empty) {
      await page.waitForEl('.xterm-helper-textarea:focus');   // the terminal takes the focus once when it opens
      await page.evaluate(`document.querySelector('${BOX}').focus()`);
      await page.s('Input.insertText', { text: 'half a sentence' });
    }
    const text = () => page.evaluate(`document.querySelector('[role="alert"]')?.innerText ?? ''`) as Promise<string>;
    const top = () => page.evaluate(`document.elementFromPoint(innerWidth / 2, innerHeight / 2 - 60).closest('[style*="fixed"]')?.innerText ?? ''`) as Promise<string>;
    const wait = (check: () => void | Promise<void>) => t.waitFor(check, { timeout: 10_000, interval: 40 });
    return {
      page, wait,
      says: (wanted: string) => wait(async () => assert.ok((await text()).startsWith(wanted), await text())),
      covered: (wanted: string) => wait(async () => assert.match(await top(), new RegExp(wanted))),
      gone: (wanted: string) => wait(async () => assert.doesNotMatch(await page.evaluate('document.body.innerText') as string, new RegExp(wanted))),
      box: () => page.evaluate(`document.querySelector('${BOX}').value`),
      press: async (key: string) => { for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: 27 }); },
      /** On the phone */
      openUsage: async () => {
        await page.waitForEl('.mobile-header-more');
        await page.clickEl('.mobile-header-more');
        await wait(() => page.clickEl('[role="dialog"] button', 'Usage'));
      },
      openSettings: () => page.clickEl('button[aria-label="Settings"]'),
    };
  }

  test('settings opened without a connection can be closed, and open once it is back', async t => {
    const settings = f.fileWith('settings.tabAccount', '.js');
    f.instead.set(settings, drop);   // from the start: the idle page fetches this file ahead
    const p = await open(t);
    for (const leave of [() => p.press('Escape'), () => p.page.clickEl('[role="alert"] button', 'Close')]) {
      await p.openSettings();
      await p.says(NOT_CONNECTED);
      await leave();
      await p.gone(NOT_CONNECTED);
    }
    assert.equal(await p.box(), 'half a sentence');
    await p.openSettings();
    await p.says(NOT_CONNECTED);
    f.instead.clear();
    await p.page.clickEl('[role="alert"] button', 'Retry');
    await p.page.waitForEl('[role="dialog"][aria-label="Settings"] #profile-nickname');
    await p.press('Escape');
    await p.openSettings();
    await p.page.waitForEl('[role="dialog"][aria-label="Settings"] #profile-nickname');
    assert.equal(await p.box(), 'half a sentence');
  });

  test('Escape leaves the migration dialog that did not load, and the program in the terminal does not get it', async t => {
    f.instead.set(f.fileWith('migrate-candidate', '.js'), drop);
    const p = await open(t);
    await p.page.waitForEl('button[aria-label="Migrate session"]');
    await p.page.evaluate(`document.querySelector('.xterm-helper-textarea').focus()`);
    await p.page.clickEl('button[aria-label="Migrate session"]');
    await p.says(NOT_CONNECTED);
    await p.press('Escape');
    await p.gone(NOT_CONNECTED);
    assert.deepEqual(f.machine.msgs.filter(m => m.type === 'pty_input' || m.type === 'terminal_input'), []);
  });

  for (const [end, late] of [
    ['arrive after all', (req, res) => { res.setHeader('Content-Type', 'text/javascript'); res.end(readFileSync(path.join(f.dist, req.url!))); }],
    ['fail in the end', (_req, res) => { res.statusCode = 503; res.end(); }],   // Chrome would send a dropped request again by itself
  ] as [string, typeof drop][]) {
    test(`settings that take long to load can be left; when they ${end}, the next click opens them`, async t => {
      const waiting: (() => void)[] = [];
      const settings = f.fileWith('settings.tabAccount', '.js');
      f.instead.set(settings, (req, res) => { waiting.push(() => late(req, res)); });
      const p = await open(t);
      await p.openSettings();
      await p.covered('Loading…');
      await p.press('Escape');
      await p.gone('Loading…');
      assert.equal(await p.box(), 'half a sentence');
      assert.ok(waiting.length);
      f.instead.clear();
      for (const answer of waiting) answer();
      // The page has heard of the end; an entry is made for a file that failed as well
      await p.wait(async () => assert.ok(await p.page.evaluate(`performance.getEntriesByName(${JSON.stringify(f.origin + settings)}).length`) >= waiting.length));
      await sleep(500);
      await p.page.evaluate(`window.alerts = 0; new MutationObserver(() => { if (document.querySelector('[role="alert"]')) window.alerts += 1; }).observe(document.body, { childList: true, subtree: true }); true`);
      await p.openSettings();
      await p.page.waitForEl('[role="dialog"][aria-label="Settings"] #profile-nickname');
      assert.equal(await p.page.evaluate('window.alerts'), 0);
    });
  }

  test('a page whose style sheet was missed has it when it opens the next time', async t => {
    const p = await open(t);
    f.instead.set(f.fileWith('.usage-toolbar', '.css'), drop);
    await p.page.clickEl('button[aria-label="Usage"]');
    await p.says(NOT_CONNECTED);
    f.instead.clear();
    await p.page.clickEl('[role="alert"] button', 'Retry');
    await p.page.waitForEl('.usage-panel');
    assert.equal(await p.page.evaluate(`getComputedStyle(document.querySelector('.usage-panel')).padding`), '24px');
  });

  /** The relay has another build now: its page names another main file, and the files of this one are gone */
  function publish(entry: '/' | '/m') {
    const page = readFileSync(path.join(f.dist, entry === '/' ? 'index.html' : 'mobile.html'), 'utf8').replace(/(assets\/(?:main|mobile)-)[\w-]+\.js/, '$1Newer123.js');
    f.instead.set(entry, (_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(page); });
    f.instead.set(f.fileWith('.usage-toolbar', '.css'), (_req, res) => { res.statusCode = 404; res.end(); });
  }

  test('a page that is out of date asks to be reloaded', async t => {
    const p = await open(t);
    publish('/');
    await p.page.clickEl('button[aria-label="Usage"]');
    await p.says(UPDATED);
    f.instead.clear();
    await p.page.evaluate('window.old = true');
    await p.page.clickEl('[role="alert"] button', UPDATED);
    await p.wait(async () => assert.equal(await p.page.evaluate('document.readyState === "complete" && !window.old'), true));
  });

  test('a page that was already out of date when it came back from the cache asks to be reloaded', async t => {
    const p = await open(t);
    for (const path of ['/', '/favicon-32.png']) await p.page.goto(f.origin + path, 300);
    publish('/');
    const { entries } = await p.page.s('Page.getNavigationHistory');   // the back button of the browser: a script would be cut off by it
    await p.page.s('Page.navigateToHistoryEntry', { entryId: entries.at(-2).id });
    await p.page.waitForEl(BOX);   // the old page: the main file of the new one is not there
    await p.page.clickEl('button[aria-label="Usage"]');
    await p.says(UPDATED);
  });

  test('phone: a page that is out of date asks to be reloaded; a sign-in page of a public network does not make it so', async t => {
    const p = await open(t, { mobile: true });
    publish('/m');
    const newer = f.instead.get('/m')!;
    f.instead.set('/m', (_req, res) => { res.end('<title>Sign in to Wi-Fi</title>'); });
    await p.openUsage();
    await p.says(NOT_CONNECTED);
    f.instead.set('/m', newer);
    await p.page.clickEl('[role="alert"] button', 'Retry');
    await p.says(UPDATED);
  });

  test('session tabs at the top that did not load: the notice fits into their bar', async t => {
    const strip = f.fileWith('session-tabs-dot', '.js');
    f.instead.set(strip, drop);
    const p = await open(t, { storage: { sessionTabsPosition: 'top' } });
    await p.says(NOT_CONNECTED);
    const inside = await p.page.evaluate(`(() => {
      const notice = document.querySelector('[role="alert"]'), bar = notice.parentElement.getBoundingClientRect(), text = document.createRange();
      text.selectNode(notice.firstChild);
      return [text, notice.querySelector('button')].map(part => part.getBoundingClientRect()).map(part => part.height > 0 && part.top >= bar.top && part.bottom <= bar.bottom);
    })()`);
    assert.deepEqual(inside, [true, true]);
    f.instead.clear();
    await p.page.clickEl('[role="alert"] button', 'Retry');
    await p.page.waitForEl('[role="tab"]');
  });

  test('a terminal that did not load loads when another session is opened', async t => {
    f.instead.set(f.fileWith('terminal-toolbar', '.js'), drop);
    const p = await open(t, { empty: true });
    await p.page.clickEl('.sess-name', 'notes');
    await p.says(NOT_CONNECTED);
    f.instead.clear();
    await p.page.clickEl('.sess-name', 'plans');
    await p.page.waitForEl(BOX);
  });

  describe('a project page', () => {
    before(() => {
      initFolders(f.relay.dataDir);
      assignSession('bob', 'workbox', 'site', createFolder('bob', '官网改版')!.id);
    });

    test('phone: a project page and the settings that did not load can be left, and open once the connection is back', async t => {
      t.after(() => f.instead.clear());
      const on = await pageDriver(t, browser, { origin: f.origin, token: f.relay.jwts.bob, phone: true, folder: '官网改版' });
      t.after(() => on.page.close());
      const PROJECT = 'button[aria-label="文件夹 官网改版"]', LOST = '没连上，稍后再试';
      await on.page.waitForEl(PROJECT);
      f.instead.set(/^\/assets\//, drop);
      const project = () => on.click(PROJECT, null);
      const settings = () => on.click('button[aria-label="设置"]', null);
      for (const openIt of [project, settings]) for (const leave of [() => on.click('button', '关闭'), () => on.key('Escape', 27)]) {
        await openIt();
        await on.reads('body', new RegExp(LOST));
        await leave();
        await t.waitFor(async () => assert.doesNotMatch(await on.page.evaluate('document.body.innerText') as string, new RegExp(LOST)), { timeout: 5000, interval: 40 });
      }
      f.instead.clear();
      await project();
      await on.page.waitForEl('.project-page');
    });
  });

  test('phone: a menu that has not loaded yet moves nothing on the page, and can be left', async t => {
    const sheet = f.fileWith('hare-sheet-up', '.js');
    f.instead.set(sheet, () => {});   // no answer
    const p = await open(t, { mobile: true });
    await p.page.waitForEl('.mobile-session-row');
    // a row that has not been drawn yet has an assumed height, one pixel off with some fonts
    await p.wait(async () => assert.equal(await p.page.evaluate(`[...document.querySelectorAll('.mobile-session-row > *')].every(part => part.checkVisibility({ contentVisibilityAuto: true }))`), true));
    const layout = () => p.page.evaluate(`JSON.stringify([...document.querySelectorAll('.mobile-session-row, .mobile-header-more')].map(el => { const { x, y, width, height } = el.getBoundingClientRect(); return [x, y, width, height]; }))`);
    const before = await layout();
    for (const [answer, text] of [['late', 'Loading…'], ['missing', NOT_CONNECTED]] as const) {
      if (answer === 'missing') { f.instead.set(sheet, drop); await p.page.goto(f.origin + '/m', 0); await p.page.waitForEl('.mobile-session-row'); }
      await p.page.clickEl('.mobile-header-more');
      await p.covered(text);
      assert.equal(await layout(), before);
      await p.page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Close').click()`);
      await p.gone(text);
    }
  });

  test('the parts of the session list that did not load can be left: the files of a machine, the menu of a session, the load of the machines', async t => {
    for (const [mobile, file, opener] of [[false, 'dir-row', 'Files'], [true, 'mobile.stopSessionHint', 'button[aria-label="Session actions"]'], [true, 'machine-load-row', 'button[aria-label="Machine load"]']] as const) {
      f.instead.set(f.fileWith(file, '.js'), drop);
      const p = await open(t, { mobile, empty: true });
      await p.page.waitForEl('.sess-name');
      if (mobile) await p.page.evaluate(`document.querySelector('${opener}').click(); true`);
      else await p.page.clickEl('.tab-btn', opener);
      await p.says(NOT_CONNECTED);
      await p.page.clickEl('[role="alert"] button', 'Close');
      await p.gone(NOT_CONNECTED);
      assert.equal(await p.page.evaluate(`[...document.querySelectorAll('.sess-name')].some(name => name.checkVisibility())`), true, 'back at the sessions');
      f.instead.clear();
    }
  });

  test('tablet: the page opens without the buttons of its header when they did not load or keep it waiting, and has them once they are there', async t => {
    const buttons = f.fileWith('tablet-header-docs', '.js');
    t.after(() => f.instead.clear());
    async function open(script = '') {
      f.asked.length = 0;
      const page = await browser.newPage({ width: 834, height: 1112, mobile: true, scale: 1, isolated: true, signal: t.signal });
      t.after(() => page.close());
      await page.goto(f.origin + '/favicon-32.png', 0);
      await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: f.relay.jwts.alice, 'hare:locale': 'en' })}); true`);
      await page.s('Page.addScriptToEvaluateOnNewDocument', { source: `${script}; new MutationObserver((_, observer) => {
        if (document.querySelector('.mobile-header strong')?.textContent !== 'notes') return;
        window.atOnce = !!document.querySelector('.tablet-header-docs');
        observer.disconnect();
      }).observe(document, { subtree: true, childList: true, characterData: true })` });
      await page.goto(f.origin + '/m?open=workbox%3A%3Anotes', 0);
      await t.waitFor(async () => assert.equal(await page.evaluate(`document.querySelector('.mobile-header strong')?.textContent`), 'notes'), { timeout: 10_000 });
      assert.ok(f.asked.includes(buttons), 'asked for from the start');
      return { page, shown: () => page.evaluate(`!!document.querySelector('.tablet-header-docs')`), atOnce: () => page.evaluate('atOnce') };
    }
    f.instead.set(buttons, drop);
    const without = await open();
    // the header asks for them once more; what follows from that is shown after 300 ms
    await t.waitFor(() => assert.ok(f.asked.filter(path => path === buttons).length > 1), { timeout: 10_000 });
    await sleep(600);
    assert.equal(await without.shown(), false);
    assert.equal(await without.page.evaluate(`document.querySelector('[role="alert"]')?.innerText ?? ''`), '', 'nothing to tell: the page works');

    const waiting: (() => void)[] = [];
    f.instead.set(buttons, (req, res) => { waiting.push(() => f.serve(req, res)); });
    const late = await open();
    assert.equal(await late.shown(), false);
    f.instead.clear();
    for (const answer of waiting) answer();
    await t.waitFor(async () => assert.equal(await late.shown(), true), { timeout: 10_000 });

    // a little later than the words, which every page waits for: the page waits for them, too, and has them the moment its header names the session.
    // It would not wait longer than a second; a busy machine may take longer, so here that second lasts
    const sent = new Promise<void>(done => { f.instead.set(f.fileWith('Touch and hold the box to paste', '.js'), (req, res) => { res.on('finish', done); f.serve(req, res); }); });
    f.instead.set(buttons, (req, res) => { sent.then(() => sleep(500)).then(() => f.serve(req, res)); });
    const inTime = await open('const later = setTimeout; window.setTimeout = (done, ms, ...rest) => later(done, ms === 1000 ? 30_000 : ms, ...rest)');
    assert.equal(await inTime.atOnce(), true);
  });

  test('phone: a full page opened without a connection can be closed, and opens once it is back', async t => {
    const p = await open(t, { mobile: true });
    const usage = f.fileWith('.usage-toolbar', '.css');
    f.instead.set(usage, drop);
    await p.openUsage();
    await p.says(NOT_CONNECTED);
    const heights = await p.page.evaluate(`[...document.querySelectorAll('[role="alert"] button')].map(b => b.getBoundingClientRect().height)`) as number[];
    assert.deepEqual(heights, [44, 44]);
    await p.page.clickEl('[role="alert"] button', 'Close');
    await p.gone(NOT_CONNECTED);
    f.instead.clear();
    await p.openUsage();
    await p.page.waitForEl('.usage-panel');
  });
});
