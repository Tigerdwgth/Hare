// tests/helpers/real-relay.js
// 测试用的真 relay：本进程起 http + ws（packages/server/index.js 的 app + RelayServer），sql.js 临时库，
// 真管理员账号、真邀请码换的机器令牌、真 JWT 浏览器连接。调用前不要先 require 服务端模块（DB_PATH 要先设好）。
const http = require('node:http');
const path = require('node:path');

/**
 * @param {{ dataDir: string, machineId: string, admin?: [string, string] }} opts
 */
async function startRealRelay({ dataDir, machineId, admin = ['admin', 'admin-pass'] }) {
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

  const server = http.createServer(app);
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
      const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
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
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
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

  return { relay, port, machineToken, wsUrl: `ws://127.0.0.1:${port}/ws`, request, openAdminBrowser, close };
}

module.exports = { startRealRelay };
