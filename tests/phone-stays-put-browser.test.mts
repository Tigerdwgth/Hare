// The phone page keeps its place: the session list, its drawer, the terminal under a question, and the keyboard.
// Real relay, real build, real Chrome; only the keyboard is played, by making the window as low as it would.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, beforeEach, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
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
  let h: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>, browser: Awaited<ReturnType<typeof cdp.launch>>;
  let machine: Awaited<ReturnType<typeof h.machine>>;

  before(async () => {
    h = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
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

  const ask = async (from: string, question: string) => {
    const answer = await machine.call(from, 'agent_ask', { question, options: ['On the home page', 'In the docs', 'In both places'] });
    assert.ok(answer.result, JSON.stringify(answer));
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

  test('a question of another session leaves the terminal its height; while an answer is written it has the height above the keyboard', async t => {
    const p = await open(t);
    await p.row('job39');
    await p.page.waitForEl('.mobile-terminal-screen .xterm-screen');
    const height = () => p.page.evaluate(`document.querySelector('.mobile-terminal-screen').offsetHeight`);
    const full = await height();
    await ask('job3', `Where does the part about deploying go? ${'It needs one more entry in the navigation. '.repeat(8)}`);
    await p.page.waitForEl('.mobile-question-count');
    assert.equal(await height(), full);
    assert.equal(await p.page.evaluate(`document.querySelector('.mobile-question-count').ariaLabel`), '1 new question waiting for you');

    await p.page.clickEl('.mobile-question-count');
    await p.page.waitForEl('[data-question-dock] input');
    assert.equal(await p.page.evaluate(`document.querySelector('.mobile-question-count').ariaLabel`), '1 question waiting for you');
    assert.ok(await p.page.evaluate(`document.querySelector('[data-question-dock]').offsetHeight <= 0.42 * innerHeight`));
    await p.page.evaluate(`document.querySelector('[data-question-dock] input').focus({ preventScroll: true })`);
    await p.keyboard(true);
    await p.eventually(async () => {
      const [field, dock] = await p.page.evaluate(`['[data-question-dock] input', '[data-question-dock]'].map(s => { const { top, bottom } = document.querySelector(s).getBoundingClientRect(); return { top, bottom }; })`) as { top: number; bottom: number }[];
      assert.ok(field.top >= dock.top && field.bottom <= dock.bottom && field.bottom <= 544, JSON.stringify([field, dock]));
    });
    await p.keyboard(false);
    await p.eventually(async () => assert.equal(await p.page.evaluate('document.activeElement.tagName'), 'BODY'));

    await p.page.clickEl('.mobile-question-count');
    await p.eventually(async () => assert.equal(await height(), full));
    await ask('job39', 'Shall I run the tests again?');
    await p.page.waitForEl('[data-question-dock]');
    assert.deepEqual(await p.page.evaluate(`[document.querySelectorAll('[data-question-dock] input').length, document.querySelector('[data-question-dock]').innerText.includes('run the tests again')]`), [1, true]);
    await p.page.close();
  });

  test('a tap on a choice of the next question counts while an answer to the first is being written', async t => {
    for (const name of ['job10', 'job11']) await ask(name, `Where does the part of ${name} go?`);
    const p = await open(t), dock = '[data-question-dock]';
    const count = () => p.page.evaluate(`document.querySelectorAll('${dock} input').length`);
    await p.eventually(async () => assert.ok(await count() >= 2));
    const before = await count();
    await p.page.evaluate(`document.querySelector('${dock} input').focus()`);
    await p.keyboard(true);
    await p.page.evaluate(`document.querySelector('${dock}').scrollTop = 0; ${FRAMES}`);
    await new Promise(resolve => setTimeout(resolve, 600));   // a card that has just moved takes no tap
    const choice = await p.page.evaluate(`(() => {
      const { top, bottom } = document.querySelector('${dock}').getBoundingClientRect();
      const low = [...document.querySelectorAll('${dock} button')].filter(b => /^(On|In) /.test(b.textContent)).filter(b => b.getBoundingClientRect().bottom < bottom).at(-1);
      const { x, y, width, height } = low.getBoundingClientRect();
      return { x: x + width / 2, y: y + height / 2, foldedAway: y > top + 0.42 * innerHeight };
    })()`) as { x: number; y: number; foldedAway: boolean };
    assert.ok(choice.foldedAway, 'the area shows this choice only while an answer is being written');
    await p.page.s('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: choice.x, y: choice.y }] });
    await p.page.s('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await p.eventually(async () => assert.equal(await count(), before - 1));
    await p.page.close();
  });

  test('what the page has to say appears under the header and stacks downwards, away from the keys', async t => {
    const p = await open(t);
    await p.row('job39');
    await p.page.waitForEl('.mobile-terminal-keys');
    // A session that ended while the list still showed it: its question names it
    await machine.call('job5', 'agent_ask', { question: 'Which port?', options: ['3000', '3100'] });
    await p.eventually(async () => assert.match(await p.page.evaluate(`document.querySelector('.mobile-question-count')?.ariaLabel ?? ''`), /new/));
    await machine.sessions(MANY.filter(s => s.sessionId !== 'job5'));
    await p.page.clickEl('.mobile-question-count');
    const asker = `[...document.querySelectorAll('[data-question-dock] button')].find(b => b.textContent.includes('job5'))`;
    await p.eventually(async () => assert.ok(await p.page.evaluate(`!!${asker}`)));
    await p.page.evaluate(`${asker}.click(); true`);
    // The second one comes from the machine: a name that is taken
    await p.drawer();
    await p.page.evaluate(`[...${LIST}.querySelectorAll('.mobile-session-row')].find(e => e.textContent.includes('job38')).querySelector('[aria-label="Session actions"]').click()`);
    await p.eventually(() => p.page.evaluate(`[...document.querySelectorAll('.hare-sheet-up button')].find(b => b.textContent.startsWith('Rename')).click()`));
    await p.page.waitForEl('.hare-sheet-up input');
    await p.page.evaluate(`document.querySelector('.hare-sheet-up input').select()`);
    await p.page.s('Input.insertText', { text: 'job37' });
    await p.page.clickEl('.hare-sheet-up button', 'OK');
    await p.eventually(async () => assert.ok(machine.msgs.some(m => m.type === 'rename_session')));
    machine.send(JSON.stringify({ type: 'rename_error', sessionId: 'job38', error: 'There is a session of this name' }));
    const notices = `[...document.querySelector('.mobile-header').parentElement.children].find(e => e.offsetHeight === 0 && e.querySelector('[role=status]')).children`;
    await p.eventually(async () => assert.equal(await p.page.evaluate(`${notices}.length`), 2));
    const [header, first, second] = await p.page.evaluate(`[document.querySelector('.mobile-header'), ...${notices}].map(e => { const { top, bottom, left, right } = e.getBoundingClientRect(); return { top, bottom, left, right }; })`) as { top: number; bottom: number; left: number; right: number }[];
    assert.equal(first.top, header.bottom + 8);
    assert.equal(second.top, first.bottom + 8);
    for (const notice of [first, second]) assert.ok(notice.left >= 14 && notice.right <= 376, JSON.stringify(notice));
    assert.ok(await p.page.evaluate(`!!document.querySelector('[data-question-dock]')`), 'the question stays');
    await p.page.close();
  });
});
