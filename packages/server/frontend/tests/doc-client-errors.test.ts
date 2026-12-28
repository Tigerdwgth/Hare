// A daemon from before 2026-12-28 answers with the words of the system and no code when a file is gone (docs/project-docs.md).
// A real WebSocket connection; the other end sends what such a daemon sends.
import { afterAll, expect, it } from 'vitest';
// @ts-ignore: the package of the relay; its types are there only when the root is installed too
import { WebSocket, WebSocketServer } from 'ws';
import { createDocClient } from '../src/docs/doc-client.js';
import { isRefusal } from '../src/docs/doc-store';

const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
afterAll(() => { for (const client of server.clients) client.terminate(); server.close(); });

it('a file that is gone is said in plain words, whatever the age of the daemon', async () => {
  const answers: Record<string, object> = {
    '/old': { error: "ENOENT: no such file or directory, stat '/old'" }, '/new': { error: "ENOENT: no such file or directory, stat '/new'", code: 'file_not_found' }, '/other': { error: 'EIO: i/o error, read' },
  };
  server.on('connection', (ws: any) => ws.on('message', (raw: unknown) => { const { requestId, path } = JSON.parse(String(raw)); ws.send(JSON.stringify({ type: 'file_content', requestId, path, ...answers[path] })); }));
  const ws = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}`);
  await new Promise(open => { ws.once('open', open); });
  const client = createDocClient(ws as never), problem = (path: string) => client.readFile('workbox', path).then(() => null, (error: Error & { code?: string }) => error);
  const [old, now, other] = await Promise.all(['/old', '/new', '/other'].map(problem));
  expect([old!.message, old!.code]).toEqual([now!.message, 'file_not_found']);
  expect(old!.message).not.toMatch(/ENOENT/);
  expect([other!.message, isRefusal(old!)]).toEqual(['EIO: i/o error, read', true]);
});
