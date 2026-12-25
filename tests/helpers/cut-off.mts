// Puts an open page off its relay, as a lost network does. DevTools' Network.setBlockedURLs lets WebSockets through.
import net from 'node:net';
import { once } from 'node:events';

interface Page { evaluate(expression: string): Promise<unknown> }

/** Ends all connections to the relay. This page's next ones go to a port where nobody listens, until letBack. */
export async function cutOff(page: Page, browsers: Map<string, { ws: { terminate(): void } }>) {
  const nobody = net.createServer().listen(0, '127.0.0.1');
  await once(nobody, 'listening');
  const { port } = nobody.address() as net.AddressInfo;
  nobody.close();
  await page.evaluate(`window.OnlineWebSocket = WebSocket;
    window.WebSocket = class extends WebSocket { constructor() { super('ws://127.0.0.1:${port}/'); } }; true`);
  for (const socket of browsers.values()) socket.ws.terminate();
}

export const letBack = (page: Page) => page.evaluate('window.WebSocket = window.OnlineWebSocket; true');
