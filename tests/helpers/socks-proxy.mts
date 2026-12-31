import net from 'node:net';
import { once } from 'node:events';

/**
 * A SOCKS5 proxy (RFC 1928, CONNECT without a password) in front of one port of this computer. Whatever address a client asks
 * for, it gets that port, so a test can use an address that cannot be reached in any other way.
 */
export async function startSocksProxy(port: number): Promise<{ url: string; asked: string[]; close(): void }> {
  const asked: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer(async (client) => {
    sockets.add(client);
    client.on('error', () => {}).once('close', () => sockets.delete(client));
    // The client waits for each answer, so every one of its messages arrives alone.
    await once(client, 'data');
    client.write(Buffer.from([5, 0]));
    const [request] = await once(client, 'data') as [Buffer];
    const host = request[3] === 3 ? request.subarray(5, -2).toString() : [...request.subarray(4, -2)].join('.');
    asked.push(`${host}:${request.readUInt16BE(request.length - 2)}`);
    const target = net.connect(port, '127.0.0.1', () => client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])));
    target.on('error', () => client.destroy());
    client.pipe(target).pipe(client);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `socks5://127.0.0.1:${(server.address() as net.AddressInfo).port}`, asked,
    close: () => { server.close(); for (const socket of sockets) socket.destroy(); },
  };
}
