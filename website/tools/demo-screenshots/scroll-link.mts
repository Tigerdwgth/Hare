import { once } from 'node:events';
import net from 'node:net';
import type { FixtureCleanup } from '../../../tests/helpers/fixture-cleanup.mts';

// Delay the TCP byte stream in both directions, including WebSocket traffic.
// Multiple chunks can be in flight together during the propagation delay.
export async function delayedLink(port: number, rtt: number, cleanup: FixtureCleanup) {
  if (!rtt) return port;
  const peers = new Set<net.Socket>();
  const server = net.createServer({allowHalfOpen:true}, client => {
    const relay = net.connect({port, host:'127.0.0.1', allowHalfOpen:true});
    for (const [from, to] of [[client, relay], [relay, client]]) {
      peers.add(from);
      from.setNoDelay();
      const pending = new Set<NodeJS.Timeout>();
      const deliver = (write: () => void) => {
        const timer = setTimeout(() => { pending.delete(timer); write(); }, rtt / 2);
        pending.add(timer);
      };
      from.on('data', chunk => deliver(() => { if (!to.write(chunk)) from.pause(); }));
      to.on('drain', () => from.resume());
      from.on('end', () => deliver(() => to.end()));
      from.on('error', (err: NodeJS.ErrnoException) => {
        // Closing an isolated browser context can reset pooled HTTP connections.
        if (err.code !== 'ECONNRESET' && err.code !== 'EPIPE') throw err;
        to.destroy();
      });
      from.on('close', () => {
        peers.delete(from);
      });
      to.on('close', () => {
        for (const timer of pending) clearTimeout(timer);
        from.destroy();
      });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.defer(async () => {
    const closed = once(server, 'close');
    server.close();
    for (const peer of peers) peer.destroy();
    await closed;
  });
  return (server.address() as net.AddressInfo).port;
}
