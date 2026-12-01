// Real demo relay + built frontend + headless Chrome; no production sessions.
// Usage: node title-shots.mts <demoDir> <buildDir> <outputDir>
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { preview } from '../../../packages/server/frontend/node_modules/vite/dist/node/index.js';
const require = createRequire(import.meta.url);
const { launch, sleep } = require('./cdp.js');
const WebSocket = require('../../../node_modules/ws');

async function main() {
  const [demo, build, output] = process.argv.slice(2);
  const { port, token } = JSON.parse(fs.readFileSync(path.join(demo, 'state.json'), 'utf8'));
  const server = await preview({
    configFile: false, root: path.resolve('packages/server/frontend'),
    build: { outDir: path.resolve(build) },
    plugins: [{ name: 'mobile-demo-route', configurePreviewServer(s) {
      s.middlewares.use((req, _res, next) => {
        if (req.url === '/m' || req.url.startsWith('/m?')) req.url = req.url.replace('/m', '/mobile.html');
        next();
      });
    } }],
    preview: { host: '127.0.0.1', port: 0, proxy: {
      '/api': `http://127.0.0.1:${port}`,
      '/ws': { target: `ws://127.0.0.1:${port}`, ws: true },
    } },
  });
  const address = server.httpServer.address();
  assert(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const browser = await launch();
  fs.mkdirSync(output, { recursive: true });
  const titles: Record<string, string> = {};
  try {
    const page = await browser.newPage({ width: 1360, height: 850, scale: 2 });
    await page.goto(`${base}/favicon-32.png`);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('hare:locale','zh-CN'); localStorage.setItem('theme','dark')`);
    await page.goto(base);
    await title(page, 'desktop-empty', 'Hare');
    await open(page, 'workbox', 'shop-api');
    await title(page, 'desktop-session', 'shop-api · workbox — Hare');
    await page.shot(path.join(output, 'desktop-session.png'));
    await open(page, 'gpubox1', 'eval-nightly');
    await title(page, 'desktop-waiting', '● eval-nightly · gpubox1 — Hare');
    await page.shot(path.join(output, 'desktop-waiting.png'));
    // Real answer goes through the UI to relay and clears the sidebar flag.
    await page.clickEl('button', '只用 v3');
    await title(page, 'desktop-answered', 'eval-nightly · gpubox1 — Hare');
    await page.clickEl('button', '看板');
    await title(page, 'desktop-board', '看板 — Hare');
    await waitFor(page, `document.querySelector('.task-card') !== null`);
    await page.shot(path.join(output, 'desktop-board.png'));
    await page.clickEl('button', '像素');
    await title(page, 'desktop-pixel', '像素 — Hare');
    await page.clickEl('button', '用量');
    await title(page, 'desktop-usage', '用量 — Hare');
    await page.clickEl('button', '终端');
    await title(page, 'desktop-return', 'eval-nightly · gpubox1 — Hare');
    const mobile = await browser.newPage({ width: 390, height: 780, scale: 2, mobile: true });
    await mobile.goto(`${base}/m`);
    await title(mobile, 'mobile-list', 'Hare');
    await open(mobile, 'workbox', 'shop-api');
    await title(mobile, 'mobile-session', 'shop-api · workbox — Hare');
    await mobile.shot(path.join(output, 'mobile-session.png'));
    await mobile.clickEl('[aria-label="会话列表"]');
    await title(mobile, 'mobile-drawer', 'Hare');
    await mobile.shot(path.join(output, 'mobile-list.png'));
    await mobile.clickEl('[aria-label="会话列表"]');
    await open(page, 'workbox', 'notes');
    await open(mobile, 'workbox', 'notes');
    await title(page, 'desktop-before-rename', 'notes · workbox — Hare');
    await title(mobile, 'mobile-before-rename', 'notes · workbox — Hare');
    const control = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
    await new Promise<void>((resolve, reject) => { control.once('open', resolve); control.once('error', reject); });
    try {
      control.send(JSON.stringify({ type: 'rename_session', machineId: 'workbox', sessionId: 'notes', newName: 'review-notes' }));
      await title(page, 'desktop-renamed', 'review-notes · workbox — Hare');
      await title(mobile, 'mobile-renamed', 'review-notes · workbox — Hare');
      control.send(JSON.stringify({ type: 'stop_terminal', machineId: 'workbox', sessionId: 'review-notes' }));
      await title(page, 'desktop-stopped', 'Hare');
      await title(mobile, 'mobile-stopped', 'Hare');
    } finally { control.close(); }
    // Close each visible desktop tab through its own UI button.
    while (await page.evaluate(`document.querySelector('[aria-label="关闭此 Tab（不杀进程）"]') !== null`)) {
      await page.evaluate(`document.querySelector('[aria-label="关闭此 Tab（不杀进程）"]').click()`);
      await sleep(100);
    }
    await title(page, 'desktop-closed', 'Hare');
    assert.deepEqual(page.logs.filter(e => e.type === 'exception'), []);
    assert.deepEqual(mobile.logs.filter(e => e.type === 'exception'), []);
    fs.writeFileSync(path.join(output, 'titles.json'), JSON.stringify(titles, null, 2) + '\n');
    console.log(JSON.stringify(titles, null, 2));

    async function waitFor(p, expression: string) {
      for (let i = 0; i < 100; i++) { if (await p.evaluate(expression)) return; await sleep(100); }
      throw new Error(`Missing UI: ${expression}`);
    }
    async function open(p, machine: string, session: string) {
      await p.evaluate(`location.hash = 'open=' + encodeURIComponent(${JSON.stringify(`${machine}::${session}`)})`);
    }
    async function title(p, name: string, expected: string) {
      for (let i = 0; i < 100; i++) {
        const actual = await p.evaluate('document.title');
        if (actual === expected) { titles[name] = actual; return; }
        await sleep(100);
      }
      assert.equal(await p.evaluate('document.title'), expected, name);
    }
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.httpServer.close(() => resolve()));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
