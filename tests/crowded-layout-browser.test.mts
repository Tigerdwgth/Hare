// Pages with everything on them at once: five quota accounts, long names, a lost connection.
// Checks what gets a tap and which boxes overlap, in real Chrome against a real relay with acted machines.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import { createFolder, assignSession } from '../packages/server/session-folders.mts';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { cutOff } from './helpers/cut-off.mts';
import { eventually } from './helpers/eventually.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
type Browser = Awaited<ReturnType<typeof cdp.launch>>;
type Page = Awaited<ReturnType<Browser['newPage']>>;
type Rect = { left: number; top: number; right: number; bottom: number };

const PROMPT = ['Permission needed', '', '  git push origin fix/cart-total', '', '  Do you want to proceed?',
  '> 1. Yes', '  2. Yes, and don\'t ask again for git push', '  3. No, and tell Claude what to do differently (esc)'].join('\r\n');

const LONG_MACHINE = 'gpubox-with-a-very-long-machine-name-01';
const LONG_NAME = '修复购物车合计差一分并补上三件商品的回归测试用例';
const LONG_PATH = '/srv/projects/checkout-service/packages/payments/integrations/with-a-very-long-folder-name';

describe('crowded pages', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startRelay>>, browser: Browser, folderId: string;

  before(async () => {
    relay = await taskRelay.startRelay({ users: [['alice', 'password', 'admin']], machines: ['workbox', LONG_MACHINE, 'laptop-a'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    const machine = await relay.machine('workbox', ['shop-api', 'deploy'].map(name => taskRelay.S(name, { phase: 'waiting' })),
      { capabilities: ['messaging/1', 'stats/1', 'quota/1', 'migrate/2', 'agent-model/1'] });
    for (const session of ['shop-api', 'deploy']) relay.owners.setOwner('workbox', session, 'alice');
    const second = await relay.machine(LONG_MACHINE, [taskRelay.S(LONG_NAME), taskRelay.S('nightly', { phase: 'running', cwd: LONG_PATH })]);
    for (const session of [LONG_NAME, 'nightly']) relay.owners.setOwner(LONG_MACHINE, session, 'alice');
    folderId = createFolder('alice', 'Checkout service')!.id;
    for (const [id, session] of [['workbox', 'deploy'], [LONG_MACHINE, LONG_NAME], [LONG_MACHINE, 'nightly']]) assignSession('alice', id, session, folderId);
    cleanup.defer(() => second.terminate());
    machine.on('message', (data: Buffer) => {
      const m = JSON.parse(String(data));
      if (m.type === 'pty_open' || m.type === 'pty_resize') machine.send(JSON.stringify({ type: 'pty_data', sessionId: m.sessionId, browserId: m.browserId,
        data: Buffer.from('\x1b[2J\x1b[H' + (m.sessionId === 'deploy' ? PROMPT : 'ready')).toString('base64') }));
    });
    machine.send(JSON.stringify({ type: 'account_quota', accounts: ['alice', 'bob', 'carol', 'dave', 'erin'].map(name => ({
      provider: 'claude', accountKey: name, accountLabel: `${name}.with.a.long.name@example.com`, plan: 'Max', fetchedAt: Date.now(),
      windows: [{ id: 'seven_day', minutes: 10080, label: '', remainingPercent: 60, resetsAt: Date.now() + 1e8 }],
    })) }));
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function open(pathname: string, width: number, height: number, signal: AbortSignal, storage: Record<string, string> = {}, mobile = pathname.startsWith('/m')): Promise<Page> {
    const page = await browser.newPage({ width, height, mobile, scale: 1, isolated: true, signal });
    const origin = `http://127.0.0.1:${relay.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en', ...storage })}); true`);
    await page.goto(origin + pathname, 0);
    await page.waitForEl('.quota-strip');
    return page;
  }
  /** What a tap at the centre of each button hits, for the ones it does not reach */
  const covered = (page: Page, buttons: string[]) => page.evaluate(`${JSON.stringify(buttons)}.flatMap(selector => {
    const b = [...document.querySelectorAll(selector)].find(e => e.getClientRects().length);
    if (!b) return [selector + ' is missing'];
    const r = b.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return b.contains(hit) ? [] : [selector + ' is under ' + (hit ? hit.outerHTML.slice(0, 80) : 'nothing')];
  })`) as Promise<string[]>;
  /** Every one of these buttons gets the tap at its centre, once the page has settled */
  const reachable = (t: TestContext, page: Page, buttons: string[], label?: string) =>
    t.waitFor(async () => assert.deepEqual(await covered(page, buttons), [], label), { timeout: 5000 });
  /** Where it is, once it is there: what a press opens may still have to be loaded */
  async function rect(page: Page, selector: string) {
    await page.waitForEl(selector);
    return await page.evaluate(`(() => {
      const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; })()`) as Rect;
  }
  const button = (name: string) => `button[aria-label=${JSON.stringify(name)}]`;
  /** Cuts the page off its relay: it offers to reconnect, in a banner or in the title line of a terminal, and no new connection gets through */
  async function disconnect(page: Page, offer = '.reconnect-banner button') {
    await cutOff(page, relay.relay.browsers);
    await page.waitForEl(offer);
  }

  test('phone: the quota bar has its own row, and nothing below or above it is covered', async t => {
    for (const [width, height] of [[390, 844], [320, 568], [844, 390]]) {
      const page = await open('/m', width, height, t.signal);
      const newSession = button('New folder') + ' + button';
      await page.waitForEl(newSession);
      await reachable(t, page, ['.quota-strip', newSession, button('Sessions')], `${width}px`);
      await page.clickEl('.mobile-header-more');
      await page.clickEl('[role=dialog] button', 'Usage');
      await page.waitForEl(button('Close'));
      await reachable(t, page, [button('Close')], `Usage at ${width}px`);
      await page.clickEl(button('Close'));
      await disconnect(page);
      await reachable(t, page, ['.reconnect-banner button', '.quota-strip', '.mobile-header-more'], `disconnected at ${width}px`);
      await page.close();
    }
  });

  test('phone: the icon of a hidden quota bar sits in the header without covering its buttons', async t => {
    const hidden = { accountQuotaHidden: JSON.stringify({ bar: true, accounts: [] }) };
    for (const [width, height] of [[390, 844], [844, 390]]) for (const terminal of [false, true]) {
      const page = await open(terminal ? '/m?open=workbox%3A%3Ashop-api' : '/m', width, height, t.signal, hidden);
      if (terminal) await page.waitForEl('.xterm-rows');
      const folded = terminal && width > height;
      await reachable(t, page, ['.quota-strip', ...folded ? ['.mobile-landscape-heading'] : ['.mobile-header-more', button('Sessions')]]);
      const [icon, header] = [await rect(page, '.quota-strip'), await rect(page, '.mobile-header')];
      assert.ok(icon.top >= header.top - 1 && icon.bottom <= header.bottom, JSON.stringify({ icon, header }));
      await page.close();
    }
  });

  test('tablet in split view: the quota bar keeps to one half, no button lies under it or under the border, and /clear and /compact stay in sight', async t => {
    const refs = [['workbox', 'shop-api'], [LONG_MACHINE, LONG_NAME]].map(([machineId, sessionId]) => ({ machineId, sessionId }));
    const split = {
      mobileOpenTerminals: JSON.stringify(refs), mobileActiveMachine: 'workbox', mobileActiveSession: 'shop-api',
      splitHalves: JSON.stringify({ shown: refs.map((session, i) => ({ id: 'ab'[i], session, docs: null })), active: 'a' }),
    };
    // an 11" iPad, and a real 8.8" tablet: 1680 x 2520 pixels at 420 dpi
    for (const [WIDTH, HEIGHT] of [[1210, 834], [960, 640]]) for (const hidden of [false, true]) {
      const HALF = (WIDTH - 12) / 2;
      const page = await open('/m', HEIGHT, WIDTH, t.signal, { ...split, ...hidden && { accountQuotaHidden: JSON.stringify({ bar: true, accounts: [] }) } });
      /** windowHeight: what the keyboard on the screen leaves of it */
      const sideways = (windowHeight: number) => page.s('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: windowHeight, screenWidth: WIDTH, screenHeight: HEIGHT,
        deviceScaleFactor: 1, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } });
      await sideways(HEIGHT);
      await page.waitForEl('.tablet-divider');
      const shot = async (name: string) => { if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `crowded-${name}-${WIDTH}${hidden ? '-hidden' : ''}.png`)); };
      const bar = ['.quota-strip'], heads = ['left', 'right'].flatMap(side => ['More', 'Close this side', 'Sessions', 'Docs'].map(name => `.mobile-header[data-side=${side}] ${button(name)}`));
      const inHalf = async (side: 'left' | 'right', selector: string) => {
        const { left, right } = await rect(page, selector);
        assert.ok(side === 'left' ? left >= 0 && right <= HALF : left >= WIDTH - HALF && right <= WIDTH, `${selector} on the ${side}: ${left} to ${right}`);
      };
      /** The keys with a word on them that are in the row of each half with nothing cut off */
      const slashInSight = (font = 16) => eventually(t, async () => assert.deepEqual(await page.evaluate(`['left', 'right'].map(side => {
        const row = document.querySelector('.mobile-terminal[data-side=' + side + '] .mobile-key-scroll'), { right } = row.getBoundingClientRect();
        return [...row.querySelectorAll(':scope > .mobile-key-wide')].filter(key => key.getBoundingClientRect().right <= right + .5).map(key => key.innerText);
      })`), [['/clear', '/compact'], ['/clear', '/compact']], `keys at ${WIDTH}px, font size ${font}`));
      // deploy needs the user (before() leaves it waiting) and is not on screen here: a third button next to Docs and
      // Split says so from the start, and there is room for it beside everything else
      await page.waitForEl('.tablet-header-waiting');
      await reachable(t, page, [...bar, ...heads, '.tablet-header-waiting'], 'both halves');
      await inHalf('left', '.quota-strip');
      await slashInSight();
      await shot('tablet-1');
      // Android's web view follows the font size set for the whole tablet: the words get wider, the screen does not
      for (const font of [18, 21, 25, 16]) {
        await page.s('Page.setFontSizes', { fontSizes: { standard: font } });
        await slashInSight(font);
        await shot(`tablet-1-font-${font}`);
      }
      if (!hidden) {
        await page.clickEl('.quota-strip');
        await inHalf('left', '.quota-panel');
        await page.clickEl('.quota-strip');
      }
      // the menu opens where the finger is, not at the lower edge, also after the tablet was turned; a tap beside it, in either half, only closes it
      for (const side of ['left', 'right'] as const) for (const beside of [WIDTH / 4, WIDTH * 3 / 4]) {
        const more = `.mobile-header[data-side=${side}] ${button('More')}`;
        /** Two pixels below its button, and ending where that ends */
        const hangs = (label: string) => eventually(t, async () => assert.deepEqual(await page.evaluate(`(() => {
          const [menu, key] = ['[role=dialog]', ${JSON.stringify(more)}.replace(innerWidth < innerHeight ? '[data-side=${side}]' : '', '')]
            .map(selector => [...document.querySelectorAll(selector)].find(el => el.checkVisibility())?.getBoundingClientRect());
          return menu && [Math.round(menu.top - key.bottom), Math.round(menu.right - key.right)];
        })()`), [2, 0], `${WIDTH}px, ${label}`));
        const press = async (x: number, y: number) => { for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
        const key = await rect(page, more);
        await press((key.left + key.right) / 2, (key.top + key.bottom) / 2);
        await hangs(side);
        await inHalf(side, '[role=dialog]');
        await shot(`tablet-1-more-${side}`);
        await page.s('Emulation.setDeviceMetricsOverride', { width: HEIGHT, height: WIDTH, screenWidth: HEIGHT, screenHeight: WIDTH, deviceScaleFactor: 1, mobile: true,
          screenOrientation: { type: 'portraitPrimary', angle: 0 } });   // only the half in use is drawn now, and its bar has no side
        await hangs(`${side}, upright`);
        await sideways(HEIGHT);
        await hangs(`${side}, sideways again`);
        await press(beside, HEIGHT / 2);
        await eventually(t, async () => assert.equal(await page.evaluate("document.querySelector('[role=dialog]')"), null));
      }

      // the whole height of the border takes touches a little beside its line, most of them in the middle: no button has its centre there
      await page.clickEl(`.mobile-header[data-side=right] ${button('Close this side')}`);
      await page.clickEl(button('Split view'));
      await page.waitForEl('.mobile-side[data-side=right] .mobile-session-row');
      const [from, to] = await page.evaluate(`(() => { const taken = Array.from({ length: innerWidth }, (_, x) => x).filter(x => document.elementFromPoint(x, innerHeight / 2)?.closest('.tablet-divider')); return [taken[0], taken.at(-1)]; })()`) as number[];
      assert.ok(from < WIDTH / 2 && to > WIDTH / 2, `${from} to ${to}`);
      const under = () => page.evaluate(`[...document.querySelectorAll('button, input, [data-terminal-composer], .mobile-session-row')].filter(el => el.checkVisibility() && !el.closest('.tablet-divider')).map(el => ({ el, r: el.getBoundingClientRect() }))
        .filter(({ r }) => r.x + r.width / 2 >= ${from} && r.x + r.width / 2 <= ${to}).map(({ el }) => el.outerHTML.slice(0, 90))`);
      assert.deepEqual(await under(), []);
      await shot('tablet-2-list');

      // a page over the left half: the bar goes to the right one, which has a session again
      await page.clickEl('.mobile-side[data-side=right] .sess-name', 'nightly');
      const list = '.mobile-side[data-side=left]', half = '.mobile-half[data-side=left]';
      for (const [name, open, seen, back] of [
        ['project', () => page.clickEl(`${list} [data-folder-id] button`, 'Checkout service'), `${half} .project-page`, `${half} .pp-title-side > button`],
        ['docs', async () => {
          await page.clickEl(`${list} .mobile-session-row[data-row$="nightly"] ${button('Session actions')}`);
          await page.waitForEl(`${half} [role=dialog] button`);
          await page.evaluate(`[...document.querySelectorAll('${half} [role=dialog] button')].find(b => b.innerText.startsWith('Project docs')).click()`);
        }, `${half} .session-show`, `${half} .doc-tabs-back`],
      ] as const) {
        await page.clickEl(`.mobile-header[data-side=left] ${button('Sessions')}`);
        await open();
        await page.waitForEl(seen);
        await reachable(t, page, [...bar, ...heads.slice(4), back], `${name} on the left`);
        await inHalf('right', '.quota-strip');
        assert.deepEqual(await under(), []);
        await shot(`tablet-3-${name}`);
        await page.clickEl(back);
        // the drawer is under the project page; a document has closed it
        if (name === 'project') await page.clickEl(`.mobile-header[data-side=left] ${button('Sessions')}`);
        await inHalf('left', '.quota-strip');
      }

      // typing in a terminal with the keyboard on the screen, both headers are one line high and the bar leaves its row to the terminals: on Android the
      // window gets lower, on an iPad only the part of it that is in sight
      for (const keyboard of ['the window', 'what is in sight of it']) {
        const visible = (height: number) => keyboard === 'the window' ? sideways(height)
          : page.evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, get: () => ${height} }); visualViewport.dispatchEvent(new Event('resize')); true`);
        const write = (field: string) => page.evaluate(`document.querySelector(${JSON.stringify(field)}).focus(); true`);
        await write('.mobile-terminal[data-side=right] textarea[data-terminal-composer]');
        await visible(HEIGHT - 300);
        await reachable(t, page, [...hidden ? bar : [], ...['left', 'right'].map(side => `.mobile-header[data-side=${side}] .mobile-landscape-heading`)], `folded, ${keyboard}`);
        await slashInSight();
        assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.mobile-header')].map(bar => bar.offsetHeight < 30)"), [true, true], keyboard);
        if (!hidden) assert.equal(await page.evaluate("document.querySelector('.quota-strip').checkVisibility()"), false, keyboard);
        await shot('tablet-4-folded');
        await visible(HEIGHT);
        await reachable(t, page, [...bar, ...heads], `the keyboard is away again, ${keyboard}`);
        // the search box of a list stays under the finger that has tapped it
        const search = '.mobile-side[data-side=left] [data-session-search]';
        await page.clickEl(`.mobile-header[data-side=left] ${button('Sessions')}`);
        const before = await rect(page, search);
        await write(search);
        await visible(HEIGHT - 300);
        await eventually(t, async () => assert.equal(await page.evaluate("document.documentElement.dataset.keyboard"), ''));
        assert.deepEqual(await rect(page, search), before, keyboard);
        await shot('tablet-5-search');
        await visible(HEIGHT);
        await eventually(t, async () => assert.equal(await page.evaluate("'keyboard' in document.documentElement.dataset"), false));   // before the next one comes
        await page.clickEl(`.mobile-header[data-side=left] ${button('Sessions')}`);
        await eventually(t, async () => assert.ok(!await page.evaluate(`document.querySelector('${search}')?.checkVisibility()`), 'the list is away'));
      }
      await page.close();
    }
  });

  test('large tablet: the list beside the terminal keeps its width whatever the names and paths are, and covers no button, with one and with two halves', async t => {
    const refs = [['workbox', 'shop-api'], [LONG_MACHINE, LONG_NAME]].map(([machineId, sessionId]) => ({ machineId, sessionId }));
    // two halves beside it fit from 1280 on: half a screen is then as wide as on the 8.8" tablet
    for (const [width, height, halves] of [[1376, 1032, true], [1280, 800, true], [1280, 800, false], [1024, 768, false]] as const) {
      const page = await open('/m', height, width, t.signal, { mobileOpenTerminals: JSON.stringify(refs), mobileActiveMachine: 'workbox', mobileActiveSession: 'shop-api',
        ...halves && { splitHalves: JSON.stringify({ shown: refs.map((session, i) => ({ id: 'ab'[i], session, docs: null })), active: 'a' }) } });
      await page.s('Emulation.setDeviceMetricsOverride', { width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: 1, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } });
      await page.waitForEl('.mobile-column .mobile-session-row');
      await page.waitForEl('.tablet-header-docs');
      const label = `${width}px${halves ? ', two halves' : ''}`, sides = halves ? ['[data-side=left]', '[data-side=right]'] : [''];
      await t.waitFor(async () => assert.deepEqual(await rect(page, '.mobile-column'), { left: 0, top: 0, right: 320, bottom: height }, label), { timeout: 5000 });
      assert.deepEqual(await page.evaluate("[...document.querySelectorAll('.mobile-column, .mobile-column *')].filter(el => el.checkVisibility() && el.getBoundingClientRect().right > 320.5).map(el => el.outerHTML.slice(0, 90))"), [], label);
      const heads = sides.flatMap(side => ['More', 'Sessions', 'Docs', halves ? 'Close this side' : 'Split view'].map(name => `.mobile-header${side} ${button(name)}`));
      await reachable(t, page, ['.quota-strip', ...heads, ...['New folder', 'Session actions', 'Folder actions: Checkout service'].map(name => `.mobile-column ${button(name)}`), '.mobile-column input'], label);
      const strip = await rect(page, '.quota-strip');
      assert.ok(strip.left >= 320 && strip.right <= (halves ? 320 + (width - 320 - 12) / 2 : width), `${label}: ${JSON.stringify(strip)}`);
      if (halves) await t.waitFor(async () => assert.deepEqual(await page.evaluate(`['left', 'right'].map(side => {
        const row = document.querySelector('.mobile-terminal[data-side=' + side + '] .mobile-key-scroll'), { right } = row.getBoundingClientRect();
        return [...row.querySelectorAll(':scope > .mobile-key-wide')].filter(key => key.getBoundingClientRect().right <= right + .5).map(key => key.innerText);
      })`), [['/clear', '/compact'], ['/clear', '/compact']], label), { timeout: 5000 });
      if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `crowded-column-${width}${halves ? '-halves' : ''}.png`));
      await page.clickEl('.quota-strip');
      const panel = await rect(page, '.quota-panel');
      assert.ok(panel.left >= 320 && panel.right <= width, `${label}: ${JSON.stringify(panel)}`);
      await page.close();
    }
  });

  test('tablet: in a window of 320px beside another app the header shows which session waits, and offers to reconnect in full', async t => {
    // the icon of a hidden quota bar takes the place of Docs
    for (const bar of [true, false]) {
      const page = await open('/m?open=workbox%3A%3Ashop-api', 480, 640, t.signal, { accountQuotaHidden: JSON.stringify({ bar, accounts: [] }) });
      await page.s('Emulation.setDeviceMetricsOverride', { width: 320, height: 640, screenWidth: 960, screenHeight: 640, deviceScaleFactor: 1, mobile: true });
      await page.waitForEl('.xterm-rows');
      const buttons = [button('Sessions'), '.tablet-header-waiting', bar ? '.quota-strip' : '.tablet-header-docs', button('More')];
      await reachable(t, page, buttons, `hidden bar: ${bar}`);
      await disconnect(page, '.terminal-reconnect');
      await reachable(t, page, ['.mobile-header-details .terminal-reconnect span:last-child', ...buttons], `offline, hidden bar: ${bar}`);
      // the whole text, not only its middle
      const words = await rect(page, '.mobile-header-details .terminal-reconnect span:last-child');
      for (const x of [words.left + 2, words.right - 2]) assert.equal(await page.evaluate(`!!document.elementFromPoint(${x}, ${(words.top + words.bottom) / 2}).closest('.terminal-reconnect')`), true, `${x}, hidden bar: ${bar}`);
      if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `crowded-tablet-320-offline${bar ? '-icon' : ''}.png`));
      await page.close();
    }
  });

  test('desktop: the quota bar has the top bar to itself, in a narrow window with the view buttons', async t => {
    for (const width of [600, 768, 900, 1024, 1300]) {
      const page = await open('/', width, 800, t.signal);
      await page.waitForEl('.sess-name');
      const narrow = await page.evaluate(`!!document.querySelector('button[aria-label="Open sidebar"]')`);
      const top = ['.quota-strip', ...['Docs', 'Terminal', 'Usage'].map(button), narrow ? button('Open sidebar') : 'button[title="Collapse sidebar"]'];
      await reachable(t, page, top, `${width}px`);
      for (const position of ['left', 'center', 'right']) {
        await page.evaluate(`document.querySelector('.account-quota').dataset.position = '${position}'; true`);
        await reachable(t, page, top, `${position} at ${width}px`);
        await page.clickEl('.quota-strip');
        const panel = await rect(page, '.quota-panel');
        assert.ok(panel.left >= (narrow ? 0 : 240) && panel.right <= width && panel.bottom <= 800, `panel ${position} at ${width}px: ${JSON.stringify(panel)}`);
        await page.clickEl('.quota-strip');
      }
      await disconnect(page);
      await reachable(t, page, ['.reconnect-banner button', '.reconnect-banner [role=status]', ...top], `disconnected at ${width}px`);
      await page.close();
    }
  });

  test('desktop: the buttons beside "New session" fit at every sidebar width, and Settings holds the rest', async t => {
    const shot = async (page: Page, name: string) => { if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `${name}.png`)); };
    for (const [sidebar, locale] of [['280', 'en'], ['196', 'en'], ['196', 'zh-CN'], ['collapsed', 'zh-CN']]) {
      const page = await open('/', 1280, 800, t.signal, { 'hare:locale': locale, ...sidebar === 'collapsed' ? { 'sidebar-collapsed': 'true' } : { 'sidebar-width': sidebar } });
      const gear = 'button.sidebar-btn:has([data-icon=settings])';
      await page.waitForEl(gear);
      await reachable(t, page, [gear, ...sidebar === 'collapsed' ? [] : ['.sidebar-create-actions button:first-child', '.sidebar-create-actions button:has([data-icon=folder-plus])']], `${sidebar} ${locale}`);
      if (sidebar !== 'collapsed') assert.equal(await page.evaluate(`(() => { const row = document.querySelector('.sidebar-create-actions');
        return row.scrollWidth <= row.clientWidth && row.offsetHeight < 40; })()`), true, `${sidebar} ${locale}: one row`);
      await shot(page, `sidebar-${sidebar}-${locale}`);
      await page.clickEl(gear);
      await page.waitForEl('[role=dialog] [role=tab]');
      for (let i = 1; i <= 7; i++) {
        const tab = `[role=dialog] [role=tab]:nth-of-type(${i})`;
        if (!await page.evaluate(`!!document.querySelector(${JSON.stringify(tab)})`)) break;
        await page.clickEl(tab);
        await t.waitFor(async () => assert.equal(await page.evaluate(`document.querySelectorAll('[role=dialog] section').length > 0`), true), { timeout: 5000 });
        assert.equal(await page.evaluate(`[...document.querySelectorAll('[role=dialog] section:not([hidden]) *')].every(e => e.closest('[aria-hidden]') || e.getBoundingClientRect().right <= document.querySelector('[role=dialog] section:not([hidden])').getBoundingClientRect().right + 1)`), true, `${tab} ${locale}: nothing sticks out`);
        await shot(page, `settings-${i}-${sidebar}-${locale}`);
      }
      await page.close();
    }
  });

  test('desktop page in half a tablet screen: /clear, /compact and Model are in sight, not in More', async t => {
    for (const width of [560, 600, 640, 700]) {
      const page = await open('/', width, 900, t.signal, {}, true);
      await page.goto(`http://127.0.0.1:${relay.port}/?open=workbox%3A%3Ashop-api`, 0);
      await page.waitForEl('.terminal-toolbar:enabled');
      const inRow = () => page.evaluate(`[...document.querySelectorAll('.terminal-toolbar > [role=group] button')].map(b => b.textContent)`) as Promise<string[]>;
      await t.waitFor(async () => { const keys = await inRow(); for (const key of ['/clear', '/compact', 'Esc', '^C', '⏎', '↑', '↓', ...width >= 640 ? ['Model'] : []]) assert.ok(keys.includes(key), `${width}: ${keys}`); }, { timeout: 5000 });
      assert.ok(await page.evaluate(`(e => e.scrollWidth <= e.clientWidth)(document.querySelector('.terminal-toolbar'))`), String(width));
      // Without a key of its own the choices are in More
      await page.evaluate(`document.querySelector('.terminal-toolbar [title="${width >= 640 ? 'Switch the model and the thinking effort' : 'More'}"]').click()`);
      await page.waitForEl('.model-picker');
      await page.close();
    }
  });

  test('desktop: hiding the quota bar gives its row to the terminal, and Settings brings it back', async t => {
    const page = await open('/?open=workbox%3A%3Ashop-api', 1280, 800, t.signal);
    await page.waitForEl('.xterm-rows');
    const top = async () => (await rect(page, '.xterm-rows')).top;
    const before = await top();
    await page.clickEl('.quota-strip');
    await page.clickEl('.quota-panel button', 'Hide bar');
    await t.waitFor(async () => assert.ok(before - await top() >= 40), { timeout: 5000 });
    assert.equal(await page.evaluate(`document.querySelector('.dashboard-topbar')`), null);
    await page.clickEl('button.sidebar-btn[aria-label="Settings"]');
    await page.waitForEl('[role=dialog] [role=tab]');
    await page.clickEl('[role=dialog] [role=tab]', 'Appearance');
    await page.clickEl('[data-setting=quota-bar] [data-value=true]');
    await page.waitForEl('.quota-strip');
    assert.equal(await top(), before);
    await page.close();
  });

  test('phone: the terminal keeps five lines, and nothing below it covers it', async t => {
    for (const [width, height] of [[390, 480], [320, 568], [390, 330], [844, 390]]) {
      const page = await open('/m?open=workbox%3A%3Adeploy', width, height, t.signal);
      const parts = ['.mobile-terminal-screen .xterm-screen', '.mobile-terminal-composer', '.terminal-permission-answers', '.mobile-terminal-keys'];
      await page.waitForEl('.terminal-permission-answers.numbered');
      const layout = async () => {
        const [screen, composer, answers, keys] = await Promise.all(parts.map(selector => rect(page, selector)));
        const label = `${width}x${height} ${JSON.stringify({ screen, composer, answers, keys })}`;
        const boxes = { screen, composer, answers, keys };
        for (const [a, first] of Object.entries(boxes)) for (const [b, second] of Object.entries(boxes)) if (a < b) {
          assert.ok(first.right <= second.left || second.right <= first.left || first.bottom <= second.top + 1 || second.bottom <= first.top + 1, `${a} overlaps ${b}: ${label}`);
        }
        assert.ok(keys.bottom <= height, label);
        assert.ok(await page.evaluate(`document.querySelectorAll('.xterm-rows > div').length`) >= 5, label);
        assert.match(await page.evaluate(`document.querySelector('.xterm-rows').innerText`), /1\. Yes/);
      };
      await t.waitFor(layout, { timeout: 5000 });
      await page.close();
    }
  });

  test('desktop: a folder row shows its whole name, and its buttons stand where the light was', async t => {
    for (const width of ['240', '200']) {
      const page = await open('/', 1300, 900, t.signal, { 'sidebar-width': width });
      const row = '.folder-row', name = row + ' .folder-name';
      await page.waitForEl(name);
      await page.waitForEl(row + ' .folder-status');
      assert.equal(await page.evaluate(`(() => { const e = document.querySelector('${name}'); return e.scrollWidth <= e.clientWidth; })()`), true, `${width}px: the name is cut`);
      const height = await page.evaluate(`document.querySelector('${row}').offsetHeight`);
      const { left, top, right } = await rect(page, row);
      await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: (left + right) / 2, y: top + 12 });
      const actions = row + ' .folder-actions button';
      assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('${actions}')].map(b => b.getAttribute('aria-label'))`),
        ['New session here', 'Project panel', 'New subfolder'], 'in the order of the Tab key');
      await reachable(t, page, [1, 2, 3].map(n => `${actions}:nth-child(${n})`));
      assert.equal(await page.evaluate(`document.querySelector('${row}').offsetHeight`), height);
      const [status, over] = [await rect(page, row + ' .folder-status'), await rect(page, row + ' .folder-actions')];
      assert.ok(over.left <= status.left && over.right >= status.right, `the buttons cover half of the light: ${JSON.stringify({ over, status })}`);
      const outside = await page.evaluate(`[...document.querySelectorAll('.sess-machine')].filter(e => {
        const row = e.closest('.sess-item').getBoundingClientRect(), r = e.getBoundingClientRect();
        return r.right > row.right || getComputedStyle(e).textOverflow !== 'ellipsis'; }).map(e => e.textContent)`);
      assert.deepEqual(outside, [], 'machine names stay inside their row');
      await page.close();
    }
  });

  /** Moves the real pointer onto the middle of an element, or a point of it counted from its left edge */
  async function point(page: Page, selector: string, fromLeft?: number) {
    const { left, top, right, bottom } = await rect(page, selector);
    const at = { x: fromLeft === undefined ? (left + right) / 2 : left + fromLeft, y: (top + bottom) / 2 };
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    return at;
  }
  const click = async (page: Page, at: { x: number; y: number }, clickCount = 1) => {
    for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount });
  };
  const GIT = { root: '/w/shop', repoRoot: '/w/shop', repoName: 'shop', head: 'c09a5e8', linked: false, worktree: null };
  const worktree = (name: string) => ({ ...GIT, root: `/w/.worktrees/${name}`, branch: `feature/${name}-for-the-checkout-page`, linked: true, worktree: name });
  const tenMinutesAgo = Date.now() - 600_000;   // the same for all: a millisecond more would change their order
  const finished = (name: string, timestamp: number, extra: object = {}) => taskRelay.S(name, { createdAt: 1000, mtime: tenMinutesAgo, statusHook: { hookEvent: 'Stop', timestamp }, ...extra });
  async function finishedSessions(t: TestContext) {
    const laptop = await relay.machine('laptop-a', [
      finished('newest', 5000), finished('middle', 4000), finished('oldest', 3000), finished(LONG_NAME, 2900),
      finished('cart', 2500, { git: worktree('cart'), cwd: '/w/.worktrees/cart' }), finished('coupons', 2400, { git: worktree('coupons'), cwd: '/w/.worktrees/coupons' }),
    ]);
    t.after(() => laptop.terminate());
    for (const name of ['newest', 'middle', 'oldest', LONG_NAME, 'cart', 'coupons']) relay.owners.setOwner('laptop-a', name, 'alice');
  }
  const needsYou = (page: Page) => page.evaluate(`[...document.querySelectorAll('.needs-you .sess-item')].map(e => e.dataset.sessionKey.split('::')[1])`) as Promise<string[]>;

  test('desktop: a double click on a finished session opens that one and leaves the next one unread', async t => {
    await finishedSessions(t);
    const page = await open('/', 1440, 900, t.signal), row = '.needs-you [data-session-key$="::newest"]';
    await page.waitForEl('.needs-you [data-session-key$="::cart"]');
    await t.waitFor(async () => assert.ok((await needsYou(page)).includes('coupons')), { timeout: 5000 });
    const before = await needsYou(page);
    // The end of the row, where the button that closes the session appears once it is open
    for (const [name, fromLeft] of [['newest', 40], ['middle', 180]] as const) {
      const at = await point(page, `.needs-you [data-session-key$="::${name}"]`, fromLeft);
      await click(page, at);
      await new Promise(resolve => setTimeout(resolve, 180));
      await click(page, at, 2);
      await t.waitFor(async () => assert.equal(await page.evaluate(`document.querySelector('[data-terminal-heading] strong')?.textContent`), name), { timeout: 5000 });
      assert.deepEqual(await needsYou(page), before, 'nothing moves while the pointer is in the list');
    }
    const unread = () => (relay.relay as unknown as { _notifier: { project(...of: unknown[]): { completionUnread: boolean } } })._notifier;
    await t.waitFor(() => assert.deepEqual(['newest', 'middle', 'oldest'].map(name => unread().project('laptop-a', name, 'alice', null).completionUnread), [false, false, true]), { timeout: 5000 });
    assert.equal(await page.evaluate(`document.querySelector('${row} .sess-name').getAttribute('aria-current')`), null);
    assert.equal(await page.evaluate(`document.querySelector('.needs-you [aria-current]').closest('.sess-item').dataset.sessionKey`), 'laptop-a::middle');
    await point(page, '[data-terminal-heading]');
    await t.waitFor(async () => assert.deepEqual(await needsYou(page), before.filter(name => name !== 'newest' && name !== 'middle')), { timeout: 5000 });
    await page.close();
  });

  test('desktop: a session that needs you takes one line, and names of repositories stay readable', async t => {
    await finishedSessions(t);
    t.after(() => relay.request('PATCH', '/api/profile', { token: relay.jwts.alice, body: { language: 'en' } }));
    for (const language of ['zh-CN', 'en']) for (const width of ['240', '196']) {
      await relay.request('PATCH', '/api/profile', { token: relay.jwts.alice, body: { language } });
      const page = await open('/', 1440, 900, t.signal, { 'sidebar-width': width, 'hare:locale': language });
      for (const name of ['deploy', 'shop-api', 'cart']) await page.waitForEl(`.needs-you [data-session-key$="::${name}"]`);
      const label = `${language} at ${width}px`;
      const rows = await page.evaluate(`[...document.querySelectorAll('.needs-you .sess-item')].map(e => {
        const name = e.querySelector('.sess-name'), wait = e.querySelector('.sess-status-text'), right = e.getBoundingClientRect().right;
        return { key: e.dataset.sessionKey, height: e.offsetHeight, name: name.clientWidth, cut: [...name.firstElementChild.children].slice(0, 2).some(part => part.scrollWidth > part.clientWidth), wait: wait?.clientWidth, waitText: wait?.scrollWidth,
          out: [...e.querySelectorAll('span, button')].filter(x => !x.closest('.sess-tools') && x.getBoundingClientRect().right > right + 1).length }; })`) as
        { key: string; height: number; name: number; cut: boolean; wait?: number; waitText?: number; out: number }[];
      for (const name of ['deploy', 'shop-api', LONG_NAME, 'cart', 'oldest']) assert.ok(rows.some(row => row.key.endsWith(`::${name}`)), `${label}: ${name}`);
      assert.deepEqual(rows.filter(row => row.height > 32 || row.out), [], label);
      assert.deepEqual(rows.filter(row => row.cut).map(row => row.key.split('::')[1]), [LONG_NAME], `${label}: names that are cut`);
      assert.deepEqual(rows.filter(row => row.name < 100 && row.cut), [], label);
      assert.deepEqual(rows.filter(row => row.wait !== undefined && (row.wait < 45 || language === 'zh-CN' && row.wait < row.waitText!)), [], `${label}: what it waits for`);
      assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.sess-mark')].map(e => [e.textContent, e.scrollWidth > e.clientWidth])`), [['laptop-a', false]], `${label}: the machine of the second session of that name`);
      // Rows far down the list are not drawn yet: they take the same height, or the list moves as they are
      assert.deepEqual(await page.evaluate(`(e => { const undrawn = e.cloneNode(true); undrawn.style.contentVisibility = 'hidden'; e.after(undrawn);
        const heights = [e, undrawn].map(row => row.getBoundingClientRect().height); undrawn.remove(); return Math.abs(heights[0] - heights[1]) < 1 || heights; })(document.querySelector('.needs-you .sess-item'))`), true, `${label}: a row that is not drawn`);
      const views = await page.evaluate(`(() => { const all = [...document.querySelectorAll('.view-switcher .view-pill')]; return {
        height: document.querySelector('.view-switcher').offsetHeight, icons: all.filter(e => e.querySelector('svg').getClientRects().length).length, names: all.filter(e => e.querySelector('span').getClientRects().length).length }; })()`);
      if (width === '196') assert.deepEqual(views, { height: 28, icons: 4, names: 0 }, label);
      else assert.deepEqual(views, { height: language === 'en' ? 58 : 28, icons: 0, names: 4 }, label);
      if (width === '240') {
        assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.unfiled-list .sess-git-repo')].map(e => [e.textContent, e.scrollWidth > e.clientWidth])`), [['shop', false], ['shop', false]], label);
        assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.unfiled-list .sess-git-worktree-name')].map(e => [e.textContent, e.scrollWidth > e.clientWidth])`), [['cart', false], ['coupons', false]], label);
      }
      if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `needs-you-${language}-${width}.png`));
      await page.close();
    }
  });

  const TWINS = ['checkout-rounding-and-regression-tests', 'checkout-rounding-second-attempt'];
  let turn = 5000;
  /** Two finished sessions of one title on one machine; `moving`: both are about to move to another */
  async function twins(t: TestContext, moving: boolean) {
    const title = 'Fix the rounding of the cart total in checkout', conversation = (i: number) => `1111111${i}-1111-4111-8111-111111111111`;
    const laptop = await relay.machine('laptop-a', TWINS.map((name, i) => finished(name, turn++, { mtime: Date.now(), title, titleSource: 'auto', agentTitle: title, conversationId: conversation(i) })), { capabilities: ['messaging/1', 'stats/1', 'titles/1', 'migrate/2'] });
    t.after(() => laptop.terminate());
    for (const name of TWINS) relay.owners.setOwner('laptop-a', name, 'alice');
    if (!moving) return;
    const alice = await relay.browser('alice');
    for (const name of TWINS) {
      const planned = await alice.req('migrate_plan', { machineId: 'laptop-a', sessionId: name, to: 'workbox' }, ['migration', 'migration_error']);
      assert.equal(planned.type, 'migration', JSON.stringify(planned));
      t.after(() => alice.req('migrate_cancel', { migrationId: planned.migration.id }, ['migration', 'migration_error']));
    }
  }

  const BADGE = '.sess-migration-badge';
  const neededRow = (name: string) => `.needs-you [data-session-key$="::${name}"]`;
  async function openTwins(t: TestContext, width: string, { tablet = false, moving = false } = {}) {
    await twins(t, moving);
    const page = await open('/', tablet ? 1024 : 1440, tablet ? 768 : 900, t.signal, { 'sidebar-width': width }, tablet);
    for (const name of TWINS) await page.waitForEl(neededRow(name) + (moving ? ` ${BADGE}` : ''));
    return page;
  }

  for (const width of ['240', '196']) test(`desktop: two sessions of one title are told apart at ${width}px`, async t => {
    const page = await openTwins(t, width);
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `twins-${width}.png`));
    const names = await page.evaluate(`${JSON.stringify(TWINS)}.map(id => { const name = document.querySelector('.needs-you [data-session-key$="::' + id + '"] .sess-name'), mark = name.querySelector('.sess-mark');
      return { start: name.firstElementChild.firstElementChild.clientWidth, mark: mark.textContent, seen: mark.clientWidth, out: Math.max(0, Math.round(mark.getBoundingClientRect().right - name.getBoundingClientRect().right)) }; })`) as { start: number; mark: string; seen: number; out: number }[];
    assert.deepEqual(names.filter(name => name.start < 20 || name.seen < 25 || name.out), [], 'the start of the title, the mark');
    assert.deepEqual(names.map(name => name.mark), ['and-regression-tests', 'second-attempt']);
    await page.close();
  });

  for (const width of ['240', '196']) test(`desktop: the badge of a row gets the click, open or not, at ${width}px`, async t => {
    const page = await openTwins(t, width, { moving: true }), row = neededRow(TWINS[0]);
    /** The badge stands still when the pointer comes, and is what a click there hits */
    const badgeGetsTheClick = async () => {
      await point(page, '.needs-you h3');
      const before = await rect(page, `${row} ${BADGE}`), at = await point(page, `${row} ${BADGE}`);
      await t.waitFor(async () => assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('${row} .sess-tools')).pointerEvents`), 'auto'), { timeout: 3000 });
      assert.ok(Math.abs((await rect(page, `${row} ${BADGE}`)).left - before.left) < 1);
      assert.ok(await page.evaluate(`document.elementFromPoint(${at.x}, ${at.y}).closest('${BADGE}') !== null`));
    };
    await badgeGetsTheClick();
    // The badge makes room for the button that closes: the second press of a double click there does not open the migration
    const { left } = await rect(page, `${row} ${BADGE}`), { top, bottom } = await rect(page, row), end = { x: left - 8, y: (top + bottom) / 2 };
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end });
    await click(page, end);
    await page.waitForEl(`${row} button[title^="Close"]`);
    assert.ok(await page.evaluate(`document.elementFromPoint(${end.x}, ${end.y}).closest('${BADGE}') !== null`));
    await click(page, end, 2);
    await badgeGetsTheClick();
    assert.equal(await page.evaluate(`document.querySelector('[data-terminal-heading] strong').checkVisibility()`), true, 'the terminal is still shown, not the migration');
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `twins-open-${width}.png`));
    await click(page, await point(page, `${row} ${BADGE}`));
    await page.waitForEl('[role=dialog] .migrate-state');
    await page.close();
  });

  for (const width of ['240', '196']) test(`tablet: a row that needs you shows its name, and each button gets the tap, at ${width}px`, async t => {
    const page = await openTwins(t, width, { tablet: true });
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `twins-tablet-${width}.png`));
    const rows = await page.evaluate(`${JSON.stringify([...TWINS, 'shop-api'])}.map(id => { const row = document.querySelector('.needs-you [data-session-key$="::' + id + '"]'), [start, , mark] = row.querySelector('.sess-name').firstElementChild.children;
      const starts = e => { const letter = document.createRange(); letter.setStart(e.firstChild, 0); letter.setEnd(e.firstChild, 1); return letter.getBoundingClientRect().width <= e.clientWidth; };
      return { id, height: row.offsetHeight, start: starts(start), whole: start.scrollWidth <= start.clientWidth, mark: !mark || starts(mark), low: [...row.querySelectorAll('button')].filter(b => b.offsetHeight < 44 || b.offsetWidth < 28).map(b => b.className) }; })`) as
      { id: string; height: number; start: boolean; whole: boolean; mark: boolean; low: string[] }[];
    assert.deepEqual(rows.filter(row => row.height > 48 || row.low.length || !row.start || !row.mark), [], 'one line, and at least the first letter of the title and of the mark');
    assert.equal(rows.find(row => row.id === 'shop-api')!.whole, true, 'a short name is whole');
    await reachable(t, page, [...TWINS, 'shop-api'].flatMap(name => ['.sess-name', '.sess-more'].map(part => `${neededRow(name)} ${part}`)));
    await page.close();
  });

  test('desktop: a row that was opened leaves the list after a choice in its menu, once the pointer is in the terminal', async t => {
    await finishedSessions(t);
    const page = await open('/', 1440, 900, t.signal, { 'sidebar-width': '240' }), row = neededRow('newest');
    await page.waitForEl(neededRow('coupons'));
    await click(page, await point(page, row, 80));
    const at = await point(page, row, 200);
    await t.waitFor(async () => assert.equal(await page.evaluate(`document.querySelector('[data-terminal-heading] strong')?.textContent`), 'newest'), { timeout: 5000 });
    for (const type of ['mousePressed', 'mouseReleased']) await page.s('Input.dispatchMouseEvent', { type, ...at, button: 'right', clickCount: 1 });
    await page.waitForEl('[role=menu] [role^=menuitem]');
    const item = await page.evaluate(`(() => { const e = [...document.querySelectorAll('[role=menu] [role^=menuitem]')].find(e => e.textContent === 'Copy address'), r = e.getBoundingClientRect(); return { x: r.right - 12, y: r.y + r.height / 2 }; })()`) as { x: number; y: number };
    assert.ok(item.x > 260, 'that part of the menu lies over the terminal');
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...item });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.ok((await needsYou(page)).includes('newest'), 'the menu belongs to the list');
    await click(page, item);
    await t.waitFor(async () => assert.equal(await page.evaluate(`document.querySelector('[role=menu]')`), null), { timeout: 3000 });
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', x: item.x + 40, y: item.y });
    await t.waitFor(async () => assert.ok(!(await needsYou(page)).includes('newest')), { timeout: 3000 });
    await page.close();
  });

  test('phone: forms keep the margin of the list, and actions show their whole name', async t => {
    const page = await open('/m', 320, 568, t.signal);
    const newSession = button('New folder') + ' + button';
    await page.waitForEl(newSession);
    await page.clickEl(newSession);
    const [field, search] = [await rect(page, 'form input[name=cwd]'), await rect(page, 'input[type=search]')];
    assert.deepEqual([field.left, field.right], [search.left, search.right]);
    await page.clickEl(newSession);
    await page.waitForEl(button('Session actions'));
    await page.evaluate(`document.querySelector(${JSON.stringify(button('Session actions'))}).click(); true`);
    await page.waitForEl('[role=dialog] button');
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('[role=dialog] button > span:not([data-menu-icon]):not([title])')]
      .filter(e => e.scrollWidth > e.clientWidth).map(e => e.textContent)`), []);
    await page.close();
  });

  /** The parts of a page whose text is cut off or sticks out of its box */
  const cut = (page: Page, selector: string) => page.evaluate(`[...document.querySelectorAll(${JSON.stringify(selector)})]
    .filter(e => e.scrollWidth > e.clientWidth || e.scrollHeight > e.clientHeight + 1).map(e => e.textContent || e.placeholder)`) as Promise<string[]>;
  const focused = (page: Page) => page.evaluate(`document.activeElement.textContent || document.activeElement.tagName`) as Promise<string>;
  /** One key press as a keyboard sends it */
  async function press(page: Page, key: string) {
    for (const type of ['keyDown', 'keyUp']) await page.s('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: { Escape: 27, Enter: 13 }[key] });
  }

  test('desktop: Escape in a dialog or a field gives the focus back to what opened it', async t => {
    const page = await open('/', 1300, 900, t.signal);
    await page.waitForEl('.sess-name');
    await page.evaluate(`(() => { const b = document.querySelector('.sidebar-btn[aria-label="Settings"]'); b.focus(); b.click(); return true; })()`);
    await page.waitForEl('[role=dialog] [role=tab]');
    await press(page, 'Escape');
    await t.waitFor(async () => assert.equal(await page.evaluate('document.activeElement.ariaLabel'), 'Settings'), { timeout: 3000 });
    for (const key of ['Escape', 'Enter']) {
      const row = '[data-session-key*="shop-api"]';
      await page.evaluate(`document.querySelector('${row}').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 90, clientY: 200 })); true`);
      await page.waitForEl('[role=menuitem]');
      await page.clickEl('[role=menuitem]', 'Rename');
      await page.waitForEl(row + ' input');
      await press(page, key);
      await t.waitFor(async () => assert.match(await focused(page), /shop-api/), { timeout: 3000 });
    }
    await page.close();
  });

  test('desktop: a long to-do is shown whole, and the start page does not move while it loads', async t => {
    const todo = 'Compare the totals of the old and the new checkout for three discounts at once and write down where they differ';
    const folder = await fetch(`http://127.0.0.1:${relay.port}/api/project-folders/${folderId}/items`, { method: 'POST',
      headers: { Authorization: `Bearer ${relay.jwts.alice}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ collection: 'todos', action: 'add', text: todo }) });
    assert.equal(folder.status, 200);
    const page = await open('/', 900, 800, t.signal);
    // Where the text in the middle of the start page is in every frame, from the first one it is drawn in
    await page.s('Page.addScriptToEvaluateOnNewDocument', { source: `window.tops = new Set(); (function look() {
      const text = document.body && document.evaluate("//div[text()='Select or start a session']", document.body, null, 9).singleNodeValue;
      if (text) tops.add(Math.round(text.getBoundingClientRect().top));
      requestAnimationFrame(look);
    })()` });
    await page.goto(`http://127.0.0.1:${relay.port}/`, 0);
    await page.waitForEl('.sess-name');
    await eventually(t, async () => assert.ok(await page.evaluate('tops.size') > 0));
    assert.equal(await page.evaluate('tops.size'), 1, 'the text moves while the page loads');
    await page.clickEl('.folder-name');
    await page.waitForEl('.project-todo-edit');
    assert.deepEqual(await cut(page, '.project-todo-edit'), []);
    await page.close();
  });

  test('desktop: names of the accent colours stay in their cells, and the credit of the pixel view is not covered', async t => {
    const page = await open('/', 900, 800, t.signal);
    await page.clickEl(button('Settings'));
    await page.waitForEl('[role=tab]');
    await page.clickEl('[role=tab]', 'Appearance');
    await page.waitForEl('[data-accent]');
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('[data-accent]')].filter(e => e.scrollWidth > e.clientWidth).map(e => e.innerText)`), []);
    await press(page, 'Escape');
    await page.clickEl(button('Pixel'));
    await page.waitForEl('a[href*="pixel-agents"]');
    await page.waitForEl('.pixel-town-scope canvas');
    const [credit, toolbar] = await page.evaluate(`(() => {
      const box = e => { const { left, top, right, bottom } = e.getBoundingClientRect(); return { left, top, right, bottom }; };
      return [box(document.querySelector('a[href*="pixel-agents"]').parentElement), box([...document.querySelectorAll('.pixel-town-scope button')].find(b => b.textContent === 'Settings').parentElement)]; })()`) as Rect[];
    assert.ok(toolbar.bottom <= credit.top, JSON.stringify({ credit, toolbar }));
    await page.close();
  });

  test('phone: usage and the input show their texts whole at 320px', async t => {
    const page = await open('/m', 320, 568, t.signal);
    await page.clickEl('.mobile-header-more');
    await page.clickEl('[role=dialog] button', 'Usage');
    await page.waitForEl('.usage-panel header button');
    assert.deepEqual(await cut(page, '.usage-panel header button'), []);
    await page.close();
    const terminal = await open('/m?open=workbox%3A%3Ashop-api', 320, 568, t.signal);
    await terminal.waitForEl('[data-terminal-composer]');
    assert.deepEqual(await cut(terminal, '[data-terminal-composer]'), []);
    await disconnect(terminal, '.terminal-reconnect');
    await reachable(t, terminal, ['.mobile-header-details .terminal-reconnect', '.mobile-header-details .terminal-reconnect span:last-child', button('Sessions'), '.mobile-header-more'], 'disconnected with a terminal');
    await terminal.evaluate(`document.querySelector('[data-terminal-composer]').focus()`);
    await terminal.s('Input.insertText', { text: 'make test' });
    await terminal.clickEl('.mobile-send');
    await terminal.waitForEl('[data-composer-notice]');
    assert.deepEqual(await cut(terminal, '[data-composer-notice]'), []);
    await terminal.close();
  });

  test('session names: whole when the row has room, otherwise only the start gives way', async t => {
    const short = ['a', 'ab', 'test', '测试', '测试用例', 'ios-app', 'api-测试', 'fix-WWWWWWWW'];
    // Long enough to be cut in any font: without a Chinese font each character is only about 10px wide
    const long = ['long-session-name-for-the-checkout-page-and-its-regression-tests', '把结算页面的合计金额重新核对一遍并且补上回归测试'.repeat(2)];
    const laptop = await relay.machine('laptop-a', [...short, ...long].map(name => taskRelay.S(name)));
    t.after(() => laptop.terminate());
    const inner = createFolder('alice', 'Payments', folderId)!.id;
    for (const name of [...short, ...long]) relay.owners.setOwner('laptop-a', name, 'alice');
    for (const name of long) assignSession('alice', 'laptop-a', name, inner);
    for (const [pathname, width] of [['/m', 390], ['/m', 320], ['/', 1300]] as const) {
      const page = await open(pathname, width, 844, t.signal, { 'sidebar-width': '200' });
      const names = () => page.evaluate(`[...document.querySelectorAll('.sess-name')].map(e => {
        const [head, tail] = e.firstElementChild.children;
        return { name: e.textContent, head: head.scrollWidth > head.clientWidth, tail: tail.scrollWidth > tail.clientWidth,
          start: head.clientWidth, over: tail.getBoundingClientRect().right > e.getBoundingClientRect().right + 1 }; })`) as Promise<{ name: string; head: boolean; tail: boolean; start: number; over: boolean }[]>;
      await t.waitFor(async () => {
        const shown = (await names()).map(row => row.name);
        assert.deepEqual([...short, ...long, LONG_NAME].filter(name => !shown.includes(name)), []);
      }, { timeout: 10_000 });
      const rows = await names(), of = (list: string[]) => rows.filter(row => list.includes(row.name));
      assert.deepEqual(of(short).filter(row => row.head || row.tail || row.over), [], `${pathname} at ${width}px`);
      assert.deepEqual(of(long).filter(row => !row.head || row.tail || row.over || row.start < 20), [], `${pathname} at ${width}px`);
      await page.close();
    }
  });
});
