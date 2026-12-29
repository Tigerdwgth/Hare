import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import harness from '../../../packages/server/tests/helpers/test-relay.js';
import protocol from '../../../lib/messaging/protocol.js';
import cdp from './cdp.js';

const require = createRequire(import.meta.url);
const { build, preview } = require('../../../packages/server/frontend/node_modules/vite');
const output = path.resolve(process.argv[2]);
fs.mkdirSync(output, { recursive: true });
const h = await harness.startRelay({ users: [['alice', 'demo-pass']], machines: ['workbox', 'laptop-a'] });
const browser = await cdp.launch();
const frontend = { root: path.resolve('packages/server/frontend'), build: { outDir: path.join(h.dataDir, 'site') } };
await build(frontend);
const vite = await preview({ ...frontend, preview: {
  host: '127.0.0.1', port: 0, proxy: { '/api': 'http://127.0.0.1:' + h.port, '/ws': { target: 'ws://127.0.0.1:' + h.port, ws: true } },
}, plugins: [{ name: 'demo-mobile', configurePreviewServer(server) {
  server.middlewares.use((req, _res, next) => { if (req.url === '/m') req.url = '/mobile.html'; next(); });
} }] });

try {
  const caps = { capabilities: ['messaging/1', 'stats/1', protocol.MIGRATE_CAPABILITY] };
  const mtime = Date.now() - 60000;
  const coord = harness.S('coordinator', { cwd: '/work/release', phase: 'running', isRunning: true, mtime });
  const docs = harness.S('docs', { cwd: '/work/guide', conversationId: 'demo-guide', mtime });
  const tests = harness.S('tests', { cwd: '/work/checks', agent: 'codex', tool: 'codex', mtime });
  for (const mid of ['workbox', 'laptop-a']) h.machineTokens.setDefaultOwner(mid, 'alice');
  for (const s of [coord, docs]) h.owners.setOwner('workbox', s.sessionId, 'alice');
  h.owners.setOwner('laptop-a', tests.sessionId, 'alice');
  const workbox = await h.machine('workbox', [coord, docs], caps);
  const laptop = await h.machine('laptop-a', [tests], caps);
  for (const [peer, sessions] of [[workbox, [coord, docs]], [laptop, [tests]]]) {
    peer.on('message', raw => {
      if (JSON.parse(String(raw)).type === 'scan_active') peer.send(JSON.stringify({ type: 'active_sessions', sessions }));
    });
  }
  const stats = (peer, at: number, util: number) => peer.send(JSON.stringify({ type: 'machine_stats', at,
    cpu: { cores: 8, util }, mem: { availMB: 8000, totalMB: 16000 }, agents: { claude: '2.0.0', codex: '1.0.0' }, gpus: [] }));
  const first = Date.now() - 122000;
  stats(laptop, Date.now(), 0.12);
  for (const offset of [0, 60000, 120000]) stats(workbox, first + offset, 0.98);
  const base = 'http://127.0.0.1:' + vite.httpServer.address().port;
  const desktop = await browser.newPage({ width: 1200, height: 820, scale: 1 });
  async function capture(page, name: string) {
    await page.evaluate('Promise.all(document.getAnimations().filter(a=>a.effect.getTiming().iterations!==Infinity).map(a=>a.finished))');
    assert.equal(await page.evaluate('document.documentElement.scrollWidth > window.innerWidth'), false);
    assert.deepEqual(page.logs.filter(l => l.type === 'exception'), []);
    await page.shot(path.join(output, name + '.png'));
  }
  async function wait(page, selector: string) {
    const deadline = Date.now() + 15000;
    while (!await page.evaluate('!!document.querySelector(' + JSON.stringify(selector) + ')')) {
      if (Date.now() > deadline) throw new Error(selector + '\n' + await page.evaluate('document.body.innerText'));
      await browser.sleep(50);
    }
  }
  await desktop.goto(base);
  await desktop.evaluate('localStorage.setItem("token",' + JSON.stringify(h.jwts.alice) + ');localStorage.setItem("hare:locale","zh-CN")');
  await desktop.goto(base);
  await wait(desktop, 'button[aria-label="设置"]');
  await desktop.clickEl('button[aria-label="设置"]');
  await desktop.clickEl('button[role=tab]', '开发机负载');
  await wait(desktop, '[aria-label="设置"] [aria-label="机器忙，建议迁走"] button');
  await capture(desktop, 'rebalance');
  await desktop.clickEl('[aria-label="设置"] [aria-label="机器忙，建议迁走"] button');
  await wait(desktop, '.migrate-candidate[aria-pressed="true"]');
  await capture(desktop, 'rebalance-target');
} finally {
  await browser.close();
  await vite.close();
  await h.stop();
}
