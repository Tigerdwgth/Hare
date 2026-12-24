// packages/server/tests/cluster-e2e.test.mts
// 多入口 relay（docs/multi-relay.md）真链路：两个真 relay 进程（packages/server/index.js），各自的临时数据目录和 cluster.json。
//   1. a 有数据先当主，b 跟随：经 b 登录、调接口、开 WebSocket 都到了 a；a 写的数据同步到 b；a 的数据目录里没有漏同步的文件；
//   2. a 被杀：b 接任，旧登录照样有效（JWT 密钥同步过来了），a 上建的账号在 b 上能登录；
//   3. a 重新起来：不抢主，跟随 b，经 a 照样能用。
//   4. 可接任的开发机（docs/multi-relay.md 第 8 节）：管理员标了 laptop-c → 主让它自检 → 它报能跑 → 主把它写进成员名单、发加入配置
//      （带密钥）；没标的 laptop-x 报能跑也拿不到。c 用这份配置起 relay 节点：两台固定节点都认它、它同步到数据；固定节点全挂了它接任。
//   5. 接任时数据载入失败（b 上的 project-folders.json 是更新的版本写的）：b 退出，重启后不再抢，a 接任，b 原来的数据留在备份里。
//   6. 手机 App 的通知连接（docs/notifications.md 第 7 节）：直接连主、经跟随者、经开发机入口都通；主被杀后同一张票在接任的那台上可用，
//      清单还在、serverId 不变。
// 全程还挂着一个开发机自带的 Dashboard 入口（lib/relay-entry.mts，docs/multi-relay.md 第 7 节），转给「daemon 此刻连着的那台」
// （这里用 entryTarget 代替 daemon 的连接）：连着跟随者也好、主也好，经入口登录、开页面、开 WebSocket 都通。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { parseClusterConfig, signRequest } from '../cluster-config.mts';
import { LOCAL_FILES, SYNCED_FILES } from '../cluster-sync.mts';
import { RelayEntry } from '../../../lib/relay-entry.mts';
import { writeNodeFiles } from '../../../lib/relay-node.mts';

const SERVER_DIR = path.resolve(import.meta.dirname, '..');
const SECRET = crypto.randomBytes(24).toString('hex');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-cluster-e2e-'));
const dirs = { a: path.join(ROOT, 'a'), b: path.join(ROOT, 'b'), c: path.join(ROOT, 'c') };
const ports = { a: 0, b: 0, c: 0 };
const procs: Record<string, ChildProcess | null> = { a: null, b: null, c: null };
const logs: Record<string, string> = { a: '', b: '', c: '' };
type Node = 'a' | 'b' | 'c';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = (s.address() as net.AddressInfo).port;
  s.close();
  return port;
}

async function until<T>(fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, what: string, ms = 20000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) { last = e; }
    await sleep(100);
  }
  throw new Error(`超时：${what}${last ? `（${(last as Error).message}）` : ''}\n--- a ---\n${logs.a.slice(-3000)}\n--- b ---\n${logs.b.slice(-3000)}\n--- c ---\n${logs.c.slice(-3000)}`);
}

function clusterJson(self: Node): string {
  return JSON.stringify({
    self, secret: SECRET, pollMs: 200, failoverMs: 1500, startupMs: 600,
    nodes: [{ id: 'a', url: `http://127.0.0.1:${ports.a}` }, { id: 'b', url: `http://127.0.0.1:${ports.b}` }],
  });
}

function start(node: Node): void {
  const env: NodeJS.ProcessEnv = { ...process.env, DB_PATH: path.join(dirs[node], 'users.db'), PORT: String(ports[node]), HOST: '127.0.0.1' };
  env.HARE_HTTPS_ENTRY = `https://${node}.example.com:3443`;
  delete env.JWT_SECRET;
  delete env.MACHINE_TOKENS;
  const child = spawn(process.execPath, ['index.js'], { cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.on('data', (c) => { logs[node] += c; });
  child.stderr?.on('data', (c) => { logs[node] += c; });
  procs[node] = child;
}

async function kill(node: Node): Promise<void> {
  const child = procs[node];
  if (!child || child.exitCode !== null) return;
  child.kill('SIGKILL');
  await once(child, 'exit');
  procs[node] = null;
}

async function status(node: Node): Promise<{ role: string; leader: string | null; term: number }> {
  const cfg = parseClusterConfig(JSON.parse(clusterJson(node === 'a' ? 'b' : 'a')));
  const r = await fetch(`http://127.0.0.1:${ports[node]}/api/cluster/status`, {
    headers: { 'x-hare-cluster': signRequest(cfg, 'GET', '/api/cluster/status') },
  });
  return r.json();
}

async function login(node: Node, username: string, password: string): Promise<string> {
  const r = await fetch(`http://127.0.0.1:${ports[node]}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }),
  });
  if (r.status !== 200) throw new Error(`登录 ${r.status}`);
  return (await r.json()).token;
}

async function me(node: Node, token: string): Promise<{ username: string; role: string }> {
  const r = await fetch(`http://127.0.0.1:${ports[node]}/api/me`, { headers: { authorization: `Bearer ${token}` } });
  if (r.status !== 200) throw new Error(`/api/me ${r.status}`);
  return r.json();
}

// 开发机入口：转给 entryTarget 那台
let entryTarget: Node = 'b';
const entry = new RelayEntry({ target: () => `http://127.0.0.1:${ports[entryTarget]}` });
let entryUrl = '';

async function viaEntry(username: string, password: string): Promise<string> {
  const r = await fetch(`${entryUrl}api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }),
  });
  if (r.status !== 200) throw new Error(`经入口登录 ${r.status}`);
  const token = (await r.json()).token as string;
  const profile = await fetch(`${entryUrl}api/me`, { headers: { authorization: `Bearer ${token}` } });
  if (profile.status !== 200) throw new Error(`经入口 /api/me ${profile.status}`);
  assert.equal((await profile.json()).username, username);
  return token;
}

/** 经入口开浏览器的 WebSocket，收到 relay 发来的第一条消息 */
async function entryWebSocket(token: string): Promise<{ type: string }> {
  const ws = new WebSocket(`${entryUrl.replace(/^http/, 'ws')}ws?token=${encodeURIComponent(token)}`);
  try {
    return JSON.parse(await new Promise<string>((resolve, reject) => {
      ws.once('message', (m) => resolve(String(m)));
      ws.once('error', reject);
    }));
  } finally { ws.close(); }
}

interface Notice { sessionId: string; kind: string; at: number }

/** 手机 App 的通知连接：票只在请求头里。返回第一份清单和断开的时刻；握手被拒时抛错。 */
async function notifyStream(origin: string, token: string): Promise<{ ws: WebSocket; items: Notice[]; closed: Promise<unknown> }> {
  const ws = new WebSocket(`${origin.replace(/^http/, 'ws').replace(/\/$/, '')}/api/notify/ws`, { headers: { authorization: `Bearer ${token}` } });
  const closed = new Promise(resolve => ws.once('close', resolve));
  const first = await new Promise<string>((resolve, reject) => {
    ws.once('message', (m) => resolve(String(m)));
    ws.once('error', reject);
  });
  const msg = JSON.parse(first);
  assert.equal(msg.type, 'notify_snapshot');
  return { ws, items: msg.items, closed };
}

/** 页面连上后第一条消息里报的服务器编号与各入口。 */
async function server(origin: string, token: string): Promise<{ serverId: string; entries: string[] }> {
  const ws = new WebSocket(`${origin.replace(/^http/, 'ws').replace(/\/$/, '')}/ws?token=${encodeURIComponent(token)}`);
  try {
    const whoami = JSON.parse(await new Promise<string>((resolve, reject) => {
      ws.once('message', (m) => resolve(String(m)));
      ws.once('error', reject);
    }));
    assert.equal(whoami.type, 'whoami');
    return { serverId: whoami.serverId, entries: whoami.entries };
  } finally { ws.close(); }
}

const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

before(async () => {
  ports.a = await freePort();
  ports.b = await freePort();
  ports.c = await freePort();
  for (const n of ['a', 'b'] as Node[]) {
    fs.mkdirSync(dirs[n]);
    fs.writeFileSync(path.join(dirs[n], 'cluster.json'), clusterJson(n));
  }
  // a 是原来的单机 relay：已经有账号
  execFileSync(process.execPath, ['-e', "require('./auth').createUser('alice', 'secret-alice', 'admin').then(() => process.exit(0))"], {
    cwd: SERVER_DIR, env: { ...process.env, DB_PATH: path.join(dirs.a, 'users.db') },
  });
  start('a');
  start('b');
  entryUrl = must(await entry.listen({ host: '127.0.0.1', port: 0 }));
});

function must<T>(v: T | null): T { if (v === null) throw new Error('入口没开'); return v; }

after(async () => {
  entry.close();
  await kill('a');
  await kill('b');
  await kill('c');
  fs.rmSync(ROOT, { recursive: true, force: true });
});

let aliceToken = '';

test('a 当主、b 跟随：经 b 登录、调接口、开 WebSocket 都到 a；数据同步到 b', async () => {
  await until(async () => (await status('a')).role === 'leader', 'a 当主');
  await until(async () => { const s = await status('b'); return s.role === 'follower' && s.leader === 'a'; }, 'b 跟随 a');

  aliceToken = await until(() => login('b', 'alice', 'secret-alice'), '经 b 登录');
  assert.deepEqual((({ username, role }) => ({ username, role }))(await me('b', aliceToken)), { username: 'alice', role: 'admin' });
  const created = await fetch(`http://127.0.0.1:${ports.b}/api/admin/users`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
    body: JSON.stringify({ username: 'bob', password: 'secret-bob' }),
  });
  assert.equal(created.status, 200);

  // 浏览器的 WebSocket 经 b 连到 a：握手鉴权由 a 做，a 发来的第一条消息经 b 原样到达
  const ws = new WebSocket(`ws://127.0.0.1:${ports.b}/ws?token=${encodeURIComponent(aliceToken)}`);
  const first = new Promise<string>((resolve, reject) => {
    ws.once('message', (m) => resolve(String(m)));
    ws.once('error', reject);
  });
  const msg = JSON.parse(await first);
  assert.equal(typeof msg.type, 'string');
  ws.close();
  // 票不对：a 在升级前回 HTTP 401，经 b 原样转到客户端（不是 101 之后再 4001）
  const bad = new WebSocket(`ws://127.0.0.1:${ports.b}/ws?token=not-a-jwt`);
  const refused = await new Promise<string>((resolve) => {
    bad.once('open', () => resolve('opened'));
    bad.once('error', (e) => resolve(e.message));
  });
  assert.match(refused, /Unexpected server response: 401/);
  // 页面与 /assets 的安全头：b 本机出的资源同样带
  const hdr = await fetch(`http://127.0.0.1:${ports.b}/api/build`);
  assert.equal(hdr.headers.get('x-frame-options'), 'SAMEORIGIN');
  await hdr.arrayBuffer();

  // 页面资源：带哈希的 /assets/* 本机 dist 里有就由 b 自己出（不经 a）；没有的、入口页仍转给 a
  const asset = fs.readdirSync(path.join(import.meta.dirname, '..', 'frontend', 'dist', 'assets')).find((f) => f.endsWith('.js'));
  assert.ok(asset, 'dist 里有构建产物');
  const local = await fetch(`http://127.0.0.1:${ports.b}/assets/${asset}`, { headers: { 'accept-encoding': 'br' } });
  assert.equal(local.status, 200);
  assert.equal(local.headers.get('x-hare-asset-node'), 'b', '由 b 本机出');
  assert.equal(local.headers.get('content-encoding'), 'br', '预压缩协商照旧');
  assert.equal(local.headers.get('x-content-type-options'), 'nosniff', 'b 本机出的资源也带安全头');
  await local.arrayBuffer();
  const missing = await fetch(`http://127.0.0.1:${ports.b}/assets/not-built-here-0000.js`);
  assert.equal(missing.headers.get('x-hare-asset-node'), null, 'b 没有的转给 a');
  await missing.arrayBuffer();
  const entry = await fetch(`http://127.0.0.1:${ports.b}/`);
  assert.equal(entry.status, 200);
  assert.equal(entry.headers.get('x-hare-asset-node'), null, '入口页仍由主出');
  await entry.text();

  // 强制 https：http 打开页面跳到「自己这台入口」的 https 地址，路径和查询串带着；经 https 转进来的、接口、命令行照常
  const open = (node: Node, url: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${ports[node]}${url}`, {
    redirect: 'manual', headers: { accept: 'text/html,application/xhtml+xml', ...headers },
  });
  for (const node of ['a', 'b'] as Node[]) {
    const jump = await open(node, '/m?open=workbox%3A%3Anotes');
    assert.equal(jump.status, 302);
    assert.equal(jump.headers.get('location'), `https://${node}.example.com:3443/m?open=workbox%3A%3Anotes`);
    const secure = await open(node, '/', { 'x-forwarded-proto': 'https' });
    assert.equal(secure.status, 200, `经 ${node} 的 https 打开：不再跳，跟随者转给主也不会被主跳走`);
    assert.match(await secure.text(), /<html/i);
    assert.equal((await open(node, '/api/build')).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${ports[node]}/`)).status, 200, '不是浏览器打开页面（没有 text/html）');
  }

  // 开发机入口连着跟随者 b：页面、登录、WebSocket 都经 b 到 a（入口不带 via 头，跟随者照常转给主）
  entryTarget = 'b';
  const page = await fetch(entryUrl);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<html/i);
  const entryToken = await until(() => viaEntry('alice', 'secret-alice'), '经入口（连着 b）登录');
  assert.equal(typeof (await entryWebSocket(entryToken)).type, 'string');

  // a 的数据（含刚建的 bob）同步到 b
  await until(() => fs.existsSync(path.join(dirs.b, 'users.db')) && sha(path.join(dirs.b, 'users.db')) === sha(path.join(dirs.a, 'users.db')), 'users.db 同步到 b');
  assert.ok(fs.existsSync(path.join(dirs.b, 'jwt-secret')));
  assert.equal(fs.readFileSync(path.join(dirs.b, 'jwt-secret'), 'utf8'), fs.readFileSync(path.join(dirs.a, 'jwt-secret'), 'utf8'));
  // 主写出来的每个数据文件都在同步名单（或明确不同步的名单）里：relay 新加数据文件忘了登记，这里会挂
  const known = new Set([...SYNCED_FILES, ...LOCAL_FILES]);
  const unknown = fs.readdirSync(dirs.a).filter((f) => !known.has(f));
  assert.deepEqual(unknown, [], `a 的数据目录里有没登记的文件：${unknown.join(', ')}`);
});

const origin = (node: Node) => `http://127.0.0.1:${ports[node]}`;
let known: { serverId: string; entries: string[] };
let notice: Notice;
let streams: Array<Awaited<ReturnType<typeof notifyStream>>>;

test('手机 App 的通知连接：直接连主、经跟随者、经开发机入口，清单和 serverId 都一样', async () => {
  // a 的账号库是先建账号、后启动的：serverId 用的密钥在第一次启动时才生成，b 可能先同步过一份没有它的库
  known = await server(origin('a'), aliceToken);
  assert.match(known.serverId, /^[A-Za-z0-9_-]{16}$/);
  assert.deepEqual(known.entries, [origin('a'), origin('b')]);
  assert.deepEqual(await server(origin('b'), aliceToken), known);
  assert.deepEqual(await server(entryUrl, aliceToken), known);

  const workbox = await machine('workbox', await enroll(aliceToken, 'workbox'));
  assert.equal((await api('b', 'POST', '/api/session-owners', aliceToken, { machineId: 'workbox', sessionId: 'notes', owner: 'alice' })).status, 200);
  workbox.ws.send(JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'notes', cwd: '/work/notes', agent: 'claude', phase: 'waiting' }] }));
  notice = await until(async () => {
    const s = await notifyStream(origin('a'), aliceToken);
    s.ws.close();
    return s.items[0];
  }, '清单里有 notes');
  assert.deepEqual([notice.sessionId, notice.kind], ['notes', 'permission']);

  streams = await Promise.all([origin('a'), origin('b'), entryUrl].map(o => notifyStream(o, aliceToken)));
  for (const s of streams) assert.deepEqual(s.items, [notice]);
  await assert.rejects(notifyStream(origin('b'), 'not-a-ticket'), /Unexpected server response: 401/);
  await until(() => fs.existsSync(path.join(dirs.b, 'session-status.json'))
    && ['users.db', 'session-status.json'].every(f => sha(path.join(dirs.b, f)) === sha(path.join(dirs.a, f))), '会话状态同步到 b');
});

test('a 被杀：b 接任，旧登录照样有效，a 上建的账号能在 b 上登录', async () => {
  await kill('a');
  await until(async () => (await status('b')).role === 'leader', 'b 接任');
  const profile = await until(() => me('b', aliceToken), '旧登录在 b 上有效');
  assert.equal(profile.username, 'alice');
  const bobToken = await until(() => login('b', 'bob', 'secret-bob'), 'bob 在 b 上登录');
  assert.equal((await me('b', bobToken)).username, 'bob');
  assert.match(logs.b, /a 失联，本节点接任/);
  // 通知连接：原来三条都断了；同一张票在 b 上直接可用，经入口也行。workbox 还没重连，它的会话照样在清单里
  await Promise.all(streams.map(s => s.closed));
  for (const o of [origin('b'), entryUrl]) {
    const s = await notifyStream(o, aliceToken);
    assert.deepEqual(s.items, [notice]);
    s.ws.close();
  }
  assert.deepEqual(await server(origin('b'), aliceToken), known, 'serverId 不变');
  assert.deepEqual(await server(origin('b'), bobToken), { serverId: known.serverId, entries: [] }, '各节点的地址只告诉管理员');
  // 入口连着的 b 现在是主：照样能用
  const entryToken = await until(() => viaEntry('bob', 'secret-bob'), '经入口（连着新主 b）登录');
  assert.equal(typeof (await entryWebSocket(entryToken)).type, 'string');
});

test('a 重新起来：不抢主，跟随 b，经 a 照样能用', async () => {
  start('a');
  await until(async () => { const s = await status('a'); return s.role === 'follower' && s.leader === 'b'; }, 'a 跟随 b');
  assert.equal((await status('b')).role, 'leader');
  const token = await until(() => login('a', 'bob', 'secret-bob'), '经 a 登录（转给 b）');
  assert.equal((await me('a', token)).username, 'bob');
  assert.equal((await status('a')).term, (await status('b')).term, '跟随者记下的届数和主一致');
  const stream = await notifyStream(origin('a'), aliceToken);
  assert.deepEqual(stream.items, [notice]);
  stream.ws.close();
  assert.deepEqual(await server(origin('a'), aliceToken), known, '换过主再回来，serverId 不变');
  // daemon 换连到 a（跟随者）：入口跟着转给 a，经 a 再到主 b
  entryTarget = 'a';
  const entryToken = await until(() => viaEntry('alice', 'secret-alice'), '经入口（连着 a）登录');
  assert.equal(typeof (await entryWebSocket(entryToken)).type, 'string');
});

// ── 4. 可接任的开发机 ─────────────────────────────────────────────────

const api = (node: Node, method: string, p: string, token: string, body?: unknown) => fetch(`http://127.0.0.1:${ports[node]}${p}`, {
  method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

/** 用邀请码给一台开发机签出机器令牌（hare join 走的同一对接口） */
async function enroll(token: string, machineId: string): Promise<string> {
  const invite = await (await api('a', 'POST', '/api/machines/invite', token, { machineId })).json();
  const joined = await fetch(`http://127.0.0.1:${ports.a}/api/machines/join`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: invite.code }),
  });
  assert.equal(joined.status, 200);
  return (await joined.json()).machineToken;
}

/** 以开发机身份连上来（经跟随者 a，到主 b），声明能跑 relay 节点；收到的消息都记下 */
async function machine(machineId: string, machineToken: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${ports.a}/ws`, { headers: { 'x-machine-token': machineToken, 'x-machine-id': machineId } });
  const got: Array<Record<string, unknown>> = [];
  ws.on('message', (m) => got.push(JSON.parse(String(m))));
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'register', machineId, defaultWorkDir: '/tmp', capabilities: ['relay-node/1'] }));
  return { ws, got, of: (type: string) => got.filter((m) => m.type === type) };
}

test('可接任的开发机：标了才拿到加入配置；加入后两台都认它、它同步到数据；固定节点全挂了它接任', async () => {
  const admin = await until(() => login('a', 'alice', 'secret-alice'), '管理员经 a 登录');
  const c = await machine('laptop-c', await enroll(admin, 'laptop-c'));
  const x = await machine('laptop-x', await enroll(admin, 'laptop-x'));
  await until(async () => (await (await api('a', 'GET', '/api/machines', admin)).json()).machines.filter((m: { online: boolean }) => m.online).length === 2, '两台开发机在线');

  // 没标的机器自己说能跑：拿不到加入配置
  x.ws.send(JSON.stringify({ type: 'relay_node_status', state: 'ready', url: 'http://127.0.0.1:1' }));
  // 标 laptop-c：主让它自检
  const flagged = await api('a', 'PUT', '/api/machines/laptop-c/relay-standby', admin, { enabled: true });
  assert.equal(flagged.status, 200);
  await until(() => c.of('relay_node_prepare').length === 1, 'laptop-c 收到自检');
  c.ws.send(JSON.stringify({ type: 'relay_node_status', state: 'ready', url: `http://127.0.0.1:${ports.c}` }));
  const join = await until(() => c.of('relay_node_join')[0], 'laptop-c 收到加入配置');
  const config = join.config as { self: string; secret: string; members: Array<{ machineId: string }> };
  assert.equal(config.self, 'm-laptop-c');
  assert.equal(config.secret, SECRET);
  assert.deepEqual(config.members.map((m) => m.machineId), ['laptop-c']);
  assert.equal(x.of('relay_node_join').length, 0, '没标的机器拿不到密钥');
  // 加入前就连着的开发机重新拿到地址表（里面有 c），固定节点全挂了它才知道能换到 c
  await until(() => x.of('relay_hello').some((h) => (h.cluster as { nodes: Array<{ id: string }> } | undefined)?.nodes.some((n) => n.id === 'm-laptop-c')), 'laptop-x 收到带 c 的地址表');
  assert.equal(x.of('relay_node_prepare').length, 0);

  // daemon 写节点文件（lib/relay-node.mts 同一个函数），起 relay 节点
  writeNodeFiles(dirs.c, config);
  assert.equal(fs.statSync(path.join(dirs.c, 'cluster.json')).mode & 0o777, 0o600);
  start('c');
  await until(async () => { const s = await status('c'); return s.role === 'follower' && s.leader === 'b'; }, 'c 跟随 b');
  // 成员名单同步到了固定节点 a：a 认 c 的签名
  await until(() => fs.existsSync(path.join(dirs.a, 'cluster-members.json')), '成员名单同步到 a');
  const cCfg = parseClusterConfig(JSON.parse(fs.readFileSync(path.join(dirs.c, 'cluster.json'), 'utf8')));
  const asC = await fetch(`http://127.0.0.1:${ports.a}/api/cluster/status`, { headers: { 'x-hare-cluster': signRequest(cCfg, 'GET', '/api/cluster/status') } });
  assert.equal(asC.status, 200, 'a 认 c 的签名');
  await until(() => fs.existsSync(path.join(dirs.c, 'users.db')) && sha(path.join(dirs.c, 'users.db')) === sha(path.join(dirs.b, 'users.db')), 'users.db 同步到 c');
  const listed = (await (await api('a', 'GET', '/api/machines', admin)).json()).machines.find((m: { machineId: string }) => m.machineId === 'laptop-c');
  assert.equal(listed.relayStandby, true);
  assert.equal(listed.relayNode.member, true);
  c.ws.send(JSON.stringify({ type: 'relay_node_status', state: 'running', url: `http://127.0.0.1:${ports.c}` }));
  c.ws.close();
  x.ws.close();

  // 两台固定节点都挂了：c 接任，账号都在
  await kill('a');
  await kill('b');
  await until(async () => (await status('c')).role === 'leader', 'c 接任');
  const token = await until(() => login('c', 'bob', 'secret-bob'), 'bob 在 c 上登录');
  assert.equal((await me('c', token)).username, 'bob');
});

test('接任时数据载不进来：进程退出；重新拉起后不抢着接任，让给别的节点，原来的数据覆盖前先备份', async () => {
  await kill('c');
  const folders = path.join(dirs.b, 'project-folders.json');
  const unreadable = JSON.stringify({ version: 999 });
  fs.writeFileSync(folders, unreadable);
  logs.a = logs.b = '';
  start('b');
  const child = procs.b as ChildProcess;
  await until(() => child.exitCode !== null, 'b 接任失败后退出');
  assert.equal(child.exitCode, 75);
  assert.match(logs.b, /接任失败，不再当主/);
  // a 的数据没问题，排名也在前，但先后与排名无关：b 先起来，看到 a 之前、之后都不接任
  start('b');
  await until(async () => (await status('b')).role === 'candidate', 'b 重新起来');
  start('a');
  await until(async () => (await status('a')).role === 'leader', 'a 接任');
  await until(async () => (await status('b')).leader === 'a', 'b 跟随 a');
  const token = await until(() => login('b', 'bob', 'secret-bob'), '经 b 登录（转给 a）');
  assert.equal((await me('b', token)).username, 'bob');
  const root = path.join(dirs.b, 'cluster-backup');
  await until(() => fs.existsSync(root) && fs.readdirSync(root).some((d) => fs.existsSync(path.join(root, d, 'project-folders.json'))
    && fs.readFileSync(path.join(root, d, 'project-folders.json'), 'utf8') === unreadable), 'b 原来的数据在备份里');
});
