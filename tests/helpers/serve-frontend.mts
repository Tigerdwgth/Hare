import { createRequire } from 'node:module';
import path from 'node:path';
import type { IncomingMessage, Server } from 'node:http';

// Serve both browser entry points from this checkout, using the isolated relay for HTTP and WS.
export async function buildFrontend(tempDir: string) {
  const frontend = path.resolve(import.meta.dirname, '../../packages/server/frontend');
  const require = createRequire(path.join(frontend, 'package.json'));
  const dist = path.join(tempDir, 'dist');
  await require('vite').build({ root: frontend, configLoader: 'native', logLevel: 'error', build: { outDir: dist } });
  const app = require('express')();
  app.use(require('express').static(dist));
  app.get('/m', (_req: IncomingMessage, res: { sendFile(file: string): void }) => res.sendFile(path.join(dist, 'mobile.html')));
  const { app: relay } = require('../index.js');
  app.use(relay);
  return (server: Server) => {
    server.removeListener('request', relay);
    server.on('request', app);
  };
}

export async function serveFrontend(server: Server, tempDir: string) {
  const serve = await buildFrontend(tempDir);
  serve(server);
}
