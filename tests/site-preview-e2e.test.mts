// tests/site-preview-e2e.test.mts
// 直接浏览 HTML 看板的整条链路（docs/project-docs.md 第 11 节）：真 HTTP 请求 → 真 relay（tests/helpers/real-relay.js）
// → 真 daemon（进程内的 WsClient + lib/site-files.mts）→ 真实临时 git 仓库里的文件，回执原路返回。没有任何一端是扮演的。
// 「旧 daemon」是从 git 历史里检出的、还没有直接浏览功能的那一版 lib/，同样在进程内真跑。
// 覆盖：相对资源与类型、CORS、Range、条件请求、大文件分块、目录与 index.html、路径穿越 / 软链接逃逸 / 点文件、
// 凭据的过期 / 越权 / 撤销、开发机离线、旧 daemon、刷新检测、markdown 链接、并发上限、日志里没有凭据。
// 本文件改了 HOME / HARE_HOME，所以单独成文件（node --test 每个文件一个进程）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';
import realRelay from './helpers/real-relay.js';
import { createSiteServer } from '../lib/site-files.mts';


const { startRealRelay } = realRelay;
const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-site-e2e-')));
process.env.HOME = path.join(TMP, 'home');
process.env.HARE_HOME = path.join(TMP, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(TMP, 'ipc');
for (const d of [process.env.HOME, process.env.HARE_HOME, process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR]) fs.mkdirSync(d, { recursive: true });
// daemon 枚举本测试的私有 zmx 目录。
const iso = createIsolatedZmx('hare-site-');
if (iso) iso.useInProcess();
const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;
const skip = !iso ? '本机没有 zmx' : !hasGit ? '本机没有 git' : false;

const MACHINE = 'workbox';
const OLD_MACHINE = 'laptop-a';
const REPO = path.join(TMP, 'shop');
const OUTSIDE = path.join(TMP, 'outside');
const OTHER = path.join(TMP, 'other-proj');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(pred: () => T | Promise<T>, what: string, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v as NonNullable<T>;
    await sleep(15);
  }
  throw new Error(`超时：${what}`);
}

function git(...args: string[]) {
  const r = spawnSync('git', args, {
    cwd: REPO, encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
}

function write(rel: string, content: string | Buffer, base = REPO) {
  const abs = path.join(base, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

/** 修改时间往后拨：文件系统的 mtime 精度不一，显式拨开才能保证 etag 变了 */
function touchLater(abs: string, ms = 5000) {
  const t = new Date(fs.statSync(abs).mtimeMs + ms);
  fs.utimesSync(abs, t, t);
}

// ── 被测进程里的日志：凭据绝不能出现在里面 ────────────────────
const logged: string[] = [];
for (const level of ['log', 'warn', 'error'] as const) {
  const orig = console[level].bind(console);
  console[level] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); orig(...args); };
}

type Json = Record<string, any>;
type TrackedWs = import('ws').WebSocket & { msgs: Json[] };
type RelayEnv = Awaited<ReturnType<typeof startRealRelay>>;
let relayEnv: RelayEnv;
let client: { connect(): void, disconnect(): void };
let oldClient: { connect(): void, disconnect(): void } | null = null;
let pty: { destroyAll(): void };
let admin: TrackedWs;
let alice: TrackedWs;
let bob: TrackedWs;
let aliceToken: string;
const issued: string[] = [];   // 本文件签发过的所有预览凭据（核对日志用）

interface Reply { status: number, headers: http.IncomingHttpHeaders, body: Buffer }

/** 一次真的 HTTP 请求（路径原样发出去，不做任何规范化 —— 路径穿越用例要靠这一点）。 */
function request(method: string, urlPath: string, headers: Record<string, string> = {}, { pause = false } = {}): Promise<Reply & { res?: http.IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: relayEnv.port, path: urlPath, method, headers }, (res) => {
      if (pause) { resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.alloc(0), res }); return; }
      const parts: Buffer[] = [];
      res.on('data', (c: Buffer) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}
const get = (urlPath: string, headers: Record<string, string> = {}) => request('GET', urlPath, headers);

async function login(username: string, password: string) {
  return (await relayEnv.request('POST', '/api/login', { body: { username, password } })).body.token as string;
}

async function openBrowser(token: string): Promise<TrackedWs> {
  const WebSocket = require('ws');
  const ws = new WebSocket(`${relayEnv.wsUrl}?token=${encodeURIComponent(token)}`) as TrackedWs;
  ws.msgs = [];
  ws.on('message', (d: Buffer) => ws.msgs.push(JSON.parse(d.toString())));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return ws;
}

let seq = 0;
/** 浏览器发一条带 requestId 的请求，等同号的回执。 */
async function ask(ws: TrackedWs, payload: Json, replyType: string): Promise<Json> {
  const requestId = `req-${++seq}`;
  ws.send(JSON.stringify({ machineId: MACHINE, requestId, ...payload }));
  return until(() => ws.msgs.find((m) => m.type === replyType && m.requestId === requestId), `${payload.type} 的回执`);
}

async function grant(ws: TrackedWs, payload: Json): Promise<Json> {
  const r = await ask(ws, { type: 'site_grant', ...payload }, 'site_granted');
  if (r.token) issued.push(r.token);
  return r;
}

/** 管理员对仓库里某个文件申请的预览：返回入口地址与 /preview/<凭据>/ 前缀 */
async function grantFor(rel: string, ws = admin) {
  const r = await grant(ws, { path: path.join(REPO, rel), cwd: REPO });
  assert.equal(r.error, undefined, `申请预览失败：${r.error}`);
  return r;
}

const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const BIG = crypto.randomBytes(3 * 1024 * 1024 + 12345);   // 跨十几块、最后一块不满

/**
 * 「还没有直接浏览功能的那一版」lib/：引入 site-files.mts 的那个提交的父提交；还没提交时就是 HEAD。
 * 旧版本只有 git 历史里有，所以要完整历史：浅克隆里 `git log -S` 会把浅克隆的边界提交当成「引入的那个」，它的父提交又不存在。
 * CI 的 checkout 因此是 fetch-depth: 0；本地是浅克隆就先 `git fetch --unshallow`。
 */
function checkoutOldLib(dir: string) {
  const shallow = spawnSync('git', ['-C', ROOT, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).stdout.trim();
  assert.equal(shallow, 'false', '需要完整的 git 历史才能检出旧版 lib/：这是浅克隆（CI 的 checkout 要 fetch-depth: 0，本地先 git fetch --unshallow）');
  const log = spawnSync('git', ['-C', ROOT, 'log', '--format=%H', '-S', 'site-files.mts', '--', 'lib/ws-client.js'], { encoding: 'utf8' });
  const introduced = log.status === 0 ? log.stdout.trim().split('\n').filter(Boolean).pop() : '';
  const rev = introduced ? `${introduced}^` : 'HEAD';
  const archive = spawnSync('git', ['-C', ROOT, 'archive', rev, '--', 'lib', 'package.json'], { maxBuffer: 64 * 1024 * 1024 });
  assert.equal(archive.status, 0, `git archive ${rev} 失败`);
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(spawnSync('tar', ['-x', '-C', dir], { input: archive.stdout }).status, 0);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'));
  assert.ok(!fs.existsSync(path.join(dir, 'lib', 'site-files.mts')), '确实是没有直接浏览功能的旧版本');
}

before(async () => {
  if (skip) return;
  fs.mkdirSync(REPO, { recursive: true });
  git('init', '-q', '-b', 'main');
  write('README.md', '# 商店\n');
  write('board/index.html', `<!doctype html><html><head><meta charset="utf-8"><title>看板</title>
<link rel="stylesheet" href="style.css"><script type="module" src="app.mjs"></script></head>
<body><h1>销量看板</h1><div id="chart"></div><a href="page2.html#top">第二页</a> <a href="../docs/design.md">设计</a></body></html>`);
  write('board/page2.html', '<!doctype html><h1 id="top">第二页</h1>');
  write('board/style.css', 'body { background: url(img/bg.png); }\n@font-face { font-family: X; src: url(fonts/x.woff2); }\n');
  write('board/app.mjs', "import { draw } from './lib/chart.mjs';\nfetch('data.json').then((r) => r.json()).then(draw);\n");
  write('board/lib/chart.mjs', 'export function draw(d) { document.getElementById("chart").textContent = d.rows.join(","); }\n');
  write('board/data.json', JSON.stringify({ rows: [3, 1, 4] }));
  write('board/img/bg.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  write('board/fonts/x.woff2', Buffer.from('wOF2fake'));
  write('board/video.mp4', BIG);
  write('board/node_modules/lib/index.js', 'export const v = 1;\n');
  write('board/.env', 'SECRET=1\n');
  write('board/keys/id_rsa', 'PRIVATE\n');
  write('board/server.pem', 'PEM\n');
  write('board/empty/readme.txt', 'no index here\n');
  write('board/weird.unknownext', 'xx');
  write('docs/design.md', '# 设计\n');
  write('reports/2026/q4.html', '<h1>季报</h1>');
  write('experiment_viz/index.html', '<h1>实验</h1>');
  write('secret.txt', 'outside-secret', OUTSIDE);
  write('index.html', '<h1>别的项目</h1>', OTHER);
  fs.symlinkSync(path.join(OUTSIDE, 'secret.txt'), path.join(REPO, 'board/escape.txt'));
  fs.symlinkSync(path.join(REPO, 'board/.env'), path.join(REPO, 'board/env-link.txt'));
  git('add', '-A');
  git('commit', '-q', '-m', 'init');

  relayEnv = await startRealRelay({ dataDir: TMP, machineId: MACHINE });
  const auth = require('../packages/server/auth.js');
  await auth.createUser('alice', 'alice-pass', 'user');
  await auth.createUser('bob', 'bob-pass', 'user');
  const { WsClient } = require('../lib/ws-client.js');
  const { PtyManager } = require('../lib/pty-manager.js');
  pty = new PtyManager();
  client = new WsClient({ url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE, ptyManager: pty });
  client.connect();
  await until(() => relayEnv.relay.machines.get(MACHINE)?.capabilities?.includes('site/1'), 'daemon 连上 relay 并声明 site/1');
  admin = await relayEnv.openAdminBrowser() as TrackedWs;
  aliceToken = await login('alice', 'alice-pass');
  alice = await openBrowser(aliceToken);
  bob = await openBrowser(await login('bob', 'bob-pass'));
});

after(async () => {
  if (!skip) {
    for (const ws of [admin, alice, bob]) ws?.close();
    oldClient?.disconnect();
    client?.disconnect();
    pty?.destroyAll();
    await relayEnv?.close();
    iso!.kill();   // 只收 -S 指定的这个私有 server
  }
  // 断开后 daemon 还可能有一两次异步落盘（历史扫描缓存）在路上：删目录时遇到 ENOTEMPTY 重试几次
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// ── 申请凭据 ──────────────────────────────────────────────────

test('site_grant：按会话目录定项目根（git 工作区顶层），给出 /preview/<凭据>/<相对路径>；回执只给发起的浏览器', { skip }, async () => {
  const r = await grant(admin, { path: path.join(REPO, 'board/index.html'), cwd: path.join(REPO, 'board') });
  assert.equal(r.error, undefined);
  assert.equal(r.root, REPO);
  assert.equal(r.rel, 'board/index.html');
  assert.equal(r.url, `/preview/${r.token}/board/index.html`);
  assert.equal(r.base, `/preview/${r.token}/`);
  assert.ok(r.expiresAt > Date.now() + 59 * 60_000 && r.expiresAt <= Date.now() + 60 * 60_000, '默认 60 分钟');
  await sleep(100);
  assert.equal(bob.msgs.some((m) => m.type === 'site_granted'), false, '别的浏览器不该收到');
  // 凭据不是登录票：拿它去调 Dashboard 的接口一律 401
  const me = await relayEnv.request('GET', '/api/me', { token: r.token });
  assert.equal(me.status, 401);
});

test('site_grant：不在仓库里的目录按文件所在目录定根；目录本身也能申请；点文件、根外的、相对路径被拒', { skip }, async () => {
  const other = await grant(admin, { path: path.join(OTHER, 'index.html') });
  assert.equal(other.root, OTHER);
  assert.equal(other.rel, 'index.html');
  const dir = await grant(admin, { path: path.join(REPO, 'board'), cwd: REPO });
  assert.equal(dir.rel, 'board/');
  assert.match((await grant(admin, { path: path.join(REPO, 'board/.env'), cwd: REPO })).error, /点文件/);
  assert.equal((await grant(admin, { path: 'board/index.html' })).code, 'bad_path');
  assert.equal((await grant(admin, { path: path.join(REPO, 'nope.html') })).code, 'not_found');
  fs.mkdirSync(path.join(process.env.HOME!, '.ssh'), { recursive: true });
  write('id.html', 'x', path.join(process.env.HOME!, '.ssh'));
  assert.equal((await grant(admin, { path: path.join(process.env.HOME!, '.ssh', 'id.html') })).code, 'forbidden');
});

test('site_grant 带 sessionId：按会话归属与共享规则校验，看不见的会话直接拒绝', { skip }, async () => {
  const owners = require('../packages/server/session-owners.js');
  owners.claimOwner(MACHINE, 'alice-board', 'alice');
  const ok = await grant(alice, { sessionId: 'alice-board', path: path.join(REPO, 'board/index.html'), cwd: REPO });
  assert.ok(ok.token, 'alice 能从自己的会话申请');
  bob.msgs = [];
  const denied = await grant(bob, { sessionId: 'alice-board', path: path.join(REPO, 'board/index.html'), cwd: REPO });
  assert.equal(denied.code, 'forbidden');
  assert.equal(denied.error, '无权访问该会话');
  assert.equal(denied.token, undefined);
  // 被拒不回 pty_error：前端会把那种回执当成「会话被拒」关掉终端标签
  assert.equal(bob.msgs.some((m) => m.type === 'pty_error'), false);
});

test('从会话打开的预览绑着会话：取消共享后同一个链接 GET 回 403、site_changes 回 forbidden；不带会话签的照旧能用', { skip }, async () => {
  const owners = require('../packages/server/session-owners.js');
  owners.claimOwner(MACHINE, 'alice-shared', 'alice');
  owners.addShare(MACHINE, 'alice-shared', 'bob');
  const bound = await grant(bob, { sessionId: 'alice-shared', path: path.join(REPO, 'board/index.html'), cwd: REPO });
  assert.ok(bound.token, '共享给 bob 时能从这个会话申请');
  const plain = await grant(bob, { path: path.join(REPO, 'board/index.html'), cwd: REPO });
  assert.equal((await get(bound.url)).status, 200);
  assert.deepEqual((await ask(bob, { type: 'site_changes', token: bound.token }, 'site_changes_result')).code, undefined);

  owners.removeShare(MACHINE, 'alice-shared', 'bob');
  const denied = await get(bound.url);
  assert.equal(denied.status, 403);
  assert.match(denied.body.toString(), /无权访问该会话/);
  assert.equal((await get(`${bound.base}style.css`)).status, 403, '同一凭据下的相对资源也拒');
  assert.equal((await ask(bob, { type: 'site_changes', token: bound.token }, 'site_changes_result')).code, 'forbidden');
  assert.equal((await get(plain.url)).status, 200, '不绑会话的凭据按原来的规则');
  // 签发人仍然看得见（会话主人）：照常
  const own = await grant(alice, { sessionId: 'alice-shared', path: path.join(REPO, 'board/index.html'), cwd: REPO });
  assert.equal((await get(own.url)).status, 200);
});

// ── 取文件 ────────────────────────────────────────────────────

test('入口页与相对资源：类型、内容、隔离头；CORS 给 *，不透明源（Origin: null）的 fetch 能拿到数据', { skip }, async () => {
  const { base } = await grantFor('board/index.html');
  const page = await get(`${base}board/index.html`);
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.body.toString(), fs.readFileSync(path.join(REPO, 'board/index.html'), 'utf8'));
  const csp = String(page.headers['content-security-policy']);
  assert.match(csp, /^sandbox allow-scripts /);
  assert.doesNotMatch(csp, /allow-same-origin|allow-top-navigation|allow-modals/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['cross-origin-resource-policy'], 'cross-origin');
  assert.equal(page.headers['cache-control'], 'private, no-cache');
  assert.equal(page.headers['accept-ranges'], 'bytes');
  assert.match(String(page.headers.etag), /^"[0-9a-f]+-[0-9a-f]+"$/);
  assert.equal(page.headers['last-modified'], new Date(Math.round(fs.statSync(path.join(REPO, 'board/index.html')).mtimeMs)).toUTCString());
  assert.equal(page.headers['set-cookie'], undefined);

  const cases: [string, string][] = [
    ['board/style.css', 'text/css; charset=utf-8'],
    ['board/app.mjs', 'text/javascript; charset=utf-8'],
    ['board/lib/chart.mjs', 'text/javascript; charset=utf-8'],
    ['board/data.json', 'application/json; charset=utf-8'],
    ['board/img/bg.png', 'image/png'],
    ['board/fonts/x.woff2', 'font/woff2'],
    ['board/node_modules/lib/index.js', 'text/javascript; charset=utf-8'],
    ['board/weird.unknownext', 'application/octet-stream'],
    ['docs/design.md', 'text/plain; charset=utf-8'],
  ];
  for (const [rel, type] of cases) {
    const r = await get(`${base}${rel}`, { Origin: 'null' });
    assert.equal(r.status, 200, rel);
    assert.equal(r.headers['content-type'], type, rel);
    assert.equal(r.headers['access-control-allow-origin'], '*', rel);
    assert.ok(r.body.equals(fs.readFileSync(path.join(REPO, rel))), `${rel} 的内容`);
  }
  const pre = await request('OPTIONS', `${base}board/data.json`, {
    Origin: 'null', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'range',
  });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['access-control-allow-origin'], '*');
  assert.match(String(pre.headers['access-control-allow-headers']), /Range/);
  assert.match(String(pre.headers['access-control-allow-methods']), /GET/);

  const head = await request('HEAD', `${base}board/data.json`);
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], String(fs.statSync(path.join(REPO, 'board/data.json')).size));
  assert.equal(head.body.length, 0);
  assert.equal((await request('POST', `${base}board/data.json`)).status, 405);
});

test('目录：不带斜杠先 301 补斜杠，带斜杠给 index.html；没有 index.html 是 404（不列目录）；只有凭据也补斜杠', { skip }, async () => {
  const { token, base } = await grantFor('board/index.html');
  const noSlash = await get(`${base}board?v=2`);
  assert.equal(noSlash.status, 301);
  assert.equal(noSlash.headers.location, './board/?v=2');
  const dir = await get(`${base}board/`);
  assert.equal(dir.status, 200);
  assert.equal(dir.body.toString(), fs.readFileSync(path.join(REPO, 'board/index.html'), 'utf8'));
  const empty = await get(`${base}board/empty/`);
  assert.equal(empty.status, 404);
  assert.match(empty.body.toString(), /目录里没有 index\.html/);
  assert.match(String(empty.headers['content-security-policy']), /^sandbox /, '出错页同样带隔离头');
  assert.doesNotMatch(empty.body.toString(), /readme\.txt/);
  const bare = await get(`/preview/${token}`);
  assert.equal(bare.status, 301);
  assert.equal(bare.headers.location, `./${token}/`);
  const missing = await get(`${base}board/nope.js`);
  assert.equal(missing.status, 404);
  assert.match(missing.body.toString(), /找不到这个文件/);
});

test('Range：单段、倒数 n 字节、跨块的中间一段、越界 416、多段与 If-Range 不符时回整份', { skip }, async () => {
  const { base } = await grantFor('board/index.html');
  const url = `${base}board/video.mp4`;
  const first = await get(url, { Range: 'bytes=0-9' });
  assert.equal(first.status, 206);
  assert.equal(first.headers['content-range'], `bytes 0-9/${BIG.length}`);
  assert.equal(first.headers['content-length'], '10');
  assert.ok(first.body.equals(BIG.subarray(0, 10)));
  const spaced = await get(url, { Range: 'bytes = 0 - 9' });
  assert.equal(spaced.headers['content-range'], first.headers['content-range']);
  const { parseRange } = await import('../packages/server/site-preview-http.mts');
  const started = performance.now();
  assert.equal(parseRange(`bytes=${' '.repeat(60_000)}x`), null);
  assert.ok(performance.now() - started < 500, '一长串空白不费时间');
  const tail = await get(url, { Range: 'bytes=-5' });
  assert.equal(tail.status, 206);
  assert.ok(tail.body.equals(BIG.subarray(BIG.length - 5)));
  const mid = await get(url, { Range: 'bytes=300000-1200000' });
  assert.equal(mid.status, 206);
  assert.ok(mid.body.equals(BIG.subarray(300000, 1200001)), '跨 4 块的中间一段逐字节一致');
  const open = await get(url, { Range: `bytes=${BIG.length - 100}-` });
  assert.ok(open.body.equals(BIG.subarray(BIG.length - 100)));
  const beyond = await get(url, { Range: `bytes=${BIG.length}-` });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers['content-range'], `bytes */${BIG.length}`);
  const multi = await get(`${base}board/data.json`, { Range: 'bytes=0-1,4-5' });
  assert.equal(multi.status, 200);
  const etag = String(first.headers.etag);
  const stale = await get(`${base}board/data.json`, { Range: 'bytes=0-1', 'If-Range': '"stale"' });
  assert.equal(stale.status, 200, 'If-Range 不符：回整份');
  const fresh = await get(url, { Range: 'bytes=5-9', 'If-Range': etag });
  assert.equal(fresh.status, 206);
  assert.ok(fresh.body.equals(BIG.subarray(5, 10)));
});

test('条件请求：If-None-Match / If-Modified-Since 没变回 304；文件改了回 200 和新 etag', { skip }, async () => {
  const { base } = await grantFor('board/index.html');
  const url = `${base}board/data.json`;
  const a = await get(url);
  const etag = String(a.headers.etag);
  const inm = await get(url, { 'If-None-Match': `W/"x", ${etag}` });
  assert.equal(inm.status, 304);
  assert.equal(inm.body.length, 0);
  assert.equal(inm.headers.etag, etag);
  assert.match(String(inm.headers['content-security-policy']), /^sandbox /);
  assert.equal((await get(url, { 'If-Modified-Since': String(a.headers['last-modified']) })).status, 304);
  write('board/data.json', JSON.stringify({ rows: [2, 7, 1, 8] }));
  touchLater(path.join(REPO, 'board/data.json'));
  const b = await get(url, { 'If-None-Match': etag });
  assert.equal(b.status, 200);
  assert.notEqual(b.headers.etag, etag);
  assert.deepEqual(JSON.parse(b.body.toString()), { rows: [2, 7, 1, 8] });
});

test('annotated iframe validators and byte ranges describe the injected HTML', { skip }, async () => {
  const { url } = await grant(admin, { path: path.join(REPO, 'board/index.html'), cwd: REPO, annotated: true });
  const frame = { 'Sec-Fetch-Dest': 'iframe' };
  const plain = await get(url);
  const html = await get(url, { ...frame, 'If-None-Match': String(plain.headers.etag) });
  assert.equal(html.status, 200);
  assert.match(html.body.toString(), /annotation-bridge/);
  assert.notEqual(html.headers.etag, plain.headers.etag);
  for (const response of [plain, html]) assert.match(String(response.headers.vary), /Sec-Fetch-Dest/i);
  assert.equal((await get(url, { ...frame, 'If-None-Match': String(html.headers.etag) })).status, 304);
  assert.equal((await get(url, { 'If-None-Match': String(html.headers.etag) })).status, 200);
  const from = plain.body.length - 2;
  const part = await get(url, { ...frame, Range: `bytes=${from}-`, 'If-Range': String(html.headers.etag) });
  assert.equal(part.status, 206);
  assert.deepEqual(part.body, html.body.subarray(from));
  assert.equal(part.headers['content-range'], `bytes ${from}-${html.body.length - 1}/${html.body.length}`);
});

test('a bridged grant puts the script into every page and leaves links between pages alone', { skip }, async () => {
  const { url, base } = await grant(admin, { path: path.join(REPO, 'board/index.html'), cwd: REPO, bridged: true });
  write('board/second.html', '<h1>Second</h1>');
  for (const page of [url, base + 'board/second.html']) {
    const framed = (await get(page, { 'Sec-Fetch-Dest': 'iframe' })).body.toString();
    assert.match(framed, /annotation-bridge/);
    assert.doesNotMatch(framed, /open-html/);
    assert.doesNotMatch((await get(page)).body.toString(), /annotation-bridge/, 'the file itself is untouched');
  }
});

test('same-size publication with preserved mtime returns the new representation', { skip }, async () => {
  const file = write('board/published.html', 'version A');
  const timestamp = new Date(1700000000000);
  fs.utimesSync(file, timestamp, timestamp);
  const { base } = await grantFor('board/published.html');
  const url = base + 'board/published.html';
  const first = await get(url);
  fs.writeFileSync(file, 'version B');
  fs.utimesSync(file, timestamp, timestamp);
  const second = await get(url, { 'If-None-Match': String(first.headers.etag) });
  assert.equal(second.status, 200);
  assert.equal(second.body.toString(), 'version B');
  assert.notEqual(second.headers.etag, first.headers.etag);
});

test('preview close and disconnect cancel a pending open; a duplicate id preserves the original stream', { skip }, async () => {
  const replies: Json[] = [];
  const site = createSiteServer({ send: (reply) => replies.push(reply), getAccess: () => ({}) });
  const open = (streamId: string, file = 'board/data.json') =>
    site.handle({ type: 'site_open', streamId, root: REPO, path: file });
  try {
    open('cancelled');
    site.handle({ type: 'site_close', streamId: 'cancelled' });
    open('disconnected');
    site.closeAll();
    open('current');
    await until(() => replies.some(m => m.streamId === 'current'), 'current open');
    open('current', 'board/page2.html');
    await until(() => replies.find(m => m.code === 'bad_path'), 'duplicate rejected');
    site.handle({ type: 'site_pull', streamId: 'current', offset: 0, length: 1 });
    const chunk = await until(() => replies.find(m => m.type === 'site_chunk'), 'original stream still readable');
    assert.equal(Buffer.from(chunk.data, 'base64').toString(), '{');
    assert.equal(site.openCount(), 1);
    assert.ok(replies.every(m => m.streamId === 'current'));
  } finally {
    site.closeAll();
  }
});

test('大文件按块传：内容逐字节一致、经过了多块、传完开发机上的文件句柄都关了；超过 maxSiteFileMB 回 413', { skip }, async () => {
  const { base } = await grantFor('board/index.html');
  const site = relayEnv.relay.site;
  const orig = site.handleMachineMessage.bind(site);
  let chunks = 0;
  let largest = 0;
  site.handleMachineMessage = (machineId: string, msg: Json) => {
    if (msg.type === 'site_chunk' || msg.type === 'site_meta') {
      if (msg.type === 'site_chunk') chunks++;
      largest = Math.max(largest, typeof msg.data === 'string' ? msg.data.length : 0);
    }
    return orig(machineId, msg);
  };
  // 流量统计（packages/server/traffic-stats.mts）：转给浏览器的文件字节记在 http / preview 下，归到凭据里的机器与用户（grantFor 是管理员申请的）
  type Counter = { frames: number, bytes: number };
  const previewCounts = () => {
    const cur = relayEnv.relay.traffic.recent(1).current;
    const pick = (c: Counter | undefined) => c || { frames: 0, bytes: 0 };
    return { total: pick(cur.total.http.preview), machine: pick(cur.machines[MACHINE]?.http.preview), user: pick(cur.users.admin?.http.preview) };
  };
  const countedBefore = previewCounts();
  try {
    const r = await get(`${base}board/video.mp4`);
    assert.equal(r.status, 200);
    const countedAfter = previewCounts();
    for (const k of ['total', 'machine', 'user'] as const) {
      assert.deepEqual(countedAfter[k], { frames: countedBefore[k].frames + 1, bytes: countedBefore[k].bytes + BIG.length }, `流量统计 ${k}`);
    }
    assert.equal(r.headers['content-type'], 'video/mp4');
    assert.equal(r.headers['content-length'], String(BIG.length));
    assert.equal(sha(r.body), sha(BIG));
    assert.ok(chunks >= 12, `应分成十几块（实际 ${chunks}）`);
    assert.ok(largest <= Math.ceil(256 * 1024 / 3) * 4, `单条消息不超过一块的 base64（实际 ${largest}）`);
  } finally {
    site.handleMachineMessage = orig;
  }
  const daemonSite = (client as unknown as { _site: { openCount(): number } })._site;
  await until(() => daemonSite.openCount() === 0, '开发机上的句柄全部关闭');
  assert.equal(site.streams.size, 0);

  fs.writeFileSync(path.join(process.env.HARE_HOME!, 'config.json'), JSON.stringify({ fileAccess: { maxSiteFileMB: 1 } }));
  try {
    const big = await get(`${base}board/video.mp4`);
    assert.equal(big.status, 413);
    assert.match(big.body.toString(), /文件太大（4MB，上限 1MB）/);
  } finally {
    fs.rmSync(path.join(process.env.HARE_HOME!, 'config.json'));
  }
});

test('浏览器中途断开：relay 不再拉块，开发机关掉文件句柄', { skip }, async () => {
  const { base } = await grantFor('board/index.html');
  const r = await request('GET', `${base}board/video.mp4`, {}, { pause: true });
  assert.equal(r.status, 200);
  r.res!.destroy();
  const daemonSite = (client as unknown as { _site: { openCount(): number } })._site;
  await until(() => daemonSite.openCount() === 0 && relayEnv.relay.site.streams.size === 0, '两头都收干净');
});

// ── 路径安全 ──────────────────────────────────────────────────

test('路径穿越与编码绕过一律拒绝：..、%2e%2e、%2F、%5C、%00、空段、绝对路径', { skip }, async () => {
  const { base } = await grantFor('board/index.html');
  for (const p of ['board/../../outside/secret.txt', '..%2Foutside%2Fsecret.txt', '%2e%2e/outside/secret.txt', 'board/%2e%2e/%2e%2e/x',
    'board%2F..%2F..%2Fx', 'board%5C..%5Cx', 'board/data.json%00.png', 'board//data.json', '/etc/hosts', 'board/%E0%A4%A']) {
    const r = await get(`${base}${p}`);
    assert.equal(r.status, 400, p);
    assert.doesNotMatch(r.body.toString(), /outside-secret/);
  }
  // 别的项目根：凭据里签的是 shop 的根，拿它够不着旁边的目录
  assert.equal((await get(`${base}../other-proj/index.html`)).status, 400);
});

test('软链接逃逸、点文件、私钥 / 证书不提供；node_modules 照常', { skip }, async () => {
  const { base } = await grantFor('board/index.html');
  const escape = await get(`${base}board/escape.txt`);
  assert.equal(escape.status, 403);
  assert.match(escape.body.toString(), /不在项目目录内/);
  assert.doesNotMatch(escape.body.toString(), /outside-secret/);
  const viaLink = await get(`${base}board/env-link.txt`);
  assert.equal(viaLink.status, 403, '指向 .env 的软链接按真实位置判');
  for (const p of ['board/.env', '.git/config', '.git/HEAD', 'board/keys/id_rsa', 'board/server.pem']) {
    const r = await get(`${base}${p}`);
    assert.equal(r.status, 403, p);
    assert.doesNotMatch(r.body.toString(), /SECRET=1|PRIVATE|PEM\n/);
  }
  assert.equal((await get(`${base}board/node_modules/lib/index.js`)).status, 200);
});

// ── 凭据 ──────────────────────────────────────────────────────

test('凭据：篡改过的、伪造签名的无效（404）；过期的 410；签给不在线机器的 503；不同凭据各管各的', { skip }, async () => {
  const site = require('../packages/server/site-preview.mts');
  const { token } = await grantFor('board/index.html');
  const [prefix, payload, sig] = token.split('.');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
  const forged = `${prefix}.${Buffer.from(JSON.stringify({ ...claims, r: OTHER })).toString('base64url')}.${sig}`;
  assert.equal((await get(`/preview/${forged}/index.html`)).status, 404, '改了根目录签名就对不上');
  const badSig = `${prefix}.${payload}.${Buffer.alloc(32).toString('base64url')}`;
  assert.equal((await get(`/preview/${badSig}/board/index.html`)).status, 404);
  assert.equal((await get('/preview/not-a-token/board/index.html')).status, 404);

  const expired = site.signPreviewToken({ ...claims, exp: Date.now() - 1 });
  issued.push(expired);
  const gone = await get(`/preview/${expired}/board/index.html`);
  assert.equal(gone.status, 410);
  assert.match(gone.body.toString(), /预览链接已过期/);

  const offline = site.signPreviewToken({ ...claims, m: 'gpubox1' });
  issued.push(offline);
  const down = await get(`/preview/${offline}/board/index.html`);
  assert.equal(down.status, 503);
  assert.match(down.body.toString(), /开发机 gpubox1 不在线/);
});

test('提示页跟着浏览器要的语言走：英文页里没有中文；没写要哪种的给中文', { skip }, async () => {
  const site = require('../packages/server/site-preview.mts');
  const { base, token } = await grantFor('board/index.html');
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  const expired = site.signPreviewToken({ ...claims, exp: Date.now() - 1 });
  const offline = site.signPreviewToken({ ...claims, m: 'gpubox1' });
  issued.push(expired, offline);
  const pages: Array<[string, RegExp, Record<string, string>?]> = [
    [`/preview/${expired}/board/index.html`, /This preview link has expired/],
    [`/preview/${offline}/board/index.html`, /The machine gpubox1 is offline/],
    ['/preview/not-a-token/board/index.html', /This preview link is not valid/],
    [`${base}board/../../index.html`, /This preview address is not valid/],
    [`${base}board/nope.js`, /This file was not found/],
    [`${base}board/empty/`, /opens only if it has an index\.html/],
    [`${base}board/.env`, /Hidden files, keys and files outside the project folder are not shown/],
    [`${base}docs/design.md`, /<code>docs\/design\.md<\/code> is a Markdown document\..*<a href="\?raw=1">read its source<\/a>/, { 'Sec-Fetch-Dest': 'iframe' }],
  ];
  for (const [url, text, headers] of pages) {
    const page = (await get(url, { 'Accept-Language': 'en-US,en;q=0.9', ...headers })).body.toString();
    assert.match(page, text);
    assert.match(page, /<html lang="en">/);
    assert.doesNotMatch(page, /[\u4e00-\u9fff]/, url);
  }
  const title = async (language?: string) => /<h1>(.*?)<\/h1>/.exec((await get(`/preview/${expired}/x`, language === undefined ? {} : { 'Accept-Language': language })).body.toString())?.[1];
  assert.equal(await title('zh-TW,zh;q=0.9,en;q=0.8'), '预览链接已过期');
  assert.equal(await title('en,zh;q=0.5'), 'This preview link has expired');
  assert.equal(await title('en-US,zh-CN;q=0.9,en;q=0.8'), 'This preview link has expired');
  assert.equal(await title('de-DE,de;q=0.9'), 'This preview link has expired');
  assert.equal(await title(), '预览链接已过期');
  assert.equal(await title(''), '预览链接已过期', '空的等于没写');
});

test('改密码（token_version 变化）之后，此前签发的预览凭据立即作废；新凭据照常', { skip }, async () => {
  const r = await grant(alice, { path: path.join(REPO, 'board/index.html'), cwd: REPO });
  assert.equal((await get(`${r.base}board/index.html`)).status, 200);
  const changed = await relayEnv.request('POST', '/api/change-password', {
    token: aliceToken, body: { oldPassword: 'alice-pass', newPassword: 'alice-pass-2' },
  });
  assert.equal(changed.status, 200);
  const after = await get(`${r.base}board/index.html`);
  assert.equal(after.status, 401);
  assert.match(after.body.toString(), /登录已失效/);
  // 旧连接被 4001 踢掉：用新票重连，新凭据可用
  aliceToken = changed.body.token;
  alice.close();
  alice = await openBrowser(aliceToken);
  const fresh = await grant(alice, { path: path.join(REPO, 'board/index.html'), cwd: REPO });
  assert.equal((await get(`${fresh.base}board/index.html`)).status, 200);
});

test('site_changes 只认自己的凭据：别人的、别的机器的、伪造的一律 invalid，不去问开发机', { skip }, async () => {
  const mine = await grant(alice, { path: path.join(REPO, 'board/index.html'), cwd: REPO });
  await get(mine.url);
  assert.deepEqual((await ask(alice, { type: 'site_changes', token: mine.token }, 'site_changes_result')).changed, []);
  const stolen = await ask(bob, { type: 'site_changes', token: mine.token }, 'site_changes_result');
  assert.equal(stolen.code, 'invalid');
  const wrongMachine = await ask(alice, { type: 'site_changes', token: mine.token, machineId: 'gpubox1' }, 'site_changes_result');
  assert.equal(wrongMachine.code, 'invalid');
  assert.equal((await ask(alice, { type: 'site_changes', token: 'p1.x.y' }, 'site_changes_result')).code, 'invalid');
});

// ── 刷新检测 ──────────────────────────────────────────────────

test('刷新检测：这张凭据取过的文件（含页面脚本 fetch 的数据）变了就报，报过一次不再报；记下 iframe 里当前那一页', { skip }, async () => {
  const g = await grantFor('board/index.html');
  const changes = async () => ask(admin, { type: 'site_changes', token: g.token }, 'site_changes_result');
  assert.equal((await changes()).tracked, 0, '还没取过任何文件');
  await get(`${g.base}board/`, { 'Sec-Fetch-Dest': 'iframe' });
  await get(`${g.base}board/data.json`, { 'Sec-Fetch-Dest': 'empty' });
  await get(`${g.base}board/page2.html`, { 'Sec-Fetch-Dest': 'iframe' });
  let r = await changes();
  assert.deepEqual(r.changed, []);
  assert.equal(r.tracked, 3);
  assert.equal(r.page, 'board/page2.html');
  write('board/data.json', JSON.stringify({ rows: [9, 9] }));
  touchLater(path.join(REPO, 'board/data.json'), 9000);
  r = await changes();
  assert.deepEqual(r.changed, ['board/data.json']);
  assert.deepEqual((await changes()).changed, [], '同一次变化只报一次');
  fs.rmSync(path.join(REPO, 'board/page2.html'));
  assert.deepEqual((await changes()).changed, ['board/page2.html'], '被删掉也算变了');
  write('board/page2.html', '<!doctype html><h1 id="top">第二页</h1>');
});

// ── markdown 链接 ─────────────────────────────────────────────

test('页面里点开指向 markdown 的链接：当页面打开时给中转页（请面板打开那一篇），脚本 fetch 与 ?raw 拿原文', { skip }, async () => {
  const { base } = await grantFor('board/index.html');
  const nav = await get(`${base}docs/design.md`, { 'Sec-Fetch-Dest': 'iframe' });
  assert.equal(nav.status, 200);
  assert.equal(nav.headers['content-type'], 'text/html; charset=utf-8');
  assert.match(String(nav.headers['content-security-policy']), /^sandbox allow-scripts/);
  assert.match(nav.body.toString(), /"source":"hare-site-preview","type":"open-doc","path":"docs\/design\.md"/);
  const raw = await get(`${base}docs/design.md?raw=1`, { 'Sec-Fetch-Dest': 'document' });
  assert.equal(raw.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(raw.body.toString(), '# 设计\n');
  const fetched = await get(`${base}docs/design.md`, { 'Sec-Fetch-Dest': 'empty' });
  assert.equal(fetched.body.toString(), '# 设计\n');
});

// ── 并发、离线、旧 daemon ─────────────────────────────────────

test('每台开发机的并发上限：超了先排队，排满直接 503；放行后排队的那个照常完成', { skip }, async () => {
  const { base } = await grantFor('board/index.html');
  const site = relayEnv.relay.site;
  const saved = { ...site.opts };
  site.opts.maxStreamsPerMachine = 1;
  site.opts.maxQueuedPerMachine = 1;
  try {
    const holder = await request('GET', `${base}board/video.mp4`, {}, { pause: true });   // 占着唯一的槽位不读完
    const queued = get(`${base}board/data.json`);
    await until(() => site.slots.get(MACHINE)?.queue.length === 1, '第二个请求在排队');
    const rejected = await get(`${base}board/style.css`);
    assert.equal(rejected.status, 503);
    assert.match(rejected.body.toString(), /同时打开的预览文件太多/);
    holder.res!.destroy();
    assert.equal((await queued).status, 200);
  } finally {
    Object.assign(site.opts, saved);
  }
  await until(() => !site.slots.has(MACHINE), '槽位全部归还');
});

test('开发机离线：申请凭据回 offline，已有凭据的请求回一页「开发机不在线」；重连后恢复', { skip }, async () => {
  const g = await grantFor('board/index.html');
  client.disconnect();
  await until(() => !relayEnv.relay.machines.has(MACHINE), 'relay 发现开发机断开');
  const page = await get(g.url);
  assert.equal(page.status, 503);
  assert.match(page.body.toString(), new RegExp(`开发机 ${MACHINE} 不在线`));
  assert.equal((await grant(admin, { path: path.join(REPO, 'board/index.html') })).code, 'offline');
  const { WsClient } = require('../lib/ws-client.js');
  client = new WsClient({ url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE, ptyManager: pty });
  client.connect();
  await until(() => relayEnv.relay.machines.get(MACHINE)?.capabilities?.includes('site/1'), '重连');
  assert.equal((await get(g.url)).status, 200, '同一张凭据在重连后继续可用');
});

test('旧 daemon（没有直接浏览）：不声明 site/1，申请凭据回 machine_outdated，凭据请求回一页「不支持」', { skip }, async t => {
  const OLD = path.join(TMP, 'old');
  checkoutOldLib(OLD);
  const machineTokens = require('../packages/server/machine-tokens.js');
  const { machineToken } = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: OLD_MACHINE }).code);
  const { WsClient: OldWsClient } = require(path.join(OLD, 'lib/ws-client.js'));
  const { PtyManager: OldPty } = require(path.join(OLD, 'lib/pty-manager.js'));
  oldClient = new OldWsClient({ url: relayEnv.wsUrl, machineToken, machineId: OLD_MACHINE, ptyManager: new OldPty() });
  oldClient!.connect();
  const listed = await until(() => admin.msgs.filter((m) => m.type === 'machine_list').at(-1)?.machines
    ?.find((m: Json) => m.machineId === OLD_MACHINE), '旧 daemon 出现在机器列表里');
  assert.equal(listed.capabilities.includes('site/1'), false);
  const r = await ask(admin, { type: 'site_grant', machineId: OLD_MACHINE, path: path.join(REPO, 'board/index.html') }, 'site_granted');
  assert.equal(r.code, 'machine_outdated');
  const site = require('../packages/server/site-preview.mts');
  const auth = require('../packages/server/auth.js');
  const token = site.signPreviewToken({ u: 'admin', tv: auth.tokenVersionOf('admin'), m: OLD_MACHINE, r: REPO, exp: Date.now() + 60_000, n: 'old' });
  issued.push(token);
  const page = await get(`/preview/${token}/board/index.html`);
  assert.equal(page.status, 503);
  assert.match(page.body.toString(), /不支持直接浏览/);
  // whoami 带着 relay 的功能清单：前端据此决定走新方式
  assert.deepEqual(admin.msgs.find((m) => m.type === 'whoami')?.features, ['ping/1', 'site/1', 'show/1', 'direct-terminal/1', 'notify-stream/1', 'project-page/1', 'project-docs/1', 'project-main/1']);

  await t.test('closing a tab drops its queued reads on a daemon that only echoes the path', async () => {
    const file = path.join(REPO, 'README.md');
    const request = { type: 'read_file', machineId: OLD_MACHINE, path: file };
    const first = await ask(admin, request, 'file_content');
    const leaving = await openBrowser(aliceToken);
    const machine = relayEnv.relay.machines.get(OLD_MACHINE);
    assert.ok(!machine.capabilities.includes('file-read-id/1'));
    machine.ws.pause();
    try {
      for (const requestId of ['poll', 'next']) {
        leaving.send(JSON.stringify({ ...request, requestId, knownMtime: first.mtime }));
      }
      await until(() => machine.fileReads.get(file)?.length === 2, 'queued reads');
      const next = ask(admin, request, 'file_content');
      await until(() => machine.fileReads.get(file)?.length === 3, 'other tab queued');
      leaving.close();
      await until(() => machine.fileReads.get(file)?.length === 2, 'disconnected tab removed');
      machine.ws.resume();
      assert.equal((await next).content, fs.readFileSync(file, 'utf8'));
      assert.equal(machine.fileReads.has(file), false);
    } finally {
      machine.ws.resume();
      leaving.close();
    }
  });
});

test('日志里没有出现过任何一张预览凭据', { skip }, async () => {
  assert.ok(issued.length >= 10);
  const all = logged.join('\n');
  for (const token of issued) {
    assert.equal(all.includes(token), false, '凭据进了日志');
    assert.equal(all.includes(token.split('.')[2]), false, '凭据的签名进了日志');
  }
});
