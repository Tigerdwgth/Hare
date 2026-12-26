// A TCP proxy between a browser and what it talks to, for tests that need a connection to die, drop or crawl.
import net from 'node:net';
import { once } from 'node:events';

const TICK_MS = 50;

/**
 * Forwards to a port of this computer, asked for at each connection when it can change. freeze() leaves the open WebSockets
 * standing but carries nothing more on them, and ends the other connections: Chrome opens six at most, and a reload would wait
 * for ever while requests of the page before it hold them all; mute() still carries what browsers send, only not the replies;
 * holdReplies() keeps the replies until its result is called; cut() ends all connections, and until accept() new ones are
 * carried, refused or left without a word, as `then` says. The rates slow what browsers send and receive.
 */
export async function startProxy(target: number | (() => number)) {
  const pairs = new Set<{ browser: net.Socket; relay: net.Socket; webSocket: boolean }>();
  let uploadRate = Infinity, downloadRate = Infinity;   // bytes per second and connection
  let fromBrowsers = 0, toBrowsers = 0, newcomers: 'carry' | 'refuse' | 'ignore' = 'carry';
  /** One direction of a pair; the source rests after each chunk for as long as the chunk takes at that rate */
  const forward = (from: net.Socket, to: net.Socket, rate: () => number, count: (bytes: number) => void) => from.on('data', chunk => {
    to.write(chunk);
    count(chunk.length);
    if (rate() === Infinity) return;
    from.pause();
    setTimeout(() => from.resume(), Math.max(TICK_MS, chunk.length / rate() * 1000));
  });
  const server = net.createServer({ highWaterMark: 16 * 1024 }, browser => {
    if (newcomers === 'refuse') { browser.destroy(); return; }
    const pair = { browser, relay: net.connect(typeof target === 'number' ? target : target(), '127.0.0.1'), webSocket: false };
    pairs.add(pair);
    browser.once('data', chunk => { pair.webSocket = /^upgrade: websocket/im.test(chunk.toString('latin1')); });
    if (newcomers === 'ignore') silence(browser);
    else forward(pair.relay, browser, () => downloadRate, bytes => { toBrowsers += bytes; });
    if (newcomers === 'carry') forward(browser, pair.relay, () => uploadRate, bytes => { fromBrowsers += bytes; });
    for (const socket of [browser, pair.relay]) {
      socket.on('error', () => {});   // the other end went away: close follows
      socket.on('close', () => { browser.destroy(); pair.relay.destroy(); pairs.delete(pair); });
    }
  });
  const silence = (socket: net.Socket) => { socket.removeAllListeners('data'); socket.pause(); };
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: (server.address() as net.AddressInfo).port,
    fromBrowsers: () => fromBrowsers,
    toBrowsers: () => toBrowsers,
    setRates({ upload = Infinity, download = Infinity } = {}) { uploadRate = upload; downloadRate = download; },
    freeze() {
      for (const { webSocket, browser, relay } of pairs) {
        if (webSocket) for (const socket of [browser, relay]) silence(socket);
        else browser.destroy();
      }
    },
    mute() { for (const { relay } of pairs) silence(relay); },
    holdReplies() {
      for (const { relay } of pairs) relay.pause();
      return () => { for (const { relay } of pairs) relay.resume(); };
    },
    cut({ then = 'carry' as typeof newcomers } = {}) {
      newcomers = then;
      for (const { browser, relay } of pairs) { browser.destroy(); relay.destroy(); }
    },
    accept() { newcomers = 'carry'; },
    async close() {
      for (const { browser, relay } of pairs) { browser.destroy(); relay.destroy(); }
      server.close();
      await once(server, 'close');
    },
  };
}
