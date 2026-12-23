// A page whose relay connection died without a word (a phone that slept, a changed network), and one that is only busy
// sending a file. Real relay, real build, real Chrome; a TCP proxy in between stops or slows single connections.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { after, before, describe, test } from 'node:test';
import taskRelay from '../packages/server/tests/helpers/task-relay.js';
import cdp from '../website/tools/demo-screenshots/cdp.js';
import { until } from './helpers/daemon-rig.mts';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';
import { serveFrontend } from './helpers/serve-frontend.mts';

const chrome = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const UPLOAD_BYTES = 4 * 1024 * 1024;
const TICK_MS = 50;

/** Forwards to the relay. freeze() leaves the open connections standing but carries nothing more on them; uploadRate slows what browsers send. */
async function startProxy(relayPort: number) {
  const pairs = new Set<{ browser: net.Socket; relay: net.Socket }>();
  let uploadRate = Infinity;   // bytes per second and connection
  let fromBrowsers = 0;
  const server = net.createServer({ highWaterMark: 16 * 1024 }, browser => {
    const pair = { browser, relay: net.connect(relayPort, '127.0.0.1') };
    pairs.add(pair);
    pair.relay.on('data', chunk => browser.write(chunk));
    browser.on('data', chunk => {
      pair.relay.write(chunk);
      fromBrowsers += chunk.length;
      if (uploadRate === Infinity) return;
      browser.pause();
      setTimeout(() => browser.resume(), Math.max(TICK_MS, chunk.length / uploadRate * 1000));
    });
    for (const socket of [browser, pair.relay]) {
      socket.on('error', () => {});   // the other end went away: close follows
      socket.on('close', () => { browser.destroy(); pair.relay.destroy(); pairs.delete(pair); });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as net.AddressInfo).port,
    fromBrowsers: () => fromBrowsers,
    setUploadRate(rate: number) { uploadRate = rate; },
    freeze() {
      for (const { browser, relay } of pairs) for (const socket of [browser, relay]) { socket.removeAllListeners('data'); socket.pause(); }
    },
    async close() {
      for (const { browser, relay } of pairs) { browser.destroy(); relay.destroy(); }
      server.close();
      await once(server, 'close');
    },
  };
}

describe('the page notices a dead relay connection', { skip: !existsSync(chrome) && 'Chrome unavailable' }, () => {
  const cleanup = new FixtureCleanup();
  let relay: Awaited<ReturnType<typeof taskRelay.startTaskRelay>>;
  let machine: Awaited<ReturnType<typeof relay.machine>>;
  let proxy: Awaited<ReturnType<typeof startProxy>>;
  let browser: Awaited<ReturnType<typeof cdp.launch>>;

  before(async () => {
    relay = await taskRelay.startTaskRelay({ users: [['alice', 'password']], machines: ['workbox'] });
    cleanup.defer(() => relay.stop());
    await serveFrontend(relay.server, relay.dataDir);
    machine = await relay.machine('workbox', [taskRelay.S('notes')]);
    relay.owners.setOwner('workbox', 'notes', 'alice');
    proxy = await startProxy(relay.port);
    cleanup.defer(() => proxy.close());
    browser = await cdp.launch();
    cleanup.defer(() => browser.close());
  });
  after(() => cleanup.close());

  async function open(pathname: string, mobile: boolean, signal: AbortSignal, storage: Record<string, string> = {}) {
    const page = await browser.newPage({ width: mobile ? 390 : 1300, height: 844, mobile, scale: 1, isolated: true, signal });
    let connections = 0;
    page.on('Network.webSocketCreated', () => { connections += 1; });
    const origin = `http://127.0.0.1:${proxy.port}`;
    await page.goto(origin + '/favicon-32.png', 0);
    await page.evaluate(`Object.assign(localStorage, ${JSON.stringify({ token: relay.jwts.alice, 'hare:locale': 'en', ...storage })}); true`);
    await page.goto(origin + pathname, 0);
    return { page, connections: () => connections };
  }

  for (const [name, pathname, mobile] of [['phone', '/m', true], ['desktop', '/', false]] as const) {
    test(`${name}: back on the network, it replaces the dead connection and shows what it missed`, async t => {
      const { page, connections } = await open(pathname, mobile, t.signal);
      const shows = (text: string) => page.evaluate(`document.body.innerText.includes(${JSON.stringify(text)})`);
      await t.waitFor(async () => assert.ok(await shows('notes')), { timeout: 10_000 });
      assert.equal(connections(), 1);
      proxy.freeze();
      await machine.sessions([taskRelay.S('notes'), taskRelay.S('missed-' + name)]);
      relay.owners.setOwner('workbox', 'missed-' + name, 'alice');
      await page.evaluate(`window.dispatchEvent(new Event('online')); true`);
      await t.waitFor(async () => assert.ok(await shows('missed-' + name)), { timeout: 12_000, interval: 200 });
      assert.equal(connections(), 2);
      await page.close();
    });
  }

  test('a connection still sending a large file is left alone', async t => {
    const { page, connections } = await open('/m', true, t.signal, {
      mobileOpenTerminals: JSON.stringify([{ machineId: 'workbox', sessionId: 'notes' }]),
    });
    await page.waitForEl('textarea[aria-label="Terminal input box"]:not([readonly])');
    const photo = path.join(relay.dataDir, 'photo.png');
    writeFileSync(photo, randomBytes(UPLOAD_BYTES));
    proxy.setUploadRate(350 * 1024);
    const started = Date.now(), before = proxy.fromBrowsers();
    const { root } = await page.s('DOM.getDocument');
    const { nodeId } = await page.s('DOM.querySelector', { nodeId: root.nodeId, selector: 'input[type=file]' });
    await page.s('DOM.setFileInputFiles', { nodeId, files: [photo] });
    // The probe has to queue behind the file, so it is asked for once the file is on its way
    await t.waitFor(() => assert.ok(proxy.fromBrowsers() - before > 500_000), { timeout: 10_000 });
    await page.evaluate(`window.dispatchEvent(new Event('online')); true`);
    const received = await until(() => machine.msgs.find(m => m.type === 'upload_file'), 'the file reached the machine', 40_000);
    assert.equal(received.data.length, Math.ceil(UPLOAD_BYTES / 3) * 4);
    assert.ok(Date.now() - started > 9000, 'the upload outlasted the probe');
    assert.equal(connections(), 1);
    await page.close();
  });
});
