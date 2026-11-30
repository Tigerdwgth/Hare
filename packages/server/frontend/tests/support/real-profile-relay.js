// 测试用的真 relay HTTP 应用（packages/server/index.js + 临时 sql.js 库），只起 HTTP、不起 WebSocket：
// 给「语言偏好跟着账号走」这类只走 /api/* 的前端用例用。写成 JS 是因为前端的类型检查不带 Node 的类型
// （和 real-docs-backend.js 同样的做法），TS 用例经下面的 JSDoc 拿到类型。
//
// 本文件会改 DB_PATH / JWT_SECRET：服务端模块在第一次 require 时就把它们读成常量，所以每个用它的测试文件只调一次 start。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/**
 * @typedef {{ status: number, body: Record<string, unknown> | null }} Reply
 * @typedef {{ method?: string, headers?: Record<string, string>, body?: string }} FetchInit
 * @typedef {{ ok: boolean, status: number, json: () => Promise<Record<string, unknown> | null> }} FetchReply
 */

/**
 * @param {{ users: string[], password: string }} opts
 */
export async function startProfileRelay({ users, password }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-profile-relay-'));
  process.env.DB_PATH = path.join(tmp, 'users.db');
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'profile-relay-test-secret';
  const auth = require('../../../auth.js');
  for (const name of users) await auth.createUser(name, password);
  const { app } = require('../../../index.js');
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());

  /**
   * @param {string} method
   * @param {string} url
   * @param {{ token?: string | null, body?: string | null }} [opts]
   * @returns {Promise<Reply>}
   */
  function request(method, url, { token = null, body = null } = {}) {
    return new Promise((resolve, reject) => {
      /** @type {Record<string, string | number>} */
      const headers = {};
      if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(body); }
      if (token) headers.Authorization = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
      const r = http.request({ host: '127.0.0.1', port, path: url, method, headers }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch { /* 非 JSON（静态页兜底）当空 */ }
          resolve({ status: res.statusCode ?? 0, body: json });
        });
      });
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });
  }

  /** @param {string} username */
  async function tokenOf(username) {
    const res = await request('POST', '/api/login', { body: JSON.stringify({ username, password }) });
    return /** @type {string} */ (res.body?.token);
  }

  /**
   * 给页面用的 fetch：相对路径转给真 relay，应答包成 fetch 的样子。
   * @param {string} url
   * @param {FetchInit} [init]
   * @param {(url: string, body: Record<string, unknown> | null) => Record<string, unknown> | null} [rewrite] 改写应答（模拟旧 relay）
   * @returns {Promise<FetchReply>}
   */
  async function pageFetch(url, init = {}, rewrite = (_u, b) => b) {
    const reply = await request(init.method || 'GET', url, { token: init.headers?.Authorization ?? null, body: init.body ?? null });
    const body = rewrite(url, reply.body);
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, json: async () => body };
  }

  function close() {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }

  return { port, request, tokenOf, pageFetch, close };
}
