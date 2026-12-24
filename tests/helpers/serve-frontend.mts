import { createRequire } from 'node:module';
import path from 'node:path';
import type { IncomingMessage, Server } from 'node:http';
import { buildPage } from './frontend-build.mts';

/** The built page: the one `npm test` shares between its test files (do not write to it), or one of our own in tempDir. */
async function builtPage(tempDir: string): Promise<string> {
  const shared = process.env.HARE_TEST_FRONTEND;
  if (shared) {
    const response = await fetch(shared), answer = await response.text();
    if (!response.ok) throw new Error(`The shared frontend build failed\n${answer}`);
    return answer;
  }
  const dist = path.join(tempDir, 'dist');
  await buildPage(dist);
  return dist;
}

// Serve both browser entry points from this checkout, using the isolated relay for HTTP and WS.
export async function buildFrontend(tempDir: string) {
  const dist = await builtPage(tempDir);
  const require = createRequire(import.meta.url);
  const express = createRequire(require.resolve('../../packages/server/index.js'))('express');
  const app = express();
  app.use(express.static(dist));
  app.get('/m', (_req: IncomingMessage, res: { sendFile(file: string): void }) => res.sendFile(path.join(dist, 'mobile.html')));
  const { app: relay } = require('../../packages/server/index.js');
  app.use(relay);
  return Object.assign((server: Server) => {
    server.removeListener('request', relay);
    server.on('request', app);
  }, { dist });
}

/** Returns the directory the page is served from. */
export async function serveFrontend(server: Server, tempDir: string): Promise<string> {
  const serve = await buildFrontend(tempDir);
  serve(server);
  return serve.dist;
}
