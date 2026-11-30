// tests/helpers/real-relay.js
// 测试用的真 relay：本进程起 http + ws（packages/server/index.js 的 app + RelayServer），sql.js 临时库，
// 真管理员账号、真邀请码换的机器令牌、真 JWT 浏览器连接。调用前不要先 require 服务端模块（DB_PATH 要先设好）。
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

/**
 * @param {{ dataDir: string, machineId: string, admin?: [string, string], tls?: { key: string, cert: string } }} opts
 *   tls：给了就起 https + wss（证书由测试现生成；本助手自己的请求信任这张证书）
 */
async function startRealRelay({ dataDir, machineId, admin = ['admin', 'admin-pass'], tls = null }) {
  process.env.DB_PATH = path.join(dataDir, 'users.db');
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'real-relay-test-secret';
  const auth = require('../../packages/server/auth.js');
  const owners = require('../../packages/server/session-owners.js');
  const pins = require('../../packages/server/session-pins.js');
  const machineTokens = require('../../packages/server/machine-tokens.js');
  const { app } = require('../../packages/server/index.js');
  const { RelayServer } = require('../../packages/server/relay.js');
  await auth.createUser(admin[0], admin[1], 'admin');
  await owners.init();
  await machineTokens.init();
  await pins.init();
  const { machineToken } = machineTokens.redeemInvite(machineTokens.createInvite({ machineId }).code);

  const server = tls ? https.createServer({ key: tls.key, cert: tls.cert }, app) : http.createServer(app);
  const web = tls ? https : http;
  const trust = tls ? { ca: tls.cert } : {};
  const relay = new RelayServer();
  global.relayServer = relay;
  relay.attachToHttpServer(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  function request(method, pathname, { token, body } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const headers = {};
      if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
      if (token) headers.Authorization = `Bearer ${token}`;
      const r = web.request({ host: '127.0.0.1', port, path: pathname, method, headers, ...trust }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  }

  /**
   * 管理员浏览器连接：收下所有下行消息到 ws.msgs。
   * msgs 是后挂到连接上的，TypeScript 写的测试靠这句返回类型认得它（docs/typescript.md）。
   * @returns {Promise<import('ws').WebSocket & { msgs: any[] }>}
   */
  async function openAdminBrowser() {
    const WebSocket = require('ws');
    const token = (await request('POST', '/api/login', { body: { username: admin[0], password: admin[1] } })).body.token;
    const ws = new WebSocket(`${tls ? 'wss' : 'ws'}://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`, trust);
    ws.msgs = [];
    ws.on('message', (d) => ws.msgs.push(JSON.parse(d)));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return ws;
  }

  async function close() {
    relay._agents?.stop();
    for (const m of relay.machines.values()) m.ws.terminate();
    await new Promise((r) => server.close(r));
  }

  return { relay, server, port, machineToken, wsUrl: `${tls ? 'wss' : 'ws'}://127.0.0.1:${port}/ws`, httpBase: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`, request, openAdminBrowser, close };
}

module.exports = { startRealRelay };
