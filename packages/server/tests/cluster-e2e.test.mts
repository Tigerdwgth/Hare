// packages/server/tests/cluster-e2e.test.mts
// 多入口 relay（docs/multi-relay.md）真链路：两个真 relay 进程（packages/server/index.js），各自的临时数据目录和 cluster.json。
//   1. a 有数据先当主，b 跟随：经 b 登录、调接口、开 WebSocket 都到了 a；a 写的数据同步到 b；a 的数据目录里没有漏同步的文件；
//   2. a 被杀：b 接任，旧登录照样有效（JWT 密钥同步过来了），a 上建的账号在 b 上能登录；
//   3. a 重新起来：不抢主，跟随 b，经 a 照样能用。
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

const SERVER_DIR = path.resolve(import.meta.dirname, '..');
const SECRET = crypto.randomBytes(24).toString('hex');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-cluster-e2e-'));
const dirs = { a: path.join(ROOT, 'a'), b: path.join(ROOT, 'b') };
const ports = { a: 0, b: 0 };
const procs: Record<string, ChildProcess | null> = { a: null, b: null };
const logs: Record<string, string> = { a: '', b: '' };
type Node = 'a' | 'b';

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
  throw new Error(`超时：${what}${last ? `（${(last as Error).message}）` : ''}\n--- a ---\n${logs.a.slice(-3000)}\n--- b ---\n${logs.b.slice(-3000)}`);
}

function clusterJson(self: Node): string {
  return JSON.stringify({
    self, secret: SECRET, pollMs: 200, failoverMs: 1500, startupMs: 600,
    nodes: [{ id: 'a', url: `http://127.0.0.1:${ports.a}` }, { id: 'b', url: `http://127.0.0.1:${ports.b}` }],
  });
}

function start(node: Node): void {
  const env: NodeJS.ProcessEnv = { ...process.env, DB_PATH: path.join(dirs[node], 'users.db'), PORT: String(ports[node]), HOST: '127.0.0.1' };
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

const sha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

before(async () => {
  ports.a = await freePort();
  ports.b = await freePort();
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

test('a 被杀：b 接任，旧登录照样有效，a 上建的账号能在 b 上登录', async () => {
  await kill('a');
  await until(async () => (await status('b')).role === 'leader', 'b 接任');
  const profile = await until(() => me('b', aliceToken), '旧登录在 b 上有效');
  assert.equal(profile.username, 'alice');
  const bobToken = await until(() => login('b', 'bob', 'secret-bob'), 'bob 在 b 上登录');
  assert.equal((await me('b', bobToken)).username, 'bob');
  assert.match(logs.b, /a 失联，本节点接任/);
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
  // daemon 换连到 a（跟随者）：入口跟着转给 a，经 a 再到主 b
  entryTarget = 'a';
  const entryToken = await until(() => viaEntry('alice', 'secret-alice'), '经入口（连着 a）登录');
  assert.equal(typeof (await entryWebSocket(entryToken)).type, 'string');
});
