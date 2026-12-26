// The relay restarts: the page is back before the machines are. The session list stays as it was until they are, and a machine
// that does not come back, or says nothing about its sessions, leaves it after a while. Two machines, each with a session of the same name. Real relay, real
// WebSockets, real Chrome; the test plays the machines.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { after, before, describe, test, type TestContext } from 'node:test';
import WebSocket from 'ws';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { startProxy } from './helpers/connection-proxy.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const { sleep } = cdp;
const SESSIONS = Array.from({ length: 24 }, (_, i) => taskRelay.S(`job-${i}`, { mtime: Date.now() - i * 60_000 }));
/** The session on the screen waits for an answer */
const ASKING = SESSIONS.map(s => s.sessionId === 'job-3' ? { ...s, phase: 'waiting' } : s);
const READY = '.terminal-toolbar:enabled, .mobile-key-scroll-wrap:enabled';
const ROWS = '.sess-item, .mobile-session-row';

/** The line above the terminal on the screen */
const TITLE = `[...document.querySelectorAll('[data-terminal-heading], .mobile-header')].find(el => el.checkVisibility()).innerText`;

/** From now on writes down every state of the page that a frame showed: the rows, where the list stands if it is open, the terminal's place, and whether the title waits for the session */
const WATCH = `(() => {
  const list = document.querySelector('.session-scroller') ?? document.querySelector('.mobile-session-row')?.closest('[style*=overflow]');
  if (list) list.scrollTop = 500;
  window.seen = [];
  (function look() {
    const { top, height } = [...document.querySelectorAll('.xterm')].find(el => el.checkVisibility()).getBoundingClientRect();
    const state = JSON.stringify({ rows: document.querySelectorAll('${ROWS}').length, list: list?.scrollTop, terminal: [top, height], waits: /Connecting to session/.test(${TITLE}) });
    if (seen.at(-1) !== state) seen.push(state);
    requestAnimationFrame(look);
  })();
})()`;

describe('the session list after a restart of the relay', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>, proxy: Awaited<ReturnType<typeof startProxy>>;
  const machines = new Map<string, Awaited<ReturnType<typeof relay.machine>>>();
  const start = async (id: string, sessions = SESSIONS) => { machines.set(id, await relay.machine(id, id === 'workbox' ? sessions : [taskRelay.S('job-3', { mtime: 1 })])); };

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

  async function open(t: TestContext, mobile: boolean, { width = mobile ? 390 : 1300, height = 844, sessions = SESSIONS, list = true } = {}) {
    await start('workbox', sessions);
    await start('laptop-a');
    const page = await browser.newPage({ width, height, mobile, scale: 1, isolated: true, signal: t.signal });
    t.after(async () => { await page.close(); for (const socket of machines.values()) socket.close(); });
    let resizes = 0;
    page.on('Network.webSocketFrameSent', ({ response }: { response: { payloadData: string } }) => { if (JSON.parse(response.payloadData).type === 'terminal_resize') resizes += 1; });
    const origin = `http://127.0.0.1:${proxy.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en' })}); true`);
    await page.goto(`${origin}/${mobile ? 'm' : ''}?open=workbox%3A%3Ajob-3`, 0);
    await page.waitForEl(READY);
    if (mobile && list) await page.evaluate(`[...document.querySelectorAll('.mobile-header button[aria-label="Sessions"]')].find(el => el.checkVisibility()).click()`);
    const read = (expression: string) => page.evaluate(expression) as Promise<string>;
    const wait = (check: () => Promise<void>) => t.waitFor(check, { timeout: 20_000, interval: 40 });
    if (list) await wait(async () => assert.equal(await read(`String(document.querySelectorAll('${ROWS}').length)`), '25'));
    await sleep(500);   // the list has slid in
    await read(WATCH);
    resizes = 0;
    return {
      page, wait, resizes: () => resizes,
      away: () => page.evaluate(`[...document.querySelectorAll('.away-machine')].map(el => el.textContent)`),
      seen: async () => (JSON.parse(await read('JSON.stringify(seen)')) as string[]).map(state => JSON.parse(state) as { rows: number; list: number; terminal: number[]; waits: boolean }),
      title: () => read(TITLE),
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
      await p.page.waitForEl(READY);
      await sleep(5500);   // the wait for a missing machine is over: it ended when they came back
      const seen = await p.seen();
      for (const { rows, list, terminal } of seen) assert.deepEqual([rows, list, terminal], [25, 500, seen[0].terminal]);
    });

    test(`${name}: a machine that stays away leaves the list, says so in the title line, and the other one's session of the same name stays`, async t => {
      const p = await open(t, mobile);
      await p.restart();
      await start('laptop-a');
      await p.wait(async () => assert.equal((await p.seen()).at(-1)!.rows, 1));
      await p.wait(async () => assert.match(await p.title(), /workbox is offline/));
      const seen = await p.seen();
      assert.ok(seen.some(state => state.rows === 25 && state.waits), 'its rows stayed for a while');
      assert.deepEqual([...new Set(seen.map(state => String(state.terminal)))], [String(seen[0].terminal)]);
      assert.deepEqual(await p.away(), ['workbox is offline; its sessions are hidden for now']);
      await start('workbox');
      await p.wait(async () => assert.equal((await p.seen()).at(-1)!.rows, 25));
      await p.page.waitForEl(READY);
      assert.doesNotMatch(await p.text(), /is offline/);
    });

    test(`${name}: a machine that is connected and does not say which sessions it has: the title line says that the session is not there yet, and its rows go after the same while`, async t => {
      const p = await open(t, mobile);
      await p.restart();
      const silent = new WebSocket(`ws://127.0.0.1:${relay.port}/ws`, { headers: { 'x-machine-token': relay.tokens.workbox, 'x-machine-id': 'workbox' } });
      machines.set('workbox', silent as Awaited<ReturnType<typeof relay.machine>>);
      await once(silent, 'open');
      silent.send(JSON.stringify({ type: 'register', machineId: 'workbox', capabilities: [] }));
      await p.wait(async () => assert.equal((await p.seen()).at(-1)!.rows, 0));
      const seen = await p.seen();
      assert.ok(seen.some(state => state.rows === 25 && state.waits), 'the title said it while the rows were there');
      assert.equal(seen.at(-1)!.waits, true);
      assert.deepEqual((await p.away() as string[]).sort(), ['laptop-a is offline; its sessions are hidden for now', 'workbox · Connecting to session']);
      silent.send(JSON.stringify({ type: 'active_sessions', sessions: SESSIONS }));
      await start('laptop-a');
      await p.wait(async () => assert.equal((await p.seen()).at(-1)!.rows, 25));
      await p.page.waitForEl(READY);
      assert.deepEqual(await p.away(), []);
      assert.doesNotMatch(await p.title(), /Connecting/);
    });
  }

  for (const [name, width, height] of [['upright', 390, 844], ['on its side', 844, 390]] as const) {
    test(`phone ${name}: the page is back before the machine: the header says so until it is; a session that waits for an answer keeps its buttons, and the terminal its size`, async t => {
      const p = await open(t, true, { width, height, sessions: ASKING, list: false });
      const answers = () => p.page.evaluate(`document.querySelectorAll('.terminal-permission-answers button').length`);
      await p.page.waitForEl('.terminal-permission-answers');
      const buttons = await answers();
      await p.restart();
      await p.wait(async () => assert.match(await p.title(), /workbox is offline/));
      assert.equal(await answers(), buttons);
      await sleep(500);
      await start('workbox', ASKING);
      await p.page.waitForEl(READY);
      await sleep(1000);   // a size that settled late would be sent by now
      assert.doesNotMatch(await p.title(), /offline|Connecting/);
      const seen = await p.seen();
      assert.ok(seen.some(state => state.waits), 'the header said that the session is not there yet');
      assert.deepEqual([...new Set(seen.map(state => String(state.terminal)))], [String(seen[0].terminal)]);
      assert.equal(p.resizes(), 0);
    });
  }
});
