// packages/server/tests/helpers/task-relay.js
// 任务看板测试用的真 relay：真 HTTP + 真 WebSocket 握手 + 真 sql.js 临时库 + 真 tasks.jsonl（临时数据目录）。
// 开发机一端由测试扮演 —— 它就是一条带 x-machine-token 的 WS 连接，收发线上同一套 register / active_sessions /
// agent_* / msg_* 协议（与 agent-messaging.test.js 同一做法）。浏览器是带 JWT 的真 WS 连接。
// 调用前不要先 require 服务端模块：DB_PATH 要先设好（每个测试文件一个进程，各用各的临时目录）。
const http = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = fn();
    if (hit) return hit;
    await sleep(5);
  }
  throw new Error(`超时：${what}`);
}

/**
 * 下面几个 typedef 是给 TypeScript 写的测试看的（docs/typescript.md）：句柄上的方法是对象建好之后才挂上去的，
 * 连接上的 msgs / call / req 也是后挂的，类型检查从代码里推断不出来，只能在这里写明。改这个文件时一起改。
 *
 * 测试里的一条连接：ws 包的 WebSocket，track() 给它挂了收件箱（收到的每条消息解析后依次放进 msgs）。
 * @typedef {import('ws').WebSocket & { msgs: any[] }} TrackedSocket
 *
 * 扮演开发机的连接（h.machine() 的结果）。
 * @typedef {TrackedSocket & {
 *   machineId: string,
 *   call: (fromSessionId: string, type: string, body?: object) => Promise<any>,
 *   sessions: (list: object[]) => Promise<void>,
 *   receipt: (type: string, messageId: string, extra?: object) => void,
 *   deliver: (pred: (m: any) => boolean, what?: string) => Promise<any>,
 * }} MachineSocket
 *
 * 浏览器连接（h.browser() 的结果）。
 * @typedef {TrackedSocket & {
 *   req: (type: string, body?: object, replyTypes?: string[]) => Promise<any>,
 * }} BrowserSocket
 *
 * startTaskRelay() 返回的句柄。
 * @typedef {object} TaskRelay
 * @property {string} dataDir 临时数据目录（users.db、tasks.jsonl 等都在里面）
 * @property {typeof import('../../session-owners.js')} owners
 * @property {typeof import('../../machine-tokens.js')} machineTokens
 * @property {Record<string, string>} tokens machineId → 机器令牌
 * @property {Record<string, string>} jwts 用户名 → 登录后的 JWT
 * @property {TrackedSocket[]} sockets
 * @property {InstanceType<typeof import('../../relay.js').RelayServer>} relay 当前这一个 relay（restart() 之后换成新的）
 * @property {import('node:http').Server} server
 * @property {number} port
 * @property {(machineId: string, sessions: object[], opts?: { capabilities?: string[] }) => Promise<MachineSocket>} machine
 * @property {(username: string, password: string) => Promise<void>} login
 * @property {(username: string, opts?: { ownOnly?: boolean, capabilities?: string[] }) => Promise<BrowserSocket>} browser
 * @property {() => void} closeAll
 * @property {() => Promise<void>} restart
 * @property {() => Promise<void>} stop
 * @property {(method: string, pathname: string, opts?: { token?: string, body?: unknown }) => Promise<{ status: number, body: any }>} request
 */

/**
 * @param {{ users: Array<[string, string, string?]>, machines: string[] }} opts  users: [名字, 密码, 角色]
 * @returns {Promise<TaskRelay>}
 */
async function startTaskRelay(opts) {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-tasks-')));
  try {
    return await openTaskRelay(dataDir, opts);
  } catch (error) {
    fs.rmSync(dataDir, { recursive: true, force: true });
    throw error;
  }
}

async function openTaskRelay(dataDir, { users, machines }) {
  process.env.DB_PATH = path.join(dataDir, 'users.db');
  process.env.JWT_SECRET = 'task-relay-test-secret';
  const WebSocket = require('ws');
  const auth = require('../../auth.js');
  const owners = require('../../session-owners.js');
  const machineTokens = require('../../machine-tokens.js');
  const { app } = require('../../index.js');
  const { RelayServer } = require('../../relay.js');
  for (const [u, p, role] of users) await auth.createUser(u, p, role || null);
  await owners.init();
  await machineTokens.init();
  await require('../../notify-store.js').init();
  await require('../../project-pages.mts').init();
  const tokens = {};
  for (const id of machines) tokens[id] = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: id }).code).machineToken;

  const h = { dataDir, owners, machineTokens, tokens, jwts: {}, sockets: [], relay: null, server: null, port: 0 };

  const connections = new Set();
  async function listen() {
    h.server = http.createServer(app);
    h.server.on('connection', (socket) => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    h.relay = new RelayServer();
    global.relayServer = h.relay;
    h.relay._notifier.init(dataDir);
    h.relay.shows.init(dataDir);
    await h.relay.initTasks(dataDir);
    await h.relay.initMigrations(dataDir);
    h.relay.attachToHttpServer(h.server);
    await once(h.server.listen(0, '127.0.0.1'), 'listening');
    h.port = h.server.address().port;
  }

  function request(method, pathname, { token, body } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const headers = {};
      if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
      if (token) headers.Authorization = `Bearer ${token}`;
      const r = http.request({ host: '127.0.0.1', port: h.port, path: pathname, method, headers }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  }

  function track(ws) {
    ws.msgs = [];
    ws.on('message', (d) => ws.msgs.push(JSON.parse(d)));
    ws.on('error', () => {});
    h.sockets.push(ws);
    return ws;
  }

  /** 扮演一台开发机：握手 → register（能力）→ active_sessions。 */
  h.machine = async (machineId, sessions, { capabilities = ['messaging/1', 'tasks/1', 'stats/1'] } = {}) => {
    const ws = track(new WebSocket(`ws://127.0.0.1:${h.port}/ws`, {
      headers: { 'x-machine-token': tokens[machineId], 'x-machine-id': machineId },
    }));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('close', reject); });
    ws.send(JSON.stringify({ type: 'register', machineId, capabilities }));
    ws.send(JSON.stringify({ type: 'active_sessions', sessions }));
    await waitFor(() => {
      const m = h.relay.machines.get(machineId);
      return m && m.ws.readyState === 1 && m.sessionsKnown && m.sessions.length === sessions.length;
    }, `${machineId} 上线`);
    ws.machineId = machineId;
    let seq = 0;
    ws.call = async (fromSessionId, type, body = {}) => {
      const requestId = `${machineId}-${fromSessionId}-${++seq}-${Math.random().toString(36).slice(2, 6)}`;
      ws.send(JSON.stringify({ type, requestId, fromSessionId, ...body }));
      return waitFor(() => ws.msgs.find((m) => m.type === 'agent_result' && m.requestId === requestId), `${type} 回执`);
    };
    ws.sessions = async (list) => {
      ws.send(JSON.stringify({ type: 'active_sessions', sessions: list }));
      await waitFor(() => JSON.stringify(h.relay.machines.get(machineId)?.sessions) === JSON.stringify(list), `${machineId} 会话更新`);
    };
    ws.receipt = (type, messageId, extra = {}) => ws.send(JSON.stringify({ type, messageId, ...extra }));
    ws.deliver = (pred, what = 'msg_deliver') => waitFor(() => ws.msgs.find((m) => m.type === 'msg_deliver' && pred(m)), what);
    return ws;
  };

  h.login = async (username, password) => {
    h.jwts[username] = (await request('POST', '/api/login', { body: { username, password } })).body.token;
  };

  h.browser = async (username, { ownOnly = false, capabilities = [] } = {}) => {
    const params = new URLSearchParams({ token: h.jwts[username] });
    if (ownOnly) params.set('ownOnly', '1');
    for (const cap of capabilities) params.append('capability', cap);
    const ws = track(new WebSocket(`ws://127.0.0.1:${h.port}/ws?${params}`));
    await waitFor(() => ws.msgs.find((m) => m.type === 'tasks'), `${username} 握手收到 tasks`);
    let seq = 0;
    /** 发一条看板请求，等同 requestId 的 task_result / task_error（或给定的回执类型）。 */
    ws.req = async (type, body = {}, replyTypes = ['task_result', 'task_error']) => {
      const requestId = `${username}-${++seq}`;
      ws.send(JSON.stringify({ type, requestId, ...body }));
      return waitFor(() => ws.msgs.find((m) => replyTypes.includes(m.type) && m.requestId === requestId), `${type} 回执`);
    };
    return ws;
  };

  h.closeAll = () => { for (const ws of h.sockets.splice(0)) ws.terminate(); };

  async function closeServer() {
    h.closeAll();
    h.relay.flushSessionStatus();   // 与 relay 退出时（index.js shutdown → closeAll）一样补写攒着的会话状态
    h.relay._agents.stop();
    h.relay._tasks.stop();
    h.relay._tasks.store.close();
    h.relay._migrations.stop();
    if (!h.server.listening) return;
    const closed = h.server[Symbol.asyncDispose]();
    // Includes upgraded browser sockets and HTTP requests whose response the test is holding.
    for (const socket of connections) socket.destroy();
    await closed;
  }

  /** 模拟 relay 重启：关掉 http 与 relay 的定时器，用同一个数据目录起一个新的。 */
  h.restart = async () => {
    await closeServer();
    await listen();
  };

  h.stop = async () => {
    await closeServer();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };

  h.request = request;
  try {
    await listen();
    for (const [u, p] of users) await h.login(u, p);
  } catch (error) {
    await closeServer();
    throw error;
  }
  return h;
}

/** 测试里的会话行（与 lib/ws-client 的 active_sessions 同形）。 */
const S = (sessionId, extra = {}) => ({ sessionId, cwd: `/w/${sessionId}`, mtime: 1, tool: 'claude', phase: 'idle', agent: 'claude', ...extra });
const to = (machineId, sessionId) => ({ machineId, sessionId });

module.exports = { startTaskRelay, waitFor, sleep, S, to };
