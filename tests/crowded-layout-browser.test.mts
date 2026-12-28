// Pages with everything on them at once: five quota accounts, open questions, long names, a lost connection.
// Checks what gets a tap and which boxes overlap, in real Chrome against a real relay with acted machines.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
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

describe('crowded pages', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>, browser: Browser, folderId: string;

  before(async () => {
    relay = await taskRelay.startTaskRelay({ users: [['alice', 'password', 'admin']], machines: ['workbox', LONG_MACHINE, 'laptop-a'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    const machine = await relay.machine('workbox', [taskRelay.S('shop-api'), taskRelay.S('deploy', { phase: 'waiting' })],
      { capabilities: ['messaging/1', 'tasks/1', 'stats/1', 'quota/1'] });
    for (const session of ['shop-api', 'deploy']) relay.owners.setOwner('workbox', session, 'alice');
    const second = await relay.machine(LONG_MACHINE, [taskRelay.S(LONG_NAME), taskRelay.S('nightly', { phase: 'running' })]);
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
    second.call('nightly', 'agent_send', { to: [{ machineId: 'workbox', sessionId: 'shop-api' }], text: 'The preview is up' }).catch(() => {});
    machine.call('shop-api', 'agent_ask', { question: 'Which branch should the pull request target? '.repeat(6), options: ['main', 'develop'], timeoutMs: 600_000 }).catch(() => {});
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
      const newSession = button('New folder') + ' + button', messages = 'button[aria-label^="Messages"]';
      await page.waitForEl(newSession);
      await reachable(t, page, ['.quota-strip', messages, newSession, button('Sessions'), '[data-question-dock] button'], `${width}px`);
      await page.clickEl(messages);
      await page.waitForEl(button('Close messages'));
      await reachable(t, page, [button('Close messages')], `Messages at ${width}px`);
      await page.clickEl(button('Close messages'));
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
      await reachable(t, page, ['.quota-strip', '.mobile-question-count', ...folded ? ['.mobile-landscape-heading'] : ['.mobile-header-more', button('Sessions')]]);
      const [icon, header] = [await rect(page, '.quota-strip'), await rect(page, '.mobile-header')];
      assert.ok(icon.top >= header.top - 1 && icon.bottom <= header.bottom, JSON.stringify({ icon, header }));
      await page.close();
    }
  });

  test('desktop: the quota bar has the top bar to itself, in a narrow window with the view buttons', async t => {
    for (const width of [600, 768, 900, 1024, 1300]) {
      const page = await open('/', width, 800, t.signal);
      await page.waitForEl('[data-question-dock] button');
      const narrow = await page.evaluate(`!!document.querySelector('button[aria-label="Open sidebar"]')`);
      const top = ['.quota-strip', ...['Docs', 'Terminal', 'Usage', 'Tasks'].map(button), narrow ? button('Open sidebar') : 'button[title="Collapse sidebar"]'];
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
      const gear = 'button.sidebar-btn:has([data-icon=settings])', mail = 'button.sidebar-btn:has([data-icon=mail])';
      await page.waitForEl(mail);
      await reachable(t, page, [gear, mail, ...sidebar === 'collapsed' ? [] : ['.sidebar-create-actions button:first-child', '.sidebar-create-actions button:has([data-icon=folder-plus])']], `${sidebar} ${locale}`);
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

  test('phone: a question gives way before the terminal, and the input never covers either', async t => {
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
      if (width === '196') assert.deepEqual(views, { height: 28, icons: 5, names: 0 }, label);
      else assert.deepEqual(views, { height: language === 'en' ? 58 : 28, icons: 0, names: 5 }, label);
      if (width === '240') {
        assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.unfiled-list .sess-git-repo')].map(e => [e.textContent, e.scrollWidth > e.clientWidth])`), [['shop', false], ['shop', false]], label);
        assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('.unfiled-list .sess-git-worktree-name')].map(e => [e.textContent, e.scrollWidth > e.clientWidth])`), [['cart', false], ['coupons', false]], label);
      }
      if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `needs-you-${language}-${width}.png`));
      await page.close();
    }
  });

  const card = '[data-question-dock] [role=group]';
  /** A click within half a second of a question coming or going does not count */
  const settled = () => new Promise(resolve => setTimeout(resolve, 550));
  /** A session that asks; `answers` lists the questions that were answered, in that order */
  async function asking(t: TestContext) {
    const laptop = await relay.machine('laptop-a', [taskRelay.S('release', { phase: 'running' })]);
    const { questions } = (relay.relay as unknown as { _agents: { questions: { idsForSession(...of: string[]): string[]; onSessionGone(machine: string, session: string, ids: string[]): void } } })._agents;
    t.after(() => {
      questions.onSessionGone('laptop-a', 'release', questions.idsForSession('laptop-a', 'release'));
      laptop.terminate();
    });
    relay.owners.setOwner('laptop-a', 'release', 'alice');
    const answers: string[] = [];
    const ask = (question: string, options = ['yes', 'no']) => laptop.call('release', 'agent_ask', { question, options, timeoutMs: 600_000 })
      .then(() => { answers.push(question); }, () => {});
    return { ask, answers };
  }

  test('desktop: a question takes two lines, a folded one stays folded, and a double click answers only one', async t => {
    const { ask, answers } = await asking(t);
    ask('Ship the release today?');
    const page = await open('/?open=laptop-a%3A%3Arelease', 1440, 900, t.signal);
    const questions = () => page.evaluate(`[...document.querySelectorAll('${card} [data-question]')].map(e => e.textContent.slice(0, 20))`) as Promise<string[]>;
    const heights = () => page.evaluate(`[document.querySelector('[data-question-dock]'), ...document.querySelectorAll('${card}')].map(e => e.offsetHeight)`) as Promise<number[]>;
    await t.waitFor(async () => assert.deepEqual(await questions(), ['Which branch should ', 'Ship the release tod']), { timeout: 5000 });
    // The question of the fixture is long: two lines of it until it is clicked
    assert.deepEqual(await page.evaluate(`[...document.querySelectorAll('${card} [data-question]')].map(e => e.clientHeight)`), [40, 20]);
    const short = await heights();
    assert.ok(short[1] <= 82 && short[0] <= short[1] + 9, `the bar is ${short}`);
    assert.deepEqual(await page.evaluate(`[...new Set([...document.querySelectorAll('${card} button')].map(e => e.offsetHeight))]`), [28]);
    await settled();
    await click(page, await point(page, `${card} [data-question]`));
    await t.waitFor(async () => assert.ok(await page.evaluate(`(e => e.clientHeight > 40 && e.scrollHeight <= e.clientHeight)(document.querySelector('${card} [data-question]'))`)), { timeout: 3000 });
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, 'questions.png'));

    await click(page, await point(page, button('Fold the questions')));
    await t.waitFor(async () => assert.deepEqual(await questions(), []), { timeout: 3000 });
    ask('Tag it as well?');
    await t.waitFor(async () => assert.deepEqual(await questions(), ['Tag it as well?']), { timeout: 5000 });
    await new Promise(resolve => setTimeout(resolve, 550));
    await page.clickEl('[data-question-dock] > button', '2 questions waiting for you');
    await t.waitFor(async () => assert.equal((await questions()).length, 3), { timeout: 3000 });

    await new Promise(resolve => setTimeout(resolve, 550));
    const yes = await page.evaluate(`(() => { const b = [...document.querySelector('${card}').querySelectorAll('button')].find(b => b.textContent === 'yes'), r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`) as { x: number; y: number };
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...yes });
    await click(page, yes);
    await t.waitFor(async () => assert.equal((await questions()).length, 2), { timeout: 3000 });
    await click(page, yes, 2);
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.deepEqual(answers, ['Tag it as well?']);
    assert.deepEqual(await questions(), ['Ship the release tod', 'Which branch should ']);
    await page.close();
  });

  for (const width of [1440, 1000]) test(`desktop: a double click or a drag in an opened question at ${width}px selects text and answers nothing`, async t => {
    const { ask, answers } = await asking(t);
    const page = await open('/?open=laptop-a%3A%3Arelease', width, 900, t.signal), mine = `${card}[aria-label*="release"]`;
    ask('Delete the old database now, or keep it until the report is written? '.repeat(6).trim(), ['Keep it for now', 'Delete it now']);
    await page.waitForEl(mine);
    await settled();
    // Where the second option stands while the question is folded, there is text of it once it is open
    const option = await point(page, `${mine} button:not([title]) + button`);
    await click(page, await point(page, `${mine} [data-question]`));
    const height = () => page.evaluate(`document.querySelector('${mine} [data-question]').clientHeight`) as Promise<number>;
    await t.waitFor(async () => assert.ok(await height() > 60), { timeout: 3000 });
    const opened = await height(), selected = () => page.evaluate('String(getSelection()).trim()') as Promise<string>;
    await settled();
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...option });
    await click(page, option);
    await new Promise(resolve => setTimeout(resolve, 150));
    await click(page, option, 2);
    await settled();
    assert.deepEqual(answers, []);
    assert.equal(await height(), opened);
    assert.match(await selected(), /^\w+$/);

    const { left, top } = await rect(page, `${mine} [data-question]`);
    const drag = (type: string, x: number, buttons: number) => page.s('Input.dispatchMouseEvent', { type, x: left + x, y: top + 14, button: 'left', buttons, clickCount: 1 });
    await drag('mousePressed', 2, 1);
    for (const x of [40, 90, 140]) await drag('mouseMoved', x, 1);
    await drag('mouseReleased', 140, 0);
    assert.match(await selected(), /^Delete the old/);
    assert.equal(await height(), opened);
    await page.close();
  });

  for (const width of [1440, 1000]) test(`desktop: at ${width}px a new question comes last and moves nothing of the others`, async t => {
    const { ask, answers } = await asking(t);
    const page = await open('/?open=laptop-a%3A%3Arelease', width, 900, t.signal);
    ask('Tag the release?', ['Yes, tag it and push the tag to the public repository', 'No, wait until the notes are written']);
    await page.waitForEl(`${card}:nth-child(2)`);
    const places = () => page.evaluate(`[...document.querySelectorAll('${card}:nth-child(-n+2) button')].map(e => { const r = e.getBoundingClientRect(); return [e.textContent, r.x, r.y, r.width]; })`);
    const before = await places(), yes = await point(page, `${card}:nth-child(2) button:not([title])`);
    ask('Delete the old database?', ['Yes, delete it', 'No, keep it']);
    await page.waitForEl(`${card}:nth-child(3)`);
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `questions-three-${width}.png`));
    assert.deepEqual(await places(), before);
    await settled();
    await click(page, yes);
    await t.waitFor(() => assert.deepEqual(answers, ['Tag the release?']), { timeout: 3000 });
    await page.close();
  });

  const TWINS = ['checkout-rounding-and-regression-tests', 'checkout-rounding-second-attempt'];
  let turn = 5000;
  /** Two finished sessions of one title on one machine, both with a task and an unread message */
  async function twins(t: TestContext) {
    const title = 'Fix the rounding of the cart total in checkout';
    const laptop = await relay.machine('laptop-a', TWINS.map(name => finished(name, turn++, { mtime: Date.now(), title, titleSource: 'auto', agentTitle: title })), { capabilities: ['messaging/1', 'tasks/1', 'titles/1'] });
    const tasks: [string, string][] = [];
    t.after(async () => {
      for (const [name, id] of tasks) await laptop.call(name, 'agent_task_update', { id, status: 'done' });
      laptop.terminate();
    });
    for (const name of TWINS) {
      relay.owners.setOwner('laptop-a', name, 'alice');
      const { result } = await laptop.call(name, 'agent_task_create', { title: 'Round the total' }) as { result: { task: { id: string } } };
      await laptop.call(name, 'agent_task_claim', { id: result.task.id });
      tasks.push([name, result.task.id]);
      laptop.call(TWINS.find(other => other !== name)!, 'agent_send', { to: [{ machineId: 'laptop-a', sessionId: name }], text: 'The preview is up' }).catch(() => {});
    }
  }

  const neededRow = (name: string) => `.needs-you [data-session-key$="::${name}"]`;
  async function openTwins(t: TestContext, width: string, tablet = false) {
    await twins(t);
    const page = await open('/', tablet ? 1024 : 1440, tablet ? 768 : 900, t.signal, { 'sidebar-width': width }, tablet);
    for (const name of TWINS) for (const badge of ['.sess-task-badge', '.sess-msg-badge']) await page.waitForEl(`${neededRow(name)} ${badge}`);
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

  for (const width of ['240', '196']) test(`desktop: the badges of a row get the click, open or not, at ${width}px`, async t => {
    const page = await openTwins(t, width), row = neededRow(TWINS[0]), waiting = neededRow('shop-api');
    /** Every badge stands still when the pointer comes, and is what a click there hits */
    const badgesGetTheClick = async (row: string, badges = ['.sess-task-badge', '.sess-msg-badge']) => {
      for (const badge of badges) {
        await point(page, '.needs-you h3');
        const before = await rect(page, `${row} ${badge}`), at = await point(page, `${row} ${badge}`);
        await t.waitFor(async () => assert.equal(await page.evaluate(`getComputedStyle(document.querySelector('${row} .sess-tools')).pointerEvents`), 'auto'), { timeout: 3000 });
        assert.ok(Math.abs((await rect(page, `${row} ${badge}`)).left - before.left) < 1);
        assert.equal(await page.evaluate(`document.elementFromPoint(${at.x}, ${at.y}).closest('button').className`), badge.slice(1));
      }
    };
    await badgesGetTheClick(row);
    await badgesGetTheClick(waiting, ['.sess-msg-badge']);
    await click(page, await point(page, waiting, 40));
    await page.waitForEl(`${waiting} button[title^="Close"]`);
    await badgesGetTheClick(waiting, ['.sess-msg-badge']);
    // The badges make room for the button that closes: the second press of a double click there does not open the task
    const { left } = await rect(page, `${row} .sess-task-badge`), { top, bottom } = await rect(page, row), end = { x: left - 8, y: (top + bottom) / 2 };
    await page.s('Input.dispatchMouseEvent', { type: 'mouseMoved', ...end });
    await click(page, end);
    await page.waitForEl(`${row} button[title^="Close"]`);
    assert.equal(await page.evaluate(`document.elementFromPoint(${end.x}, ${end.y}).closest('button').className`), 'sess-task-badge');
    await click(page, end, 2);
    await badgesGetTheClick(row);
    assert.equal(await page.evaluate(`document.querySelector('[data-terminal-heading] strong').checkVisibility()`), true, 'the terminal is still shown, not the task');
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `twins-open-${width}.png`));
    await click(page, await point(page, `${row} .sess-msg-badge`));
    await page.waitForEl('[role=dialog][aria-label="Session messages"]');
    await page.waitForEl(`${row} button[title^="Close"]`);
    await page.close();
  });

  for (const width of ['240', '196']) test(`tablet: a row with badges shows its name, and each button gets the tap, at ${width}px`, async t => {
    const page = await openTwins(t, width, true);
    if (process.env.SHOTS) await page.shot(path.join(process.env.SHOTS, `twins-tablet-${width}.png`));
    const rows = await page.evaluate(`${JSON.stringify([...TWINS, 'shop-api'])}.map(id => { const row = document.querySelector('.needs-you [data-session-key$="::' + id + '"]'), [start, , mark] = row.querySelector('.sess-name').firstElementChild.children;
      const starts = e => { const letter = document.createRange(); letter.setStart(e.firstChild, 0); letter.setEnd(e.firstChild, 1); return letter.getBoundingClientRect().width <= e.clientWidth; };
      return { id, height: row.offsetHeight, start: starts(start), whole: start.scrollWidth <= start.clientWidth, mark: !mark || starts(mark), low: [...row.querySelectorAll('button')].filter(b => b.offsetHeight < 44 || b.offsetWidth < 28).map(b => b.className) }; })`) as
      { id: string; height: number; start: boolean; whole: boolean; mark: boolean; low: string[] }[];
    assert.deepEqual(rows.filter(row => row.height > 48 || row.low.length || !row.start || !row.mark), [], 'one line, and at least the first letter of the title and of the mark');
    assert.equal(rows.find(row => row.id === 'shop-api')!.whole, true, 'a short name is whole');
    await reachable(t, page, [...TWINS.flatMap(name => ['.sess-name', '.sess-task-badge', '.sess-msg-badge', '.sess-more'].map(part => `${neededRow(name)} ${part}`)),
      ...['.sess-name', '.sess-msg-badge', '.sess-more'].map(part => `${neededRow('shop-api')} ${part}`)]);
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

  test('task board: the tree fits a small phone, and each page of it has one header', async t => {
    const alice = await relay.browser('alice');
    const parent = (await alice.req('create_task', { title: 'Work out why the cart total is off by one cent after three discounts and write a regression test' })).task.id;
    const child = (await alice.req('create_task', { title: 'Check the rounding', parentId: parent })).task.id;
    assert.equal((await alice.req('assign_task', { taskId: child, machineId: LONG_MACHINE, sessionId: LONG_NAME })).type, 'task_result');
    const page = await open('/m', 320, 568, t.signal);
    await page.clickEl(button('Board'));
    await page.waitForEl('[data-tree-task]');
    assert.equal(await page.evaluate(`(() => { const e = document.querySelector('section[aria-label="Task tree"]'); return e.scrollWidth - e.clientWidth; })()`), 0);
    assert.match(await page.evaluate(`document.querySelector('[data-tree-task]').innerText`), /Created just now/);
    const closers = `[...document.querySelectorAll('[role=dialog] button')].filter(b => /close/i.test(b.getAttribute('aria-label') || '')).length`;
    for (const [opens, back] of [['New task', button('Close new task')], ['Fan out', button('Close')], [parent, button('Back to tasks')]]) {
      await page.evaluate(`[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim().startsWith(${JSON.stringify(opens)})).click(); true`);
      await page.waitForEl(back);
      assert.equal(await page.evaluate(closers), 1, opens);
      await reachable(t, page, [back], opens);
      await page.clickEl(back);
      await page.waitForEl('[data-tree-task]');
    }
    await page.close();
  });

  test('desktop: Escape in a form gives the focus back to what opened it', async t => {
    const page = await open('/', 1300, 900, t.signal);
    await page.waitForEl('.sess-name');
    await page.clickEl(button('Tasks'));
    for (const opens of ['New task', 'Fan out']) {
      await page.waitForEl('[aria-label="Task board"] button');
      await page.evaluate(`(() => { const b = [...document.querySelectorAll('[aria-label="Task board"] button')].find(b => b.textContent === ${JSON.stringify(opens)}); b.focus(); b.click(); return true; })()`);
      await page.waitForEl('form[role=dialog]');
      await press(page, 'Escape');
      await t.waitFor(async () => assert.equal(await focused(page), opens), { timeout: 3000 });
    }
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
    await page.waitForEl('[data-question-dock] button');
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

  test('phone: messages, usage and the input show their texts whole at 320px', async t => {
    const page = await open('/m', 320, 568, t.signal);
    await page.clickEl('.mobile-header-more');
    await page.clickEl('[role=dialog] button', 'Usage');
    await page.waitForEl('.usage-panel header button');
    assert.deepEqual(await cut(page, '.usage-panel header button'), []);
    await page.close();
    const messages = await open('/m', 320, 568, t.signal);
    await messages.clickEl('button[aria-label^="Messages"]');
    await messages.waitForEl('[data-thread-id]');
    const recipients = '[data-thread-id] svg + span:not([title])';
    assert.ok((await messages.evaluate(`[...document.querySelectorAll('${recipients}')].map(e => e.textContent)`)).includes('workbox/shop-api'));
    assert.ok(!(await cut(messages, recipients)).includes('workbox/shop-api'), 'the recipient is cut');
    await messages.close();
    const terminal = await open('/m?open=workbox%3A%3Ashop-api', 320, 568, t.signal);
    await terminal.waitForEl('[data-terminal-composer]');
    assert.deepEqual(await cut(terminal, '[data-terminal-composer]'), []);
    await disconnect(terminal, '.terminal-reconnect');
    await reachable(t, terminal, ['.mobile-header-details .terminal-reconnect', '.mobile-header-details .terminal-reconnect span:last-child', button('Sessions'), '.mobile-question-count', '.mobile-header-more'], 'disconnected with a terminal');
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
