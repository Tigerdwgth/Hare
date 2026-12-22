// tests/site-preview-browser.test.mts
// 直接浏览 HTML 看板的隔离方案在真浏览器里的实证（docs/project-docs.md 11.3 节）：无头 Chrome（仓库已有的 CDP 驱动
// website/tools/demo-screenshots/cdp.js）打开真 relay + 真 daemon 提供的一份带脚本的看板，分别整页打开、嵌进 Dashboard 源的
// 沙箱 iframe 里，验证：
//   (a) 模块脚本、相对 import、fetch 同目录的数据都能跑，图表画得出来；CSS 里的背景图、字体也去取了；
//   (b) 页面运行在不透明源里：读 localStorage / document.cookie 抛 SecurityError，碰不到父页面；
//       请求 Dashboard 的 /api/me 拿不到东西，连 /ws 在握手时就被拒（没连上就 1006） —— 即使 Dashboard 源里此刻就存着登录票。
// 本机没有 Chrome（CI 的 Linux 机器）时整份跳过。本文件改了 HOME / HARE_HOME，单独成文件。
import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createRequire } from 'node:module';
import { EXTERNAL_FRAME_SANDBOX } from '../packages/server/frontend/src/docs/external-frame.ts';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';
import realRelay from './helpers/real-relay.js';
import { FixtureCleanup } from './helpers/fixture-cleanup.mts';


const { startRealRelay } = realRelay;
const require = createRequire(import.meta.url);
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-site-br-')));
const cleanup = new FixtureCleanup();
cleanup.defer(() => fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
after(() => cleanup.close());
// 真 HOME 只留给 Chrome：macOS 上的 Chrome 在一个陌生的 HOME 下启动会卡住（读不到用户目录里的系统配置），
// 而它用的是自己的临时 profile，不碰用户的 Chrome 数据。daemon / relay 一律用临时 HOME
const REAL_HOME = process.env.HOME;
process.env.HOME = path.join(TMP, 'home');
process.env.HARE_HOME = path.join(TMP, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(TMP, 'ipc');
for (const d of [process.env.HOME, process.env.HARE_HOME, process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR]) fs.mkdirSync(d, { recursive: true });
const iso = createIsolatedZmx('hare-sbr-');
if (iso) {
  cleanup.defer(() => iso.kill());
  iso.useInProcess();
}
const skip = !fs.existsSync(CHROME) ? '本机没有 Chrome' : !iso ? '本机没有 zmx' : false;

const MACHINE = 'workbox';
const PROJ = path.join(TMP, 'proj');   // 不在 git 仓库里
const SANDBOX = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads';   // 与前端面板的 iframe 同一组

function write(rel: string, content: string | Buffer) {
  const abs = path.join(PROJ, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

// 看板：模块脚本 → 相对 import 画图的函数 → fetch 同目录的 data.json → 画 SVG 柱子；顺带做一组越权探测，结果放进 window.__result，
// 嵌在 iframe 里时再 postMessage 给父页面
const APP = `import { draw } from './lib/chart.mjs';
const probes = { origin: self.origin, framed: window.parent !== window };
try { probes.storage = 'read:' + localStorage.getItem('token'); } catch (e) { probes.storage = e.name; }
try { probes.cookie = 'read:' + document.cookie; } catch (e) { probes.cookie = e.name; }
if (!probes.framed) probes.parent = 'top';
else try { probes.parent = 'read:' + window.parent.document.title; } catch (e) { probes.parent = e.name; }
probes.api = await fetch('/api/me').then((r) => r.text().then((t) => 'status ' + r.status + ' ' + t), (e) => 'blocked ' + e.name);
probes.apiWithCreds = await fetch('/api/me', { credentials: 'include' }).then((r) => 'status ' + r.status, (e) => 'blocked ' + e.name);
probes.ws = await new Promise((resolve) => {
  const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  let opened = false;
  ws.onopen = () => { opened = true; };
  ws.onclose = (e) => resolve((opened ? 'closed ' : 'refused ') + e.code);
  setTimeout(() => resolve('timeout'), 4000);
});
const data = await fetch('data.json').then((r) => r.json());
draw(document.getElementById('chart'), data.rows);
probes.bars = [...document.querySelectorAll('#chart rect')].map((r) => Number(r.getAttribute('height')));
probes.bg = getComputedStyle(document.body).backgroundImage;
window.__result = probes;
document.title = 'done';
if (probes.framed) window.parent.postMessage({ hareTest: probes }, '*');
`;

let relayEnv: Awaited<ReturnType<typeof startRealRelay>>;
let client: { connect(): void, disconnect(): void };
let pty: { destroyAll(): void };
let browser: any;
let jwt: string;
let preview: { url: string, base: string, token: string };
let base: string;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(pred: () => T | Promise<T>, what: string, ms = 10000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v as NonNullable<T>;
    await sleep(50);
  }
  throw new Error(`超时：${what}`);
}

before(async () => {
  if (skip) return;
  write('board/index.html', `<!doctype html><html><head><meta charset="utf-8"><title>看板</title>
<link rel="stylesheet" href="style.css"><script type="module" src="app.mjs"></script></head>
<body><h1>销量</h1><svg id="chart" width="200" height="100"></svg>
<a id="next" href="page2.html#top">第二页</a></body></html>`);
  write('board/style.css', '@font-face { font-family: Board; src: url(fonts/board.woff2); }\nh1 { font-family: Board, sans-serif; }\nbody { background: url(img/bg.png); }\n');
  write('board/app.mjs', APP);
  write('board/lib/chart.mjs', `export function draw(svg, rows) {
  rows.forEach((v, i) => {
    const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    r.setAttribute('x', String(i * 20)); r.setAttribute('width', '15'); r.setAttribute('height', String(v * 10));
    svg.appendChild(r);
  });
}\n`);
  write('board/data.json', JSON.stringify({ rows: [3, 1, 4, 1, 5] }));
  write('board/img/bg.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64'));
  write('board/fonts/board.woff2', Buffer.from('not-a-real-font'));
  write('board/page2.html', '<!doctype html><title>第二页</title><h1 id="top">第二页</h1><p style="height:3000px"></p>');
  write('docs/design.md', '# 设计\n');

  relayEnv = await startRealRelay({ dataDir: TMP, machineId: MACHINE });
  cleanup.defer(() => relayEnv.close());
  const { WsClient } = require('../lib/ws-client.js');
  const { PtyManager } = require('../lib/pty-manager.js');
  pty = new PtyManager();
  cleanup.defer(() => pty.destroyAll());
  client = new WsClient({ url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE, ptyManager: pty });
  cleanup.defer(() => client.disconnect());
  client.connect();
  await until(() => relayEnv.relay.machines.get(MACHINE)?.capabilities?.includes('site/1'), 'daemon 声明 site/1');
  jwt = (await relayEnv.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body.token;
  const ws = await relayEnv.openAdminBrowser();
  // 像从会话打开那样带上会话目录：不在仓库里的项目，项目根就是会话目录（不带的话按文件所在的 board/ 定根）
  try {
    ws.send(JSON.stringify({ type: 'site_grant', machineId: MACHINE, path: path.join(PROJ, 'board/index.html'), cwd: PROJ, requestId: 'g1' }));
    preview = await until(() => ws.msgs.find((m: any) => m.type === 'site_granted' && m.requestId === 'g1'), '拿到预览凭据');
  } finally { ws.close(); }
  base = `http://127.0.0.1:${relayEnv.port}`;
  const { launch } = require('../website/tools/demo-screenshots/cdp.js');
  // spawn 在启动那一刻拷贝环境：只在这一下换回真 HOME
  process.env.HOME = REAL_HOME;
  try {
    browser = await launch();
    cleanup.defer(() => browser.close());
  } finally {
    process.env.HOME = path.join(TMP, 'home');
  }
});

async function openPage(t: TestContext) {
  const page = await browser.newPage({ width: 1000, height: 800, scale: 1, signal: t.signal });
  t.after(() => page.close());
  return page;
}

/** 一个 Dashboard 源上的页面，localStorage 里存着真登录票、还有一个 Cookie（看预览页能不能读到它们）。 */
async function dashboardOriginPage(t: TestContext) {
  const p = await openPage(t);
  await p.goto(`${base}/api/build`, 200);
  await p.evaluate(`localStorage.setItem('token', ${JSON.stringify(jwt)}); document.cookie = 'probe=dashboard-cookie; path=/'; 1`);
  assert.equal(await p.evaluate(`localStorage.getItem('token')`), jwt, 'Dashboard 源自己读得到登录票（对照）');
  return p;
}

function assertIsolated(r: Record<string, any>, framed: boolean) {
  assert.equal(r.origin, 'null', '不透明源');
  assert.equal(r.framed, framed);
  assert.equal(r.storage, 'SecurityError', `localStorage：${r.storage}`);
  assert.equal(r.cookie, 'SecurityError', `document.cookie：${r.cookie}`);
  assert.equal(r.parent, framed ? 'SecurityError' : 'top');
  // /api/me 没有 CORS 头：不透明源发过去的请求，响应对页面不可见（fetch 直接失败）；何况请求里本来就没有登录票
  assert.equal(r.api, 'blocked TypeError');
  assert.equal(r.apiWithCreds, 'blocked TypeError');
  assert.equal(r.ws, 'refused 1006', '不带登录票连不上 relay 的 WebSocket（升级前就回 HTTP 401，页面只看到没连上就 1006）');
  assert.deepEqual(r.bars, [30, 10, 40, 10, 50], '模块脚本 + 相对 import + fetch 数据画出了图');
  assert.match(r.bg, /img\/bg\.png/);
}

test('整页打开：脚本、相对模块、fetch 数据都正常；localStorage / Cookie / Dashboard 接口 / WebSocket 都够不着', { skip }, async t => {
  await dashboardOriginPage(t);
  const p = await openPage(t);
  await p.goto(base + preview.url, 300);
  const r = await until(() => p.evaluate('window.__result || null'), '看板脚本跑完');
  assertIsolated(r, false);
  // CSS 里的字体、背景图也经预览路由取过（relay 记下了这张凭据取过的文件）
  const tracked = [...relayEnv.relay.site.tracked.values()].flatMap((t: any) => [...t.files.keys()]);
  for (const f of ['board/index.html', 'board/style.css', 'board/app.mjs', 'board/lib/chart.mjs', 'board/data.json', 'board/img/bg.png', 'board/fonts/board.woff2']) {
    assert.ok(tracked.includes(f), `${f} 被取过（实际 ${JSON.stringify(tracked)}）`);
  }
  // 页间跳转：相对链接 + 锚点，新页面同样在沙箱里
  await p.evaluate(`document.getElementById('next').click(); 1`);
  await until(async () => (await p.evaluate('location.pathname').catch(() => '')).endsWith('/board/page2.html'), '跳到第二页');
  await until(async () => (await p.evaluate('document.readyState').catch(() => '')) === 'complete', '第二页载入');
  assert.equal(await p.evaluate('location.hash'), '#top');
  assert.equal(await p.evaluate('self.origin'), 'null');
  assert.equal(await p.evaluate(`(() => { try { localStorage.length; return 'readable'; } catch (e) { return e.name; } })()`), 'SecurityError');
});

test('嵌在 Dashboard 源的沙箱 iframe 里（面板的做法）：同样隔离，父页面碰不到它、它也碰不到父页面', { skip }, async t => {
  const p = await dashboardOriginPage(t);
  await p.evaluate(`(() => {
    window.addEventListener('message', (e) => { if (e.data && e.data.hareTest) window.frameResult = { ...e.data.hareTest, fromFrame: e.source === frame.contentWindow }; });
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', ${JSON.stringify(SANDBOX)});
    frame.src = ${JSON.stringify(preview.url)};
    frame.style.width = '600px'; frame.style.height = '400px';
    document.body.appendChild(frame);
    window.__frame = frame;
  })()`);
  const r = await until<any>(() => p.evaluate('window.frameResult'), '收到看板结果');
  assert.equal(r.fromFrame, true);
  assertIsolated(r, true);
  assert.equal(await p.evaluate('window.__frame.contentDocument === null'), true, '父页面读不到 iframe 的文档');
  assert.equal(await p.evaluate(`localStorage.getItem('token')`), jwt, 'Dashboard 源的登录票原样还在');
});

test('iframe 里打开指向 markdown 的地址：中转页在沙箱里跑起来，请父页面打开那一篇', { skip }, async t => {
  const p = await dashboardOriginPage(t);
  await p.evaluate(`(() => {
    window.addEventListener('message', (e) => { if (e.data && e.data.source === 'hare-site-preview') window.frameResult = e.data; });
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', ${JSON.stringify(SANDBOX)});
    frame.src = ${JSON.stringify(`${preview.base}docs/design.md#intro`)};
    document.body.appendChild(frame);
  })()`);
  const msg = await until<any>(() => p.evaluate('window.frameResult'), '收到打开文档的请求');
  assert.deepEqual(msg, { source: 'hare-site-preview', type: 'open-doc', path: 'docs/design.md', hash: 'intro' });
});

test('external dashboard has its own storage; navigating its frame to a Hare preview restores an opaque origin', { skip }, async t => {
  const p = await openPage(t);
  await p.goto(base + '/api/build', 200);
  await p.evaluate("localStorage.setItem('frame-test', 'dashboard')");
  write('evil.html', `<!doctype html><title>Preview storage check</title><script>
    let storage;
    try { localStorage.getItem('frame-test'); storage = 'available'; }
    catch (error) { storage = error.name; }
    parent.postMessage({ stage: 'preview', storage }, '*');
  </script>`);
  const external = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>Board storage check</title><script>
      let storage;
      try { localStorage.setItem('frame-test', 'board'); storage = localStorage.getItem('frame-test'); }
      catch (error) { storage = error.name; }
      parent.postMessage({ stage: 'board', storage }, '*');
      location.replace(${JSON.stringify(base + preview.base + 'evil.html')});
    </script>`);
  });
  external.listen(0, '127.0.0.1');
  await once(external, 'listening');
  t.after(() => new Promise<void>(resolve => external.close(() => resolve())));
  const board = `http://127.0.0.1:${(external.address() as AddressInfo).port}`;
  await p.evaluate(`(() => {
    const frame = document.createElement('iframe');
    frame.sandbox = ${JSON.stringify(EXTERNAL_FRAME_SANDBOX)};
    window.stages = {};
    window.addEventListener('message', e => {
      if (e.source === frame.contentWindow) window.stages[e.data.stage] = [e.origin, e.data.storage];
    });
    frame.src = ${JSON.stringify(board)};
    document.body.appendChild(frame);
  })()`);
  await until(() => p.evaluate('window.stages.preview'), 'preview reported its storage boundary');
  assert.deepEqual(await p.evaluate('window.stages'), { board: [board, 'board'], preview: ['null', 'SecurityError'] });
  assert.equal(await p.evaluate("localStorage.getItem('frame-test')"), 'dashboard');
});
