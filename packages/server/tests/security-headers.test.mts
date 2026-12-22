// packages/server/tests/security-headers.test.mts
// Dashboard 的安全头（static-assets.js 的 PAGE_SECURITY_HEADERS，index.js 的全局中间件）：真 relay（helpers/task-relay.js）、真 HTTP。
// 页面与 /api 都带；/preview 保留它自己的那套隔离头（site-preview-http.mts），不被全局的覆盖。
import assert from 'node:assert/strict';
import http from 'node:http';
import { test, before, after } from 'node:test';
import taskRelay from './helpers/task-relay.js';
import staticAssets from '../static-assets.js';
import { SECURITY_HEADERS as PREVIEW_HEADERS } from '../site-preview-http.mts';

const { startTaskRelay } = taskRelay;
const { PAGE_SECURITY_HEADERS } = staticAssets;

let h: Awaited<ReturnType<typeof startTaskRelay>>;
before(async () => { h = await startTaskRelay({ users: [['alice', 'alice-pass']], machines: [] }); });
after(() => h.stop());

function get(path: string, method = 'GET'): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: h.port, path, method }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('页面、SPA 深链接、/api（含 401 / 404 / POST）都带安全头', async () => {
  for (const [path, method] of [['/', 'GET'], ['/some/spa/route', 'GET'], ['/m', 'GET'], ['/api/me', 'GET'], ['/api/build', 'GET'], ['/api/login', 'POST']]) {
    const r = await get(path, method);
    for (const [k, v] of Object.entries(PAGE_SECURITY_HEADERS)) assert.equal(r.headers[k.toLowerCase()], v, `${method} ${path} ${k}`);
  }
});

test('/preview：仍是它自己的隔离头（沙箱 CSP、no-referrer），不带只许同源嵌入的那两条', async () => {
  const r = await get('/preview/not-a-token/index.html');
  assert.equal(r.status, 404);
  for (const [k, v] of Object.entries(PREVIEW_HEADERS)) assert.equal(r.headers[k.toLowerCase()], v, k);
  assert.equal(r.headers['x-frame-options'], undefined);
});
