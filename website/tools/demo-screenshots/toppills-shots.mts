// Real demo relay and daemons; rebuilt UI, website captures and message-entry regressions.
// node toppills-shots.mts <demoDir> <buildDir> <outputDir>
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { Socket } from 'node:net';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { preview } from '../../../packages/server/frontend/node_modules/vite/dist/node/index.js';
const require = createRequire(import.meta.url);
const { launch, sleep } = require('./cdp.js');

async function main() {
  const [demo, build, output] = process.argv.slice(2);
  const state = JSON.parse(fs.readFileSync(path.join(demo, 'state.json'), 'utf8'));
  let offline = false;
  const browserSockets = new Set<Socket>();
  const server = await preview({ configFile: false, root: path.resolve('packages/server/frontend'),
    build: { outDir: path.resolve(build) },
    plugins: [{ name: 'mobile-route', configurePreviewServer(s) {
      s.httpServer.prependListener('upgrade', (_req, socket) => {
        if (offline) { socket.destroy(); return; }
        browserSockets.add(socket);
        socket.once('close', () => browserSockets.delete(socket));
      });
      s.middlewares.use((req, _res, next) => { if (req.url === '/m' || req.url.startsWith('/m?')) req.url = req.url.replace('/m', '/mobile.html'); next(); });
    } }],
    preview: { host: '127.0.0.1', port: 0, proxy: {
      '/api': `http://127.0.0.1:${state.port}`, '/ws': { target: `ws://127.0.0.1:${state.port}`, ws: true },
    } },
  });
  const port = server.httpServer.address().port;
  const base = `http://127.0.0.1:${port}`;
  const proxyState = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-shot-state-'));
  fs.writeFileSync(path.join(proxyState, 'state.json'), JSON.stringify({ ...state, port }));
  const browser = await launch();
  fs.mkdirSync(output, { recursive: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(import.meta.dirname, 'shots.js'), proxyState, output], { stdio: ['ignore', 'inherit', 'inherit'] });
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(new Error(`shots: ${code}`)));
    });
    const page = await browser.newPage({ width: 1360, height: 850, scale: 2 });
    await page.goto(`${base}/favicon-32.png`);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(state.token)}); localStorage.setItem('hare:locale','zh-CN'); localStorage.setItem('theme','dark')`);
    await page.goto(base);
    const entry = 'button[title^="会话间消息"]';
    await wait(page, `!!document.querySelector('${entry}')`);
    assert.equal(await page.evaluate(`document.querySelector('${entry}').parentElement.textContent.startsWith('Sessions')`), true);
    assert.equal(await page.evaluate(`document.querySelector('${entry}').textContent.includes('消息')`), false);
    const warnings = `[...document.querySelectorAll('[role="status"]')].filter(e => e.textContent === '连接中断，正在重连…').length`;
    assert.equal(await page.evaluate(warnings), 0);
    const bounds = await page.evaluate(`(() => { const row=document.querySelector('${entry}').parentElement; const r=row.getBoundingClientRect(); return {width:row.parentElement.getBoundingClientRect().width, overflow:[...row.children].some(e=>e.getBoundingClientRect().right>r.right), tops:[...row.querySelectorAll('button')].map(e=>e.getBoundingClientRect().top)}; })()`);
    assert.equal(bounds.width, 240);
    assert.equal(bounds.overflow, false);
    assert.equal(new Set(bounds.tops).size, 1);
    await page.shot(path.join(output, 'desktop-sidebar.png'));
    await page.clickEl(entry);
    await wait(page, `!!document.querySelector('[role="dialog"][aria-label="会话间消息"]')`);
    await page.shot(path.join(output, 'desktop-messages.png'));
    await page.goto(base);
    await wait(page, `!!document.querySelector('button.sess-msg-badge')`);
    await page.clickEl('button.sess-msg-badge');
    await wait(page, `!!document.querySelector('button[aria-label="不再只看这个会话"]')`);
    await page.shot(path.join(output, 'desktop-session-messages.png'));
    const mobile = await browser.newPage({ width: 390, height: 780, scale: 3, mobile: true });
    await mobile.goto(`${base}/m`);
    await wait(mobile, `!!document.querySelector('button[title="会话间消息"]')`);
    assert.equal(await mobile.evaluate(`document.querySelector('button[title="会话间消息"]').parentElement.textContent.startsWith('会话')`), true);
    assert.equal(await mobile.evaluate(`document.querySelector('button[aria-label="会话列表"]').parentElement.querySelector('[data-icon="mail"]') === null`), true);
    await mobile.clickEl('button[title="会话间消息"]');
    await wait(mobile, `!!document.querySelector('[role="dialog"][aria-label="会话间消息"]')`);
    await mobile.shot(path.join(output, 'mobile-messages.png'));
    // Interrupt the preview proxy's browser connections while leaving the demo relay running.
    offline = true;
    for (const socket of browserSockets) socket.destroy();
    for (const [p, name] of [[page, 'desktop'], [mobile, 'mobile']] as const) {
      await wait(p, `${warnings} === 1`);
      await p.shot(path.join(output, `${name}-disconnected.png`));
    }
    offline = false;
    for (const p of [page, mobile]) await wait(p, `${warnings} === 0`);
    assert.deepEqual(page.logs.filter(e => e.type === 'exception'), []);
    assert.deepEqual(mobile.logs.filter(e => e.type === 'exception'), []);
    console.log('Verified 240px toolbar, 390px mobile, overview/session entries and reconnect banners.');
  } finally {
    await browser.close();
    await server.close();
    fs.rmSync(proxyState, { recursive: true });
  }
}
async function wait(page: any, expression: string) {
  for (let i = 0; i < 100; i++) { if (await page.evaluate(expression)) return; await sleep(100); }
  throw new Error(`UI did not reach: ${expression}`);
}
main().catch(error => { console.error(error); process.exitCode = 1; });
