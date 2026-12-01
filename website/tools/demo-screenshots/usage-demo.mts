// Isolated usage demo, populated only through the production reporting API.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import harness from '../../../packages/server/tests/helpers/task-relay.js';
const require = createRequire(import.meta.url);
const { createServer } = require('../../../packages/server/frontend/node_modules/vite');
async function main() {
  const h = await harness.startTaskRelay({ users: [['alice', 'demo-password', 'admin'], ['bob', 'demo-password']], machines: ['workbox', 'laptop-a', 'gpubox1'] });
  await h.machine('workbox', []); await h.machine('laptop-a', []);
  const records = [];
  for (let day = 0; day < 12; day++) {
    const date = new Date(); date.setDate(date.getDate() - day);
    const localDate = `${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
    for (const [m, machineId] of ['workbox', 'laptop-a', 'gpubox1'].entries())
      for (const [u, username] of ['alice', 'bob'].entries())
        for (const [a, agent] of ['claude', 'codex', 'opencode'].entries())
          for (let model = 0; model < 2; model++) {
            const weight = (m + 1) * (u + 1) * (a + 1) * (model + 1) * (1 + (day % 4));
            records.push({ machineId, username, agent, date: localDate, model: [['sonnet', 'opus'], ['gpt-5', 'gpt-5-mini'], ['deepseek', 'qwen']][a][model], inputTokens: weight * 1e6, outputTokens: weight * 2e5, cacheReadTokens: weight * 8e5, totalTokens: weight * 2e6, costUSD: weight * .43 });
          }
  }
  const res = await fetch(`http://127.0.0.1:${h.port}/api/usage/report`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-machine-token': h.tokens.workbox }, body: JSON.stringify({ records }) });
  if (!res.ok) throw new Error(await res.text());
  const vite = await createServer({ root: path.resolve('packages/server/frontend'), server: { host: '127.0.0.1', port: 0, proxy: { '/api': `http://127.0.0.1:${h.port}`, '/ws': { target: `ws://127.0.0.1:${h.port}`, ws: true } } }, plugins: [{ name: 'mobile-route', configureServer(server) { server.middlewares.use((req, _res, next) => { if (req.url === '/m') req.url = '/mobile.html'; next(); }); } }] });
  await vite.listen();
  fs.writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, port: vite.httpServer.address().port, token: h.jwts.alice }), { mode: 0o600 });
  console.log('Usage demo ready');
  process.on('SIGTERM', async () => { await vite.close(); await h.stop(); process.exit(0); });
}
main().catch(error => { console.error(error); process.exit(1); });
