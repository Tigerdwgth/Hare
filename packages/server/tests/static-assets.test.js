// packages/server/tests/static-assets.test.js
// 前端静态资源的预压缩协商与缓存头。全部走真 HTTP：真的 express + 真的 precompress.mjs 产物，
// 解压回来逐字节对比原文件。HEAD / Range / ETag 这些边界沿用 express.static，这里逐个确认没被弄坏。
const assert = require('node:assert');
const { test, before, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const express = require('express');
const { createStaticHandler, acceptedEncodings, IMMUTABLE, PAGE_SECURITY_HEADERS } = require('../static-assets');

const PRECOMPRESS = path.join(__dirname, '../frontend/scripts/precompress.mjs');
const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-static-'));
const bigJs = Array.from({ length: 3000 }, (_, i) => `export const v${i} = "终端 ${i}";`).join('\n');
const indexHtml = `<!doctype html><html><head><script type="module" src="/assets/app-3f2a1b.js"></script></head><body>${'<div></div>'.repeat(200)}</body></html>`;
let server;
let base;

before(async () => {
  fs.mkdirSync(path.join(dist, 'assets'));
  fs.writeFileSync(path.join(dist, 'index.html'), indexHtml);
  fs.writeFileSync(path.join(dist, 'assets', 'app-3f2a1b.js'), bigJs);
  fs.writeFileSync(path.join(dist, 'assets', 'tiny-9c9c9c.css'), 'a{color:red}');   // < 1KB，不压
  fs.writeFileSync(path.join(dist, 'assets', 'plain-1a1a1a.js'), bigJs);           // 下面删掉它的预压缩版本
  fs.writeFileSync(path.join(dist, 'favicon.ico'), Buffer.alloc(2048, 7));
  const r = spawnSync(process.execPath, [PRECOMPRESS, dist], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  fs.rmSync(path.join(dist, 'assets', 'plain-1a1a1a.js.br'));
  fs.rmSync(path.join(dist, 'assets', 'plain-1a1a1a.js.gz'));

  const app = express();
  app.use(createStaticHandler(dist));
  app.get('*', (req, res) => res.status(200).send('fallback'));
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(dist, { recursive: true, force: true });
});

/** 原始 HTTP 请求（不让客户端自动解压），返回状态、头、原始字节。 */
function request(urlPath, { method = 'GET', headers = {}, baseUrl } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl || base}${urlPath}`, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('precompress.mjs：只给 ≥1KB 的文本资源生成 .br/.gz，解压回来与原文件一致', () => {
  const js = path.join(dist, 'assets', 'app-3f2a1b.js');
  assert.deepStrictEqual(zlib.brotliDecompressSync(fs.readFileSync(`${js}.br`)), fs.readFileSync(js));
  assert.deepStrictEqual(zlib.gunzipSync(fs.readFileSync(`${js}.gz`)), fs.readFileSync(js));
  assert.ok(fs.existsSync(path.join(dist, 'index.html.br')));
  assert.ok(!fs.existsSync(path.join(dist, 'assets', 'tiny-9c9c9c.css.br')), '小文件不压');
  assert.ok(!fs.existsSync(path.join(dist, 'favicon.ico.br')), '二进制不压');
});

test('acceptedEncodings：br 优先、q=0 拒绝、* 兜住未列出的编码', () => {
  assert.deepStrictEqual(acceptedEncodings('gzip, deflate, br, zstd'), ['br', 'gzip']);
  assert.deepStrictEqual(acceptedEncodings('gzip'), ['gzip']);
  assert.deepStrictEqual(acceptedEncodings('br;q=0, gzip'), ['gzip']);
  assert.deepStrictEqual(acceptedEncodings('gzip;q=1.0, br;q=0.5'), ['gzip', 'br']);
  assert.deepStrictEqual(acceptedEncodings('*'), ['br', 'gzip']);
  assert.deepStrictEqual(acceptedEncodings('*;q=0, gzip'), ['gzip']);
  assert.deepStrictEqual(acceptedEncodings('identity'), []);
  assert.deepStrictEqual(acceptedEncodings(undefined), []);
});

test('浏览器支持 br：发 .br，Content-Type 仍是 JS，带 Vary 与一年 immutable 长缓存', async () => {
  const r = await request('/assets/app-3f2a1b.js', { headers: { 'accept-encoding': 'gzip, deflate, br, zstd' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers['content-encoding'], 'br');
  assert.strictEqual(r.headers['content-type'], 'application/javascript; charset=UTF-8');
  assert.match(r.headers.vary, /Accept-Encoding/);
  assert.strictEqual(r.headers['cache-control'], IMMUTABLE);
  assert.strictEqual(Number(r.headers['content-length']), r.body.length);
  assert.ok(r.body.length < Buffer.byteLength(bigJs) / 3, `br ${r.body.length}B`);
  assert.strictEqual(zlib.brotliDecompressSync(r.body).toString(), bigJs);
});

test('只支持 gzip / 明确拒绝 br：发 .gz', async () => {
  for (const ae of ['gzip', 'br;q=0, gzip']) {
    const r = await request('/assets/app-3f2a1b.js', { headers: { 'accept-encoding': ae } });
    assert.strictEqual(r.headers['content-encoding'], 'gzip', ae);
    assert.strictEqual(zlib.gunzipSync(r.body).toString(), bigJs);
  }
});

test('不接受压缩：发原文件，但仍带 Vary（同一 URL 有多种表示，缓存不能串）', async () => {
  for (const headers of [{}, { 'accept-encoding': 'identity' }]) {
    const r = await request('/assets/app-3f2a1b.js', { headers });
    assert.strictEqual(r.headers['content-encoding'], undefined);
    assert.strictEqual(r.body.toString(), bigJs);
    assert.match(r.headers.vary, /Accept-Encoding/);
    assert.strictEqual(r.headers['content-type'], 'application/javascript; charset=UTF-8');
  }
});

test('没有预压缩版本（小文件、构建后被删）：照常发原文件，不带 Content-Encoding', async () => {
  const tiny = await request('/assets/tiny-9c9c9c.css', { headers: { 'accept-encoding': 'br, gzip' } });
  assert.strictEqual(tiny.status, 200);
  assert.strictEqual(tiny.headers['content-encoding'], undefined);
  assert.strictEqual(tiny.body.toString(), 'a{color:red}');
  const plain = await request('/assets/plain-1a1a1a.js', { headers: { 'accept-encoding': 'br, gzip' } });
  assert.strictEqual(plain.headers['content-encoding'], undefined);
  assert.strictEqual(plain.body.toString(), bigJs);
});

test('HEAD：头与 GET 一致，没有响应体', async () => {
  const get = await request('/assets/app-3f2a1b.js', { headers: { 'accept-encoding': 'br' } });
  const head = await request('/assets/app-3f2a1b.js', { method: 'HEAD', headers: { 'accept-encoding': 'br' } });
  assert.strictEqual(head.status, 200);
  assert.strictEqual(head.body.length, 0);
  for (const h of ['content-encoding', 'content-type', 'content-length', 'etag', 'cache-control', 'vary']) {
    assert.strictEqual(head.headers[h], get.headers[h], h);
  }
});

test('ETag：各编码各有各的 ETag，If-None-Match 命中回 304', async () => {
  const br = await request('/assets/app-3f2a1b.js', { headers: { 'accept-encoding': 'br' } });
  const gz = await request('/assets/app-3f2a1b.js', { headers: { 'accept-encoding': 'gzip' } });
  const id = await request('/assets/app-3f2a1b.js');
  assert.ok(br.headers.etag && gz.headers.etag && id.headers.etag);
  assert.strictEqual(new Set([br.headers.etag, gz.headers.etag, id.headers.etag]).size, 3);
  const r304 = await request('/assets/app-3f2a1b.js', { headers: { 'accept-encoding': 'br', 'if-none-match': br.headers.etag } });
  assert.strictEqual(r304.status, 304);
  assert.strictEqual(r304.body.length, 0);
});

test('Range：对实际发送的压缩字节生效（206 + Content-Range 按 .br 的大小）', async () => {
  const brFile = fs.readFileSync(path.join(dist, 'assets', 'app-3f2a1b.js.br'));
  const r = await request('/assets/app-3f2a1b.js', { headers: { 'accept-encoding': 'br', range: 'bytes=0-99' } });
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.headers['content-range'], `bytes 0-99/${brFile.length}`);
  assert.strictEqual(r.headers['content-encoding'], 'br');
  assert.deepStrictEqual(r.body, brFile.subarray(0, 100));
});

test('入口页与非哈希文件：no-cache；目录请求落到 index.html', async () => {
  const root = await request('/', { headers: { 'accept-encoding': 'br' } });
  assert.strictEqual(root.status, 200);
  assert.strictEqual(root.headers['cache-control'], 'no-cache');
  assert.strictEqual(root.body.toString(), indexHtml);
  const html = await request('/index.html', { headers: { 'accept-encoding': 'br' } });
  assert.strictEqual(html.headers['cache-control'], 'no-cache');
  assert.strictEqual(html.headers['content-type'], 'text/html; charset=UTF-8');
  assert.strictEqual(zlib.brotliDecompressSync(html.body).toString(), indexHtml);
  const ico = await request('/favicon.ico', { headers: { 'accept-encoding': 'br' } });
  assert.strictEqual(ico.headers['cache-control'], 'no-cache');
  assert.strictEqual(ico.headers['content-encoding'], undefined);
});

test('不存在的文件与越界路径：交给后面的路由，且不会带着压缩头', async () => {
  for (const p of ['/assets/missing-000000.js', '/assets/..%2f..%2fetc%2fpasswd.js', '/..%2fpackage.json']) {
    const r = await request(p, { headers: { 'accept-encoding': 'br, gzip' } });
    assert.notStrictEqual(r.status, 500, p);
    assert.strictEqual(r.headers['content-encoding'], undefined, p);
    assert.ok(!r.body.toString().includes('root:'), p);
  }
  const miss = await request('/assets/missing-000000.js', { headers: { 'accept-encoding': 'br' } });
  assert.strictEqual(miss.body.toString(), 'fallback');
});

test('POST 不走静态资源', async () => {
  const r = await request('/assets/app-3f2a1b.js', { method: 'POST', headers: { 'accept-encoding': 'br' } });
  assert.strictEqual(r.headers['content-encoding'], undefined);
});

test('安全头：入口页、/assets（预压缩与原文件两条路）、HEAD、找不到交给后面的路由时都带', async () => {
  const cases = [
    ['/', {}], ['/index.html', { 'accept-encoding': 'br' }], ['/assets/app-3f2a1b.js', { 'accept-encoding': 'br' }],
    ['/assets/app-3f2a1b.js', {}], ['/assets/tiny-9c9c9c.css', { 'accept-encoding': 'gzip' }], ['/favicon.ico', {}],
    ['/no/such/route', {}],
  ];
  for (const [p, headers] of cases) {
    for (const method of ['GET', 'HEAD']) {
      const r = await request(p, { method, headers });
      assert.strictEqual(r.status, 200, `${method} ${p}`);
      for (const [k, v] of Object.entries(PAGE_SECURITY_HEADERS)) assert.strictEqual(r.headers[k.toLowerCase()], v, `${method} ${p} ${k}`);
    }
  }
});

test('真实 app：桌面、/m 与深链接协商预压缩入口页，重新验证后返回 304', async (t) => {
  const distIndex = path.join(__dirname, '../frontend/dist/index.html');
  if (!fs.existsSync(distIndex)) { t.skip('frontend/dist 还没构建'); return; }
  const { app } = require('../index');
  const s = http.createServer(app);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const b = `http://127.0.0.1:${s.address().port}`;
  try {
    for (const [p, entry] of [['/', 'index'], ['/m?lang=en', 'mobile'], ['/m/anything', 'mobile'], ['/some/spa/route', 'index']]) {
      const html = fs.readFileSync(path.join(path.dirname(distIndex), `${entry}.html`));
      for (const [encoding, decode] of [['br', zlib.brotliDecompressSync], ['gzip', zlib.gunzipSync]]) {
        const headers = { 'accept-encoding': encoding };
        const r = await request(p, { baseUrl: b, headers });
        assert.strictEqual(r.status, 200, p);
        assert.strictEqual(r.headers['content-encoding'], encoding, p);
        assert.strictEqual(r.headers['cache-control'], 'no-cache', p);
        assert.match(r.headers['content-type'], /text\/html/, p);
        assert.match(r.headers.vary, /Accept-Encoding/, p);
        assert.deepStrictEqual(decode(r.body), html, p);
        const cached = await request(p, { baseUrl: b, headers: { ...headers, 'if-none-match': r.headers.etag } });
        assert.strictEqual(cached.status, 304, p);
      }
    }
  } finally {
    await new Promise((r) => s.close(r));
  }
});
