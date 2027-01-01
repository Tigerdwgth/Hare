// The phone page keeps its place: the session list, its drawer, and the keyboard.
// Real relay, real build, real Chrome; only the keyboard is played, by making the window as low as it would.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, beforeEach, describe, test, type TestContext } from 'node:test';
import { createFolder, deleteFolder } from '../packages/server/session-folders.mts';
import taskRelay from '../packages/server/tests/helpers/test-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const MANY = Array.from({ length: 40 }, (_, i) => taskRelay.S(`job${i}`, { cwd: `/work/job${i}`, createdAt: 1000 + i }));
const LIST = `[...document.querySelectorAll('.mobile-session-list')].at(-1)`;
/** The part of the list that scrolls */
const BOX = `[...${LIST}.children].find(e => getComputedStyle(e).overflowY === 'auto')`;
const FRAMES = '(async () => { for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame); })()';

describe('the phone page keeps its place', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let h: Awaited<ReturnType<typeof taskRelay.startRelay>>, browser: Awaited<ReturnType<typeof cdp.launch>>;
  let machine: Awaited<ReturnType<typeof h.machine>>;

  before(async () => {
    h = await taskRelay.startRelay({ users: [['alice', 'password']], machines: ['workbox'] });
    cleanup.defer(() => h.stop());
    await serveFrontend(h.server, h.dataDir);
    for (const { sessionId } of MANY) h.owners.setOwner('workbox', sessionId, 'alice');
    machine = await h.machine('workbox', MANY);
    browser = await cdp.launch();
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());
  beforeEach(() => machine.sessions(MANY));

  async function open(t: TestContext, height = 844) {
    const page = await browser.newPage({ width: 390, height, mobile: true, scale: 1, isolated: true, signal: t.signal });
    const origin = `http://127.0.0.1:${h.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: h.jwts.alice, 'hare:locale': 'en' })}); true`);
    await page.goto(origin + '/m', 0);
    await page.waitForEl('.mobile-session-row');
    const eventually = (check: () => Promise<void>) => t.waitFor(check, { timeout: 8000, interval: 50 });
    return {
      page, eventually,
      async keyboard(up: boolean) {
        await page.setViewport(390, up ? height - 300 : height);
        await page.evaluate(FRAMES);   // the page hears of it with the next frame
      },
      row: (name: string) => page.evaluate(`[...${LIST}.querySelectorAll('.mobile-session-row')].find(e => e.querySelector('.sess-name').textContent === ${JSON.stringify(name)}).click()`),
      /** The first row in sight and how much of it is above the edge */
      place: () => page.evaluate(`(() => {
        const box = ${BOX}, top = box.getBoundingClientRect().top;
        const row = [...box.querySelectorAll('.mobile-session-row')].find(e => e.getBoundingClientRect().bottom > top);
        return [row.querySelector('.sess-name').textContent, Math.round(top - row.getBoundingClientRect().top)];
      })()`) as Promise<[string, number]>,
      scroll: (to: number) => page.evaluate(`${BOX}.scrollTop = ${to}; ${FRAMES}`),
      drawer: () => page.clickEl('button[aria-label="Sessions"]'),
    };
  }
  const near = ([row, above]: [string, number], [wasRow, wasAbove]: [string, number]) => {
    assert.equal(row, wasRow);
    assert.ok(Math.abs(above - wasAbove) <= 1, `${row}: ${wasAbove} px above the edge before, ${above} now`);
  };

  // Safari keeps no place of its own when something is put above it
  for (const anchor of ['auto', 'none']) test(`New: the form comes into sight, and closing it leads back (overflow-anchor: ${anchor})`, async t => {
    const p = await open(t);
    await p.page.evaluate(`${BOX}.style.overflowAnchor = '${anchor}'`);
    await p.scroll(1005);
    const before = await p.place();
    assert.notEqual(before[0], 'job39');
    await p.page.clickEl('.mobile-session-list button', 'New');
    await p.page.waitForEl('.mobile-session-list form, .mobile-session-list select');
    const form = await p.page.evaluate(`(() => { const r = ${BOX}.querySelector('form, select').getBoundingClientRect(); return [r.top, r.bottom]; })()`) as number[];
    assert.ok(form[0] >= 48 && form[0] < 400, `the form starts at ${form[0]}`);
    await p.page.clickEl('.mobile-session-list button', 'Hide');
    await p.eventually(async () => near(await p.place(), before));
    await p.page.close();
  });

  for (const anchor of ['auto', 'none']) test(`the drawer opens again where it was closed, among rows of many heights (overflow-anchor: ${anchor})`, async t => {
    // A long branch and a work tree take a second line
    const git = { root: '/work/tree', repoRoot: '/work/shop', repoName: 'shop', branch: 'feature/a-branch-with-a-name-that-is-rather-long', head: 'c09a5e8', linked: true, worktree: 'checkout-flow' };
    await machine.sessions(MANY.map((s, i) => i % 3 ? s : { ...s, git }));
    const p = await open(t);
    await p.page.evaluate(`document.head.append(Object.assign(document.createElement('style'), { textContent: '* { overflow-anchor: ${anchor} !important }' }))`);
    await p.row('job39');
    await p.page.waitForEl('.mobile-terminal-screen');
    for (const to of [900, 1900]) {
      await p.drawer();
      for (let y = 0; y <= to; y += 100) await p.scroll(y);
      const before = await p.place();
      await p.drawer();
      await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('.mobile-session-list')`), false));
      await p.drawer();
      await p.page.evaluate(FRAMES);
      near(await p.place(), before);
      await p.drawer();
    }
    await p.page.close();
  });

  test('on a large tablet the list beside the terminal keeps its place while it is put away, and while it steps aside for two halves', async t => {
    const p = await open(t), { page } = p;
    await page.s('Emulation.setDeviceMetricsOverride', { width: 1210, height: 834, screenWidth: 1210, screenHeight: 834, deviceScaleFactor: 1, mobile: true, screenOrientation: { type: 'landscapePrimary', angle: 90 } });
    await page.waitForEl('.mobile-column .mobile-session-row');
    await p.row('job39');
    await page.waitForEl('.mobile-terminal-screen');
    for (let y = 0; y <= 900; y += 100) await p.scroll(y);
    const put = await p.place();
    assert.notEqual(put[0], 'job39');
    await p.drawer();
    await p.eventually(async () => assert.equal(await page.evaluate(`!!document.querySelector('.mobile-session-list')`), false));
    await p.drawer();
    await page.waitForEl('.mobile-column .mobile-session-row');
    await page.evaluate(FRAMES);
    near(await p.place(), put);
    for (let y = 900; y <= 1600; y += 100) await p.scroll(y);
    const aside = await p.place();
    assert.notEqual(aside[0], put[0]);
    await page.clickEl('button[aria-label="Split view"]');
    await page.waitForEl('.mobile-side .mobile-session-list');
    await page.clickEl('.mobile-header[data-side=right] button[aria-label="Close this side"]');
    await p.eventually(async () => assert.equal(await page.evaluate(`document.querySelectorAll('.mobile-session-list').length`), 1));
    await page.evaluate(FRAMES);
    near(await p.place(), aside);
    await page.close();
  });

  test('the drawer opens at the top once another session needs the user', async t => {
    const p = await open(t);
    await p.row('job39');
    await p.page.waitForEl('.mobile-terminal-screen');
    await p.drawer();
    await p.scroll(1500);
    await p.drawer();
    const told = new Promise<void>(resolve => {
      p.page.on('Network.webSocketFrameReceived', ({ response }: { response: { payloadData: string } }) => { if (/"phase":"waiting"/.test(response.payloadData)) resolve(); });
    });
    await machine.sessions(MANY.map(s => s.sessionId === 'job7' ? { ...s, phase: 'waiting' } : s));
    await told;
    await p.page.evaluate(FRAMES);
    await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('.mobile-session-list')`), false));
    await p.drawer();
    await p.eventually(async () => assert.equal(await p.page.evaluate(`${LIST}.querySelector('.needs-you .sess-name')?.textContent`), 'job7'));
    assert.equal(await p.page.evaluate(`${BOX}.scrollTop`), 0);
    await p.page.close();
  });

  test('after the keyboard is closed no field of the page keeps the focus', async t => {
    const p = await open(t);
    const focus = () => p.page.evaluate('document.activeElement.tagName');
    await p.page.evaluate(`document.querySelector('.mobile-session-list input[type=search]').focus()`);
    await p.keyboard(true);
    assert.equal(await focus(), 'INPUT');
    await p.keyboard(false);
    await p.eventually(async () => assert.equal(await focus(), 'BODY'));
    await p.page.close();
  });

  test('typing a search shows its first results, wherever the list stood; clearing it leads back', async t => {
    const folder = createFolder('alice', 'job archive')!.id;
    t.after(() => { deleteFolder('alice', folder); });
    const p = await open(t);
    const field = `${LIST}.querySelector('input[type=search]')`;
    const type = async (text: string) => {
      await p.page.evaluate(`${field}.focus(); ${field}.select()`);
      if (text) await p.page.s('Input.insertText', { text });
      else for (const type of ['keyDown', 'keyUp']) await p.page.s('Input.dispatchKeyEvent', { type, key: 'Backspace', windowsVirtualKeyCode: 8 });
      await p.page.evaluate(FRAMES);
    };
    const resultsAtTop = async () => {
      const [first, box, scrolled] = await p.page.evaluate(`[${BOX}.querySelector('button, .mobile-session-row').getBoundingClientRect().top, ${BOX}.getBoundingClientRect().top, ${BOX}.scrollTop]`) as number[];
      assert.ok(scrolled === 0 && first >= box, `the results start at ${first}, the list at ${box}, scrolled by ${scrolled}`);
    };
    const searches = async () => {
      const before = await p.place();
      await type('job');
      await resultsAtTop();
      await p.scroll(700);
      await type('job1');
      await resultsAtTop();
      await type('');
      near(await p.place(), before);
    };
    for (let y = 0; y <= 1200; y += 100) await p.scroll(y);
    await searches();
    // A folder among the results still leads to its place in the list
    await type('archive');
    await p.page.evaluate(`[...document.querySelectorAll('.mobile-session-list button')].find(b => b.textContent.includes('job archive')).click()`);
    await p.page.evaluate(FRAMES);
    assert.ok(await p.page.evaluate(`(() => { const { top, bottom } = document.querySelector('[data-folder-id="${folder}"]').getBoundingClientRect(); return top >= 0 && bottom <= 844; })()`));

    await p.row('job39');
    await p.page.waitForEl('.mobile-terminal-screen');
    await p.drawer();
    for (let y = 0; y <= 1500; y += 100) await p.scroll(y);
    await p.drawer();
    await p.drawer();
    await p.page.evaluate(FRAMES);
    await searches();
    await p.page.close();
  });

  test('what the page has to say appears under the header and stacks downwards, away from the keys', async t => {
    const p = await open(t);
    await p.row('job39');
    await p.page.waitForEl('.mobile-terminal-keys');
    // The machine refuses two new names, each for a reason of its own
    for (const [name, wanted, error] of [['job38', 'job37', 'There is a session of this name'], ['job36', 'job35', 'The program has ended']]) {
      await p.drawer();
      await p.page.evaluate(`[...${LIST}.querySelectorAll('.mobile-session-row')].find(e => e.textContent.includes('${name}')).querySelector('[aria-label="Session actions"]').click()`);
      await p.eventually(() => p.page.evaluate(`[...document.querySelectorAll('.hare-sheet-up button')].find(b => b.textContent.startsWith('Rename')).click()`));
      await p.page.waitForEl('.hare-sheet-up input');
      await p.page.evaluate(`document.querySelector('.hare-sheet-up input').select()`);
      await p.page.s('Input.insertText', { text: wanted });
      await p.page.clickEl('.hare-sheet-up button', 'OK');
      await p.eventually(async () => assert.ok(machine.msgs.some(m => m.type === 'rename_session' && m.sessionId === name)));
      machine.send(JSON.stringify({ type: 'rename_error', sessionId: name, error }));
      await p.eventually(async () => assert.equal(await p.page.evaluate(`!!document.querySelector('.hare-sheet-up')`), false));
      await p.drawer();
    }
    const notices = `[...document.querySelectorAll('.mobile-heads ~ div')].find(e => e.offsetHeight === 0 && e.querySelector('[role=status]')).children`;
    await p.eventually(async () => assert.equal(await p.page.evaluate(`${notices}.length`), 2));
    const [header, first, second] = await p.page.evaluate(`[document.querySelector('.mobile-header'), ...${notices}].map(e => { const { top, bottom, left, right } = e.getBoundingClientRect(); return { top, bottom, left, right }; })`) as { top: number; bottom: number; left: number; right: number }[];
    assert.equal(first.top, header.bottom + 8);
    assert.equal(second.top, first.bottom + 8);
    for (const notice of [first, second]) assert.ok(notice.left >= 14 && notice.right <= 376, JSON.stringify(notice));
    await p.page.close();
  });
});
