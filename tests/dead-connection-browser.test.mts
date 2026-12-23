// A page whose relay connection died without a word (a phone that slept, a changed network), and one that is only busy
// sending or receiving a file. Real relay, real build, real Chrome; a TCP proxy in between stops or slows single connections.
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
const DOCUMENT_BYTES = 1_500_000;
const TICK_MS = 50;

/** Forwards to the relay. freeze() leaves the open connections standing but carries nothing more on them; the rates slow what browsers send and receive. */
async function startProxy(relayPort: number) {
  const pairs = new Set<{ browser: net.Socket; relay: net.Socket }>();
  let uploadRate = Infinity, downloadRate = Infinity;   // bytes per second and connection
  let fromBrowsers = 0, toBrowsers = 0;
  /** One direction of a pair; the source rests after each chunk for as long as the chunk takes at that rate */
  const forward = (from: net.Socket, to: net.Socket, rate: () => number, count: (bytes: number) => void) => from.on('data', chunk => {
    to.write(chunk);
    count(chunk.length);
    if (rate() === Infinity) return;
    from.pause();
    setTimeout(() => from.resume(), Math.max(TICK_MS, chunk.length / rate() * 1000));
  });
  const server = net.createServer({ highWaterMark: 16 * 1024 }, browser => {
    const pair = { browser, relay: net.connect(relayPort, '127.0.0.1') };
    pairs.add(pair);
    forward(pair.relay, browser, () => downloadRate, bytes => { toBrowsers += bytes; });
    forward(browser, pair.relay, () => uploadRate, bytes => { fromBrowsers += bytes; });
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
    toBrowsers: () => toBrowsers,
    setRates({ upload = Infinity, download = Infinity } = {}) { uploadRate = upload; downloadRate = download; },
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

  test('a connection still receiving a large document is left alone', async t => {
    // The page asks for the document itself; the machine answers as a daemon does
    const answer = (raw: Buffer) => {
      const request = JSON.parse(raw.toString());
      if (request.type === 'list_dir') {
        machine.send(JSON.stringify({ type: 'dir_entries', requestId: request.requestId, path: request.path, directory: '/w',
          entries: [{ name: 'big.md', path: '/w/big.md', type: 'file' }] }));
      } else if (request.type === 'read_file') {
        proxy.setRates({ download: 150 * 1024 });
        requested = Date.now();
        before = proxy.toBrowsers();
        machine.send(JSON.stringify({ type: 'file_content', requestId: request.requestId, path: request.path, mtime: 1, size: DOCUMENT_BYTES,
          content: `# Arrived\n\n<!-- ${randomBytes(DOCUMENT_BYTES).toString('base64')} -->\n` }));
      }
    };
    let requested = 0, before = 0;
    const { page, connections } = await open('/', false, t.signal);
    machine.on('message', answer);
    t.after(() => { machine.off('message', answer); proxy.setRates(); });
    await page.waitForEl('.sess-item');
    await page.clickEl('button', 'Files');
    await page.waitForEl('.dir-row button.dir-name');
    await page.clickEl('.dir-row button.dir-name');
    await t.waitFor(() => assert.ok(requested && proxy.toBrowsers() - before > 100_000), { timeout: 10_000 });
    await page.evaluate(`window.dispatchEvent(new Event('online')); true`);
    const woken = Date.now();
    await t.waitFor(async () => assert.equal(await page.evaluate(`document.querySelector('.md-body h1')?.textContent`), 'Arrived'), { timeout: 20_000, interval: 200 });
    assert.ok(Date.now() - woken > 7500, 'the download outlasted the probe');
    assert.equal(connections(), 1);
    await page.close();
  });

  test('a connection still sending a large file is left alone', async t => {
    const { page, connections } = await open('/m', true, t.signal, {
      mobileOpenTerminals: JSON.stringify([{ machineId: 'workbox', sessionId: 'notes' }]),
    });
    await page.waitForEl('textarea[aria-label="Terminal input box"]:not([readonly])');
    const photo = path.join(relay.dataDir, 'photo.png');
    writeFileSync(photo, randomBytes(UPLOAD_BYTES));
    proxy.setRates({ upload: 350 * 1024 });
    t.after(() => proxy.setRates());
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
