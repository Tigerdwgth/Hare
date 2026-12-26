// The relay restarts: the page is back before the machines are. The session list stays as it was until they are, and a machine
// that does not come back leaves it after a while. Two machines, each with a session of the same name. Real relay, real
// WebSockets, real Chrome; the test plays the machines.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { after, before, describe, test, type TestContext } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { startProxy } from './helpers/connection-proxy.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const { sleep } = cdp;
const SESSIONS = Array.from({ length: 24 }, (_, i) => taskRelay.S(`job-${i}`, { mtime: Date.now() - i * 60_000 }));
const ROWS = '.sess-item, .mobile-session-row';

/** From now on writes down every state of the page that a frame showed: the rows, where the list stands, and the terminal's place */
const WATCH = `(() => {
  const list = document.querySelector('.session-scroller') ?? document.querySelector('.mobile-session-row').closest('[style*=overflow]');
  list.scrollTop = 500;
  window.seen = [];
  (function look() {
    const { top, height } = [...document.querySelectorAll('.xterm')].find(el => el.checkVisibility()).getBoundingClientRect();
    const state = JSON.stringify({ rows: document.querySelectorAll('${ROWS}').length, list: list.scrollTop, terminal: [top, height] });
    if (seen.at(-1) !== state) seen.push(state);
    requestAnimationFrame(look);
  })();
})()`;

describe('the session list after a restart of the relay', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>, proxy: Awaited<ReturnType<typeof startProxy>>;
  const machines = new Map<string, Awaited<ReturnType<typeof relay.machine>>>();
  const start = async (id: string) => { machines.set(id, await relay.machine(id, id === 'workbox' ? SESSIONS : [taskRelay.S('job-3', { mtime: 1 })])); };

  before(async () => {
    relay = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox', 'laptop-a'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    for (const { sessionId } of SESSIONS) relay.owners.setOwner('workbox', sessionId, 'alice');
    relay.owners.setOwner('laptop-a', 'job-3', 'alice');
    proxy = await startProxy(relay.port);
    cleanup.defer(() => proxy.close());
    browser = await cdp.launch(['--no-proxy-server']);
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function open(t: TestContext, mobile: boolean) {
    await start('workbox');
    await start('laptop-a');
    const page = await browser.newPage({ width: mobile ? 390 : 1300, height: 844, mobile, scale: 1, isolated: true, signal: t.signal });
    t.after(async () => { await page.close(); for (const socket of machines.values()) socket.close(); });
    const origin = `http://127.0.0.1:${proxy.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en' })}); true`);
    await page.goto(`${origin}/${mobile ? 'm' : ''}?open=workbox%3A%3Ajob-3`, 0);
    await page.waitForEl('.terminal-toolbar:enabled, .mobile-key-scroll-wrap:enabled');
    if (mobile) await page.evaluate(`[...document.querySelectorAll('.mobile-header button[aria-label="Sessions"]')].find(el => el.checkVisibility()).click()`);
    const read = (expression: string) => page.evaluate(expression) as Promise<string>;
    const wait = (check: () => Promise<void>) => t.waitFor(check, { timeout: 20_000, interval: 40 });
    await wait(async () => assert.equal(await read(`String(document.querySelectorAll('${ROWS}').length)`), '25'));
    await sleep(500);   // the list has slid in
    await read(WATCH);
    return {
      page, wait,
      seen: async () => (JSON.parse(await read('JSON.stringify(seen)')) as string[]).map(state => JSON.parse(state) as { rows: number; list: number; terminal: number[] }),
      title: () => read(`[...document.querySelectorAll('[data-terminal-heading], .mobile-header')].find(el => el.checkVisibility()).innerText`),
      text: () => read('document.body.innerText'),
      /** Everything goes down; the page is back first and has been told that no machine is there */
      restart: async () => {
        for (const socket of machines.values()) socket.close();
        proxy.cut({ then: 'refuse' });
        await sleep(300);
        proxy.accept();
        await wait(async () => assert.equal(relay.relay.browsers.size, 1));
      },
    };
  }

  for (const mobile of [false, true]) {
    const name = mobile ? 'phone' : 'desktop';

    test(`${name}: the machines are back a moment after the page: no frame without the rows, nothing moved`, async t => {
      const p = await open(t, mobile);
      await p.restart();
      await sleep(1500);
      await start('workbox');
      await start('laptop-a');
      await p.page.waitForEl('.terminal-toolbar:enabled, .mobile-key-scroll-wrap:enabled');
      await sleep(5500);   // the wait for a missing machine is over: it ended when they came back
      const seen = await p.seen();
      assert.deepEqual(seen, [seen[0]]);
      assert.equal(seen[0].rows, 25);
      assert.equal(seen[0].list, 500);
    });

    test(`${name}: a machine that stays away leaves the list, says so in the title line, and the other one's session of the same name stays`, async t => {
      const p = await open(t, mobile);
      await p.restart();
      await start('laptop-a');
      await sleep(1000);
      assert.equal((await p.seen()).at(-1)!.rows, 25);
      assert.doesNotMatch(await p.title(), /is offline/);
      await p.wait(async () => assert.equal((await p.seen()).at(-1)!.rows, 1));
      await p.wait(async () => assert.match(await p.title(), /workbox is offline/));
      const seen = await p.seen();
      assert.deepEqual([...new Set(seen.map(state => String(state.terminal)))], [String(seen[0].terminal)]);
      assert.deepEqual(await p.page.evaluate(`[...document.querySelectorAll('.away-machine')].map(el => el.textContent)`), ['workbox is offline; its sessions are hidden for now']);
      await start('workbox');
      await p.wait(async () => assert.equal((await p.seen()).at(-1)!.rows, 25));
      await p.page.waitForEl('.terminal-toolbar:enabled, .mobile-key-scroll-wrap:enabled');
      assert.doesNotMatch(await p.text(), /is offline/);
    });
  }
});
