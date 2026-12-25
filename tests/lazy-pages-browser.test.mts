// Pages that load when they are opened, while their files cannot be fetched: nobody is shut in behind the notice, half a sentence
// in the input box stays, and once the connection is back the page opens as it should. Real relay, real build, real Chrome.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BOX = 'textarea[data-terminal-composer]';
const NOT_CONNECTED = 'Not connected. Try again shortly', UPDATED = 'Page updated, click to reload';

describe('pages that load when they are opened', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>;
  let machine: Awaited<ReturnType<typeof relay.machine>>;
  let assets: string;
  /** What happens to requests for these paths instead of an answer from the relay */
  const instead = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>();
  const drop = (req: IncomingMessage) => { req.socket.destroy(); };

  before(async () => {
    relay = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
    cleanup.defer(() => relay.stop());
    assets = path.join(await serveFrontend(relay.server, relay.dataDir), 'assets');
    const [serve] = relay.server.listeners('request') as RequestListener[];
    relay.server.removeListener('request', serve);
    relay.server.on('request', (req, res) => (instead.get(req.url!) ?? serve)(req, res));
    machine = await relay.machine('workbox', [taskRelay.S('notes', { agent: 'claude', conversationId: 'conversation-1' })], { capabilities: ['migrate/2'] });
    relay.owners.setOwner('workbox', 'notes', 'alice');
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  /** The path of the one built file that contains this text. */
  function fileWith(text: string, extension: string) {
    const files = readdirSync(assets).filter(file => file.endsWith(extension) && readFileSync(path.join(assets, file), 'utf8').includes(text));
    assert.equal(files.length, 1, `files with ${text}: ${files}`);
    return `/assets/${files[0]}`;
  }

  async function open(t: TestContext, { mobile = false } = {}) {
    t.after(() => instead.clear());
    const page = await browser.newPage({ width: mobile ? 390 : 1300, height: 844, mobile, scale: 1, isolated: true, signal: t.signal });
    t.after(() => page.close());
    const origin = `http://127.0.0.1:${relay.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en' })}); true`);
    await page.goto(origin + (mobile ? '/m' : '/?open=workbox%3A%3Anotes'), 0);
    if (!mobile) {
      await page.waitForEl(BOX);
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
      openSettings: () => page.clickEl('button[aria-label="Settings"]'),
    };
  }

  test('settings opened without a connection can be closed, and open once it is back', async t => {
    const settings = fileWith('settings.tabAccount', '.js');
    instead.set(settings, drop);   // from the start: the idle page fetches this file ahead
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
    instead.clear();
    await p.page.clickEl('[role="alert"] button', 'Retry');
    await p.page.waitForEl('[role="dialog"][aria-label="Settings"] #profile-nickname');
    await p.press('Escape');
    await p.openSettings();
    await p.page.waitForEl('[role="dialog"][aria-label="Settings"] #profile-nickname');
    assert.equal(await p.box(), 'half a sentence');
  });

  test('Escape leaves the migration dialog that did not load, and the program in the terminal does not get it', async t => {
    instead.set(fileWith('migrate-candidate', '.js'), drop);
    const p = await open(t);
    await p.page.waitForEl('button[aria-label="Migrate session"]');
    await p.page.evaluate(`document.querySelector('.xterm-helper-textarea').focus()`);
    await p.page.clickEl('button[aria-label="Migrate session"]');
    await p.says(NOT_CONNECTED);
    await p.press('Escape');
    await p.gone(NOT_CONNECTED);
    assert.deepEqual(machine.msgs.filter(m => m.type === 'pty_input' || m.type === 'terminal_input'), []);
  });

  test('settings that take long to load can be left', async t => {
    const waiting: (() => void)[] = [];
    const settings = fileWith('settings.tabAccount', '.js');
    instead.set(settings, (_req, res) => { waiting.push(() => { res.setHeader('Content-Type', 'text/javascript'); res.end(readFileSync(path.join(assets, path.basename(settings)))); }); });
    const p = await open(t);
    await p.openSettings();
    await p.covered('Loading…');
    await p.press('Escape');
    await p.gone('Loading…');
    assert.equal(await p.box(), 'half a sentence');
    for (const answer of waiting) answer();
    await p.openSettings();
    await p.page.waitForEl('[role="dialog"][aria-label="Settings"] #profile-nickname');
  });

  test('a page whose style sheet was missed has it when it opens the next time', async t => {
    const p = await open(t);
    instead.set(fileWith('.usage-toolbar', '.css'), drop);
    await p.page.clickEl('button[aria-label="Usage"]');
    await p.says(NOT_CONNECTED);
    instead.clear();
    await p.page.clickEl('[role="alert"] button', 'Retry');
    await p.page.waitForEl('.usage-panel');
    assert.equal(await p.page.evaluate(`getComputedStyle(document.querySelector('.usage-panel')).padding`), '24px');
  });

  test('a page that is really out of date asks to be reloaded', async t => {
    const p = await open(t);
    await p.wait(async () => assert.ok(await p.page.evaluate(`performance.getEntriesByName(location.origin + '/api/build').length`)));
    instead.set('/api/build', (_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end('{"buildId":"newer"}'); });
    instead.set(fileWith('.usage-toolbar', '.css'), (_req, res) => { res.statusCode = 404; res.end(); });
    await p.page.clickEl('button[aria-label="Usage"]');
    await p.says(UPDATED);
    await p.page.evaluate('window.old = true');
    await p.page.clickEl('[role="alert"] button', UPDATED);
    await p.wait(async () => assert.equal(await p.page.evaluate('document.readyState === "complete" && !window.old'), true));
  });

  test('phone: a menu that has not loaded yet moves nothing on the page, and can be left', async t => {
    const sheet = fileWith('hare-sheet-up', '.js');
    instead.set(sheet, () => {});   // no answer
    const p = await open(t, { mobile: true });
    await p.page.waitForEl('.mobile-session-row');
    const layout = () => p.page.evaluate(`JSON.stringify([...document.querySelectorAll('.mobile-session-row, .mobile-header-more')].map(el => { const { x, y, width, height } = el.getBoundingClientRect(); return [x, y, width, height]; }))`);
    const before = await layout();
    for (const [answer, text] of [['late', 'Loading…'], ['missing', NOT_CONNECTED]] as const) {
      if (answer === 'missing') { instead.set(sheet, drop); await p.page.goto(`http://127.0.0.1:${relay.port}/m`, 0); await p.page.waitForEl('.mobile-session-row'); }
      await p.page.clickEl('.mobile-header-more');
      await p.covered(text);
      assert.equal(await layout(), before);
      await p.page.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent === 'Close').click()`);
      await p.gone(text);
    }
  });

  test('phone: a full page opened without a connection can be closed, and opens once it is back', async t => {
    const p = await open(t, { mobile: true });
    const usage = fileWith('.usage-toolbar', '.css');
    instead.set(usage, drop);
    const openUsage = async () => {
      await p.page.waitForEl('.mobile-header-more');
      await p.page.clickEl('.mobile-header-more');
      await p.wait(() => p.page.clickEl('[role="dialog"] button', 'Usage'));
    };
    await openUsage();
    await p.says(NOT_CONNECTED);
    const heights = await p.page.evaluate(`[...document.querySelectorAll('[role="alert"] button')].map(b => b.getBoundingClientRect().height)`) as number[];
    assert.deepEqual(heights, [44, 44]);
    await p.page.clickEl('[role="alert"] button', 'Close');
    await p.gone(NOT_CONNECTED);
    instead.clear();
    await openUsage();
    await p.page.waitForEl('.usage-panel');
  });
});
