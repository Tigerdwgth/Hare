// tests/relay-list.test.mts
// 多入口 relay 的 daemon 一侧（lib/relay-list.mts，docs/multi-relay.md 第 6 节）：
//   - relay_hello 的 cluster 字段 → WebSocket 地址表（主在最前、沿用配置里的路径），落盘、按配置的地址作废；
//   - 真 WsClient：配置里那台连不上时换到地址表里的下一台；连上后按新的地址表、主在最前重连。
// 本文件改了 HOME / HARE_HOME，单独成文件（node --test 每个文件一个进程）。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';
import { RelayList, urlsFromHint } from '../lib/relay-list.mts';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-relaylist-')));
process.env.HOME = path.join(root, 'home');
process.env.HARE_HOME = path.join(root, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(root, 'ipc');
delete process.env.TAILSCALE_SOCKS5;
fs.mkdirSync(process.env.HOME, { recursive: true });
fs.mkdirSync(process.env.HARE_HOME, { recursive: true });
// WsClient 连上后会扫 zmx 会话：用私有 socket 目录，不碰本机真会话
const iso = createIsolatedZmx('hare-rl-');
if (iso) iso.useInProcess();

const require = createRequire(import.meta.url);
const { WsClient } = require('../lib/ws-client');
const { PtyManager } = require('../lib/pty-manager');

after(() => {
  iso?.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

test('地址表：主在最前，沿用配置的路径，http→ws / https→wss，不合法的项丢掉', () => {
  const hint = {
    leader: 'b',
    nodes: [{ id: 'a', url: 'http://10.0.0.1:3000' }, { id: 'b', url: 'https://relay.example.com' }, { id: 'c', url: 'ftp://x' }, null, { id: 'd' }],
  };
  assert.deepEqual(urlsFromHint(hint, 'ws://10.0.0.1:3000/proxy/ws'), ['wss://relay.example.com/proxy/ws', 'ws://10.0.0.1:3000/proxy/ws']);
  assert.deepEqual(urlsFromHint(undefined, 'ws://h/ws'), []);
  assert.deepEqual(urlsFromHint({ nodes: 'x' }, 'ws://h/ws'), []);
});

test('地址表落盘：同一个配置地址读回来；配置换了作废', () => {
  const file = path.join(root, 'relays-unit.json');
  const list = new RelayList(file, 'ws://h1:3000/ws');
  assert.deepEqual(list.candidates(), ['ws://h1:3000/ws']);
  list.learn({ leader: 'b', nodes: [{ id: 'a', url: 'http://h1:3000' }, { id: 'b', url: 'http://h2:3000' }] });
  assert.deepEqual(list.candidates(), ['ws://h2:3000/ws', 'ws://h1:3000/ws']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(new RelayList(file, 'ws://h1:3000/ws').candidates(), ['ws://h2:3000/ws', 'ws://h1:3000/ws']);
  assert.deepEqual(new RelayList(file, 'ws://other:3000/ws').candidates(), ['ws://other:3000/ws']);
});

async function deadPort(): Promise<number> {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = (s.address() as net.AddressInfo).port;
  s.close();
  await once(s, 'close');
  return port;
}

test('真 WsClient：配置里那台连不上就换地址表里的下一台；连上后按 relay 给的新表、主在最前重连', { skip: iso ? false : '本机没有 zmx' }, async () => {
  const dead = await deadPort();
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  const live = (wss.address() as net.AddressInfo).port;
  const configured = `ws://127.0.0.1:${dead}/ws`;
  const file = path.join(process.env.HARE_HOME as string, 'relays.json');
  // 上次连上时 relay 告诉过的地址表（配置里那台排第一，现在它挂了）
  fs.writeFileSync(file, JSON.stringify({ configured, urls: [configured, `ws://127.0.0.1:${live}/ws`] }));

  const conns: { ws: WebSocket; url: string }[] = [];
  const registers: unknown[] = [];
  wss.on('connection', (ws, req) => {
    conns.push({ ws, url: req.url || '' });
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type !== 'register') return;
      registers.push(msg);
      // 这台现在是主：地址表里它排第一
      ws.send(JSON.stringify({ type: 'relay_hello', capabilities: [], cluster: { leader: 'live', nodes: [{ id: 'dead', url: `http://127.0.0.1:${dead}` }, { id: 'live', url: `http://127.0.0.1:${live}` }] } }));
    });
  });
  const pty = new PtyManager();
  const fast = { baseMs: 50, capMs: 100, restartWindowMs: 50, rejectedBaseMs: 1000, rejectedCapMs: 1000, stableMs: 30_000 };
  const client = new WsClient({
    url: configured, machineToken: 't', machineId: 'workbox', defaultWorkDir: process.env.HOME, ptyManager: pty,
    relayListFile: file, reconnect: { policy: fast },
  });
  const until = async (cond: () => boolean, what: string) => {
    const end = Date.now() + 10_000;
    while (!cond()) {
      if (Date.now() > end) throw new Error(`超时：${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  // 开发机入口（lib/relay-entry.mts）靠这两样：每次 relay_hello 都回调；relayUrl 是此刻连着的那台
  const hellos: string[] = [];
  client.onRelayHello(() => hellos.push(client.relayUrl));
  try {
    client.connect();
    await until(() => registers.length === 1, '换到第二台并 register');
    assert.equal(conns[0]?.url, '/ws');
    await until(() => hellos.length === 1, '收到 relay_hello');
    assert.deepEqual(hellos, [`ws://127.0.0.1:${live}/ws`]);
    await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).urls[0] === `ws://127.0.0.1:${live}/ws`, '新地址表落盘、主在最前');
    // 主重启：断开后第一次就连主（不再先去试挂掉的那台）
    conns[0]?.ws.close(1012, 'service restart');
    await until(() => registers.length === 2, '重连到主');
  } finally {
    client.disconnect();
    pty.destroyAll();
    for (const c of conns) c.ws.terminate();
    await new Promise((r) => wss.close(() => r(undefined)));
  }
});

test('真 WsClient：配置里那台接了连接却不应答握手（进程卡住），到时限就换下一台', { skip: iso ? false : '本机没有 zmx' }, async (t) => {
  let asked = 0;
  const silent = net.createServer((socket) => { asked++; socket.on('error', () => {}); t.after(() => socket.destroy()); }).listen(0, '127.0.0.1');
  t.after(() => silent.close());
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  t.after(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); });
  await Promise.all([once(silent, 'listening'), once(wss, 'listening')]);
  const [configured, live] = [silent, wss].map(s => `ws://127.0.0.1:${(s.address() as net.AddressInfo).port}/ws`) as [string, string];
  const file = path.join(process.env.HARE_HOME as string, 'silent-relays.json');
  fs.writeFileSync(file, JSON.stringify({ configured, urls: [configured, live] }));

  const pty = new PtyManager();
  const client = new WsClient({
    url: configured, machineToken: 't', machineId: 'workbox', defaultWorkDir: process.env.HOME, ptyManager: pty,
    relayListFile: file, handshakeTimeout: 300,
  });
  t.after(() => { client.disconnect(); pty.destroyAll(); });
  const connected = once(wss, 'connection', { signal: AbortSignal.timeout(20_000) });
  client.connect();
  await connected;
  assert.equal(asked, 1);
  assert.equal(client.relayUrl, live);
});
