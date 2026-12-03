// node website/tools/demo-screenshots/status-shots.mts OUTPUT BUILT_FRONTEND
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import cdp from './cdp.js';
import harness from '../../../packages/server/tests/helpers/task-relay.js';
import * as folders from '../../../packages/server/session-folders.mts';

const { startTaskRelay, S } = harness;
const require = createRequire(new URL('../../../packages/server/frontend/package.json', import.meta.url));
const sizes = [[1440, 900], [1280, 800], [390, 844], [360, 740]];
const longName = 'review-documentation-localization-and-accessibility-release';
type Page = Awaited<ReturnType<Awaited<ReturnType<typeof cdp.launch>>['newPage']>>;

async function waitFor(page: Page, expression: string) {
  const end = Date.now() + 15000;
  while (!await page.evaluate('Boolean(' + expression + ')')) {
    if (Date.now() > end) throw Error('Timeout: ' + expression + '\n' + await page.evaluate('document.body.innerText.slice(0, 1500)'));
    await cdp.sleep(50);
  }
}

async function main() {
  const [output, dist] = process.argv.slice(2);
  assert(output && dist, 'Expected output and built frontend directories');
  await fs.mkdir(output, { recursive: true });
  const h = await startTaskRelay({ users: [['alice', randomUUID(), 'admin'], ['bob', randomUUID()]], machines: ['workbox'] });
  const chrome = await cdp.launch();
  const { preview } = require('vite');
  const relay = 'http://127.0.0.1:' + h.port;
  const server = await preview({ configFile: false, build: { outDir: path.resolve(dist) },
    preview: { host: '127.0.0.1', port: 0, proxy: { '/api': relay, '/ws': { target: relay, ws: true } } },
    plugins: [{ name: 'mobile-entry', configurePreviewServer(server) {
      server.middlewares.use((req, _res, next) => { if (req.url === '/m') req.url = '/mobile.html'; next(); });
    } }],
  });
  const base = 'http://127.0.0.1:' + server.httpServer.address().port;
  async function pageFor(width: number, height: number, dark: boolean, user = 'alice') {
    const mobile = width < 600;
    const page = await chrome.newPage({ width, height, dark, mobile, isolated: true, scale: 1 });
    await page.s('Network.setBypassServiceWorker', { bypass: true });
    await page.s('Network.setBlockedURLs', { urls: ['*://fonts.googleapis.com/*'] });
    await page.goto(base + '/favicon-32.png', 0);
    await page.evaluate('Object.assign(localStorage,' + JSON.stringify({
      token: h.jwts[user], theme: dark ? 'dark' : 'light', 'hare:locale': 'zh-CN', viewMode: 'terminal', 'sidebar-width': '340',
    }) + ');true');
    await page.goto(base + (mobile ? '/m' : '/'), 0);
    return page;
  }
  async function capture(page: Page, filename: string) {
    await page.evaluate('document.fonts.ready.then(() => true)');
    await page.evaluate('Promise.allSettled(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity).map(a => a.finished)).then(() => true)');
    await page.shot(path.join(output, filename + '.png'));
  }
  try {
    for (const [width, height, dark, user] of [
      [1440, 900, true, 'alice'], [1280, 800, false, 'bob'], [390, 844, true, 'bob'], [360, 740, false, 'alice'],
    ] as const) {
      const page = await pageFor(width, height, dark, user);
      await waitFor(page, 'document.querySelector(".empty-sessions")?.innerText.includes('
        + JSON.stringify(user === 'alice' ? '添加开发机' : '请让管理员发一个邀请码') + ')');
      const empty = await page.evaluate('document.querySelector(".empty-sessions").innerText');
      assert.ok(empty.includes(user === 'alice' ? '添加开发机' : '请让管理员发一个邀请码'), empty);
      await capture(page, 'empty-' + user + '-' + width + '-' + (dark ? 'dark' : 'light'));
      if (user === 'alice') {
        await page.clickEl('.empty-sessions button');
        await waitFor(page, 'document.querySelector("[role=dialog]") || document.body.innerText.includes("签发")');
      }
      await page.close();
    }
    folders.init(h.dataDir);
    const project = folders.createFolder('alice', '发布准备', null)!;
    const child = folders.createFolder('alice', '文档校对', project.id)!;
    folders.updatePanel('alice', project.id, { collection: 'todos', action: 'add', text: '检查发布说明' });
    const rows = [
      S(longName, { phase: 'waiting', tool: 'codex', cwd: '/home/alice/workspace/documentation/accessibility/release' }),
      S('review-notes', { tool: 'claude', phase: 'waiting', statusHook: {
        hookEvent: 'PreToolUse', notificationType: 'ask_user', timestamp: Date.now(),
      } }), S('build-summary', { phase: 'running', isRunning: true, tool: 'codex' }),
      S('update-index', { phase: 'running', isRunning: true, tool: 'claude' }), S('notes', { tool: 'shell' }),
    ].map(s => ({ ...s, agent: s.tool, mtime: Date.now() }));
    for (const s of rows) h.owners.setOwner('workbox', s.sessionId, 'alice');
    folders.assignSession('alice', 'workbox', longName, child.id);
    folders.assignSession('alice', 'workbox', 'build-summary', child.id);
    const machine = await h.machine('workbox', rows);
    const doneRows = rows.map(s => s.sessionId === 'build-summary' ? { ...s, phase: 'idle', isRunning: false } : s);
    await machine.sessions(doneRows);
    const pins = require('../session-pins.js');
    await pins.init();
    pins.pin('alice', 'workbox', 'review-notes');
    machine.on('message', raw => {
      if (JSON.parse(String(raw)).type === 'scan_active') machine.send(JSON.stringify({ type: 'active_sessions', sessions: doneRows }));
    });
    const phases = '[...document.querySelectorAll(".needs-you [role=img]")].map(e => e.getAttribute("aria-label"))';
    const metrics: object[] = [];
    for (const [width, height] of sizes) for (const dark of [true, false]) {
      const page = await pageFor(width, height, dark);
      await waitFor(page, phases + '.length === 3');
      assert.deepEqual(await page.evaluate(phases), ['等你确认', '等你回答', '已完成']);
      const name = await page.evaluate('document.querySelector(".needs-you .sess-name").innerText.replaceAll("\\n","")');
      assert.equal(name, longName);
      await waitFor(page, 'document.body.innerText.includes("文档校对")');
      if (width < 600) {
        const metricsForPhone = await page.evaluate('(' + function () {
          const metadata = [...document.querySelectorAll('.mobile-sess-meta')].flatMap(e => [...e.querySelectorAll('*')])
            .filter(e => e.childElementCount === 0 && e.textContent?.trim());
          const buttons = [...document.querySelectorAll('.mobile-session-row button')];
          return {
            minMetadata: Math.min(...metadata.map(e => parseFloat(getComputedStyle(e).fontSize))),
            minTarget: Math.min(...buttons.map(e => Math.min(e.getBoundingClientRect().width, e.getBoundingClientRect().height))),
            overflow: document.documentElement.scrollWidth - innerWidth,
          };
        }.toString() + ')()');
        metrics.push({ width, dark, ...metricsForPhone });
        assert.ok(metricsForPhone.minMetadata >= 12 && metricsForPhone.minTarget >= 44 && metricsForPhone.overflow === 0,
          JSON.stringify(metricsForPhone));
      }
      await capture(page, 'sessions-' + width + 'x' + height + '-' + (dark ? 'dark' : 'light'));
      await page.close();
    }
    const desktop = await pageFor(1440, 900, true), phone = await pageFor(390, 844, false);
    await waitFor(desktop, phases + '.length === 3');
    await waitFor(phone, phases + '.length === 3');
    await desktop.clickEl('.view-pill', '像素');
    await desktop.waitForEl('[data-testid="pixel-roster"]');
    if (await desktop.evaluate('document.querySelector("[data-testid=pixel-roster]").dataset.open === "false"')) {
      await desktop.clickEl('[data-testid="pixel-roster-toggle"]');
    }
    const pixelRows = '[...document.querySelectorAll("[data-testid=pixel-roster-item]")]';
    await waitFor(desktop, pixelRows + '.length === 5');
    assert.deepEqual(await desktop.evaluate(pixelRows + '.map(r => r.dataset.phase)'), ['permission', 'question', 'done', 'working', 'idle']);
    assert.deepEqual(await desktop.evaluate(phases), ['等你确认', '等你回答', '已完成']);
    await desktop.waitForEl('canvas');
    await capture(desktop, 'pixel-and-sidebar-1440x900-dark');
    await desktop.clickEl('.view-pill', '终端');
    await phone.clickEl('.needs-you button[aria-label="build-summary"]');
    await waitFor(desktop, phases + '.length === 2');
    assert.deepEqual(await desktop.evaluate(phases), ['等你确认', '等你回答']);
    assert.ok(await desktop.evaluate('[...document.querySelectorAll(".sess-item")].some(e=>e.textContent.includes("build-summary") && e.textContent.includes("已完成"))'));
    await capture(desktop, 'desktop-after-mobile-open');
    await fs.writeFile(path.join(output, 'measurements.json'), JSON.stringify(metrics, null, 2) + '\n');
    console.log('Real desktop and mobile lists agree on ordering, folder membership and completion receipts.', metrics);
  } finally {
    await chrome.close();
    await server.close();
    await h.stop();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
