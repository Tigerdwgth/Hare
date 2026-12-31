// 开发机自带的 Dashboard 入口（lib/relay-entry.mts，docs/multi-relay.md 第 7 节）。
// 经入口到真 relay 集群的整条链路在 packages/server/tests/cluster-e2e.test.mts；这里测入口自己的判断：
// 地址换算、本机是不是 relay 节点、没有目标 / 目标连不上时怎么回。
import os from 'node:os';
import { httpsEntry } from '../lib/https-entry.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { once } from 'node:events';
import WebSocket, { WebSocketServer } from 'ws';
import { RelayEntry, httpOrigin, localAddresses, runsRelayLocally } from '../lib/relay-entry.mts';
import { freePort } from './helpers/free-port.mts';
import { makeCert } from '../packages/server/tests/helpers/local-https.mts';

test('httpOrigin：daemon 连的 ws(s) 地址换成入口要转去的 http(s) 地址', () => {
  assert.equal(httpOrigin('ws://100.64.0.1:3000/ws'), 'http://100.64.0.1:3000');
  assert.equal(httpOrigin('wss://relay.example.com/ws?x=1'), 'https://relay.example.com');
  assert.equal(httpOrigin('http://100.64.0.1:3000'), null);
  assert.equal(httpOrigin('不是地址'), null);
  assert.equal(httpOrigin(null), null);
});

test('runsRelayLocally：集群里有一台就在本机（任一网卡地址或 localhost）就不开入口', () => {
  const local = localAddresses({
    lo0: [{ address: '127.0.0.1', family: 'IPv4' } as never],
    utun4: [{ address: '100.64.0.7', family: 'IPv4' } as never, { address: 'fd7a:115c:a1e0::7', family: 'IPv6' } as never],
  });
  assert.equal(runsRelayLocally(['ws://100.64.0.1:3000/ws', 'ws://100.64.0.7:3000/ws'], local), true);
  assert.equal(runsRelayLocally(['ws://[fd7a:115c:a1e0::7]:3000/ws'], local), true);
  assert.equal(runsRelayLocally(['ws://localhost:3000/ws'], local), true);
  assert.equal(runsRelayLocally(['ws://100.64.0.1:3000/ws', 'wss://relay.example.com/ws'], local), false);
});

test('还不知道转给谁：接口回 503 relay_switching，WebSocket 升级回 503', async () => {
  const entry = new RelayEntry({ target: () => null });
  const url = await entry.listen({ host: '127.0.0.1', port: 0 });
  try {
    const r = await fetch(`${url}api/me`);
    assert.equal(r.status, 503);
    assert.equal((await r.json()).code, 'relay_switching');
    const ws = new WebSocket(`${url!.replace(/^http/, 'ws')}ws`);
    const [err] = await once(ws, 'error') as [Error];
    assert.match(err.message, /503/);
  } finally { entry.close(); }
});

test('升级被拒的那一刻对端断开：入口不退出，下一个请求照常应答', async () => {
  const entry = new RelayEntry({ target: () => null });
  const url = await entry.listen({ host: '127.0.0.1', port: 0 });
  try {
    const { port } = new URL(url!);
    for (let i = 0; i < 50; i++) {
      const socket = net.connect(Number(port), '127.0.0.1');
      socket.on('error', () => {});
      await once(socket, 'connect');
      socket.write('GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n', () => socket.resetAndDestroy());
      await once(socket, 'close');
    }
    assert.equal((await fetch(`${url}api/me`)).status, 503);
  } finally { entry.close(); }
});

test('配了 https 地址：http 打开页面跳过去，经 https 转进来的页面、接口、WebSocket 照常', async () => {
  const relay = http.createServer((req, res) => { res.end(req.url); });
  const wss = new WebSocketServer({ server: relay });
  wss.on('connection', (socket) => socket.send('hello'));
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const entry = new RelayEntry({
    target: () => `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}`, httpsPage: 'https://workbox.example.com:3443',
  });
  const url = await entry.listen({ host: '127.0.0.1', port: 0 });
  try {
    const open = (to: string, headers = {}) => fetch(url + to, { redirect: 'manual', headers: { accept: 'text/html', ...headers } });
    const jump = await open('?open=a%3A%3Ab');
    assert.equal(jump.status, 302);
    assert.equal(jump.headers.get('location'), 'https://workbox.example.com:3443/?open=a%3A%3Ab');
    assert.equal(await (await open('m', { 'x-forwarded-proto': 'https' })).text(), '/m');
    assert.equal(await (await open('api/me')).text(), '/api/me');
    const ws = new WebSocket(`${url!.replace(/^http/, 'ws')}ws`);
    assert.equal(String((await once(ws, 'message') as [Buffer])[0]), 'hello');
    ws.close();
  } finally {
    entry.close();
    wss.close();
    relay.close();
  }
});

test('https 地址配错：直接报错', () => {
  for (const bad of ['http://workbox.example.com', 'https://workbox.example.com/path', 'workbox', 443]) {
    assert.throws(() => httpsEntry({ httpsEntry: bad }), /must be an HTTPS origin/);
  }
  assert.equal(httpsEntry({ httpsEntry: '' }), null);
  assert.equal(httpsEntry({ httpsEntry: 'https://workbox.example.com:3443' }), 'https://workbox.example.com:3443');
});

test('转给的 relay 连不上：接口回 502；换到活着的那台后接口和 WebSocket 原样转过去（请求头只多一个 relay 的地址）', async () => {
  const dead = `http://127.0.0.1:${await freePort()}`;
  const seen: http.IncomingHttpHeaders[] = [];
  const relay = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ path: req.url }));
  });
  const wss = new WebSocketServer({ server: relay });
  wss.on('connection', (socket, req) => socket.send(JSON.stringify({ type: 'hello', path: req.url })));
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const live = `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}`;

  let target = dead;
  const entry = new RelayEntry({ target: () => target });
  const url = await entry.listen({ host: '127.0.0.1', port: 0 });
  try {
    assert.equal((await fetch(`${url}api/me`)).status, 502);
    target = live;
    const r = await fetch(`${url}api/me?x=1`, { headers: { authorization: 'Bearer t' } });
    assert.deepEqual(await r.json(), { path: '/api/me?x=1' });
    assert.equal(seen.at(-1)?.authorization, 'Bearer t');
    assert.equal(seen.at(-1)?.['x-hare-cluster-via'], undefined, '入口不是集群节点，不带 via 头');
    assert.equal(seen.at(-1)?.['x-hare-relay'], live, '页面的网址是入口，relay 要知道自己的');
    const ws = new WebSocket(`${url!.replace(/^http/, 'ws')}ws?token=t`);
    const [first] = await once(ws, 'message') as [Buffer];
    assert.deepEqual(JSON.parse(String(first)), { type: 'hello', path: '/ws?token=t' });
    ws.close();
  } finally {
    entry.close();
    wss.close();
    relay.close();
  }
});

test('请求体分块、方法是 GET / DELETE 的请求：整个转成一个请求，体里写着的另一个请求不算数，后面的人各拿到自己的回答', async () => {
  const seen: string[] = [];
  const relay = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    seen.push(`${req.method} ${req.url} ${body.split('\r\n')[0]}`.trim());
    res.end(req.url);
  });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const entry = new RelayEntry({ target: () => `http://127.0.0.1:${(relay.address() as net.AddressInfo).port}` });
  const url = await entry.listen({ host: '127.0.0.1', port: 0 });
  try {
    const inner = 'POST /api/login HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n';
    for (const method of ['GET', 'DELETE']) {
      const socket = net.connect(Number(new URL(url!).port), '127.0.0.1');
      socket.write(`${method} /api/me HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${inner.length.toString(16)}\r\n${inner}\r\n0\r\n\r\n`);
      await once(socket, 'data');
      socket.destroy();
      for (const path of ['api/one', 'api/two', 'api/three']) assert.equal(await (await fetch(url + path)).text(), `/${path}`);
    }
    const others = ['GET /api/one', 'GET /api/two', 'GET /api/three'], first = inner.split('\r\n')[0];
    assert.deepEqual(seen, [`GET /api/me ${first}`, ...others, `DELETE /api/me ${first}`, ...others]);
  } finally {
    entry.close();
    relay.close();
  }
});

test('配了 https 地址、只监听别的网卡地址：127.0.0.1 上与 https 相同的端口也能用，关掉入口一起关', async (t) => {
  const lan = Object.values(os.networkInterfaces()).flat().find((a) => a?.family === 'IPv4' && !a.internal)?.address;
  if (!lan) { t.skip('这台机器只有回环地址'); return; }
  const port = await freePort();
  const answer = (): Promise<number | string> => fetch(`http://127.0.0.1:${port}/api/me`).then((r) => r.status, () => 'refused');
  for (const httpsPage of [`https://workbox.example.com:${port}`, null]) {
    const entry = new RelayEntry({ target: () => null, httpsPage });
    await entry.listen({ host: lan, port: 0 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(await answer(), httpsPage ? 503 : 'refused');
    entry.close();
    if (httpsPage) assert.equal(await answer(), 'refused');
  }
});

test('relay 是 https：用开发机的名字打开入口时，证书也按 relay 的名字核对', async () => {
  const { key, cert } = makeCert(['localhost']);
  const relay = https.createServer({ key, cert }, (req, res) => { res.end(`${req.headers.host}${req.url}`); });
  relay.listen(0, '127.0.0.1');
  await once(relay, 'listening');
  const { port } = relay.address() as net.AddressInfo;
  let target = `https://localhost:${port}`;
  const entry = new RelayEntry({ target: () => target, tls: { ca: cert } });
  const url = await entry.listen({ host: '127.0.0.1', port: 0 });
  const open = async (): Promise<[number | undefined, string]> => {
    const [res] = await once(http.get(`${url}api/me`, { headers: { host: 'workbox:7383' } }), 'response') as [http.IncomingMessage];
    let body = '';
    for await (const chunk of res) body += chunk;
    return [res.statusCode, body];
  };
  try {
    assert.deepEqual(await open(), [200, 'workbox:7383/api/me'], 'Host 头还是浏览器打开的那个');
    target = `https://127.0.0.1:${port}`;   // 证书里没有这个地址
    assert.equal((await open())[0], 502);
  } finally {
    entry.close();
    relay.close();
  }
});

test('relay 的地址是 IPv6：接口和 WebSocket 照样转过去', async (t) => {
  if (!Object.values(os.networkInterfaces()).flat().some((a) => a?.address === '::1')) { t.skip('这台机器没有 IPv6'); return; }
  const relay = http.createServer((req, res) => res.end(req.url));
  const wss = new WebSocketServer({ server: relay });
  wss.on('connection', (socket, req) => socket.send(String(req.url)));
  relay.listen(0, '::1');
  await once(relay, 'listening');
  const entry = new RelayEntry({ target: () => httpOrigin(`ws://[::1]:${(relay.address() as net.AddressInfo).port}/ws`) });
  const url = await entry.listen({ host: '127.0.0.1', port: 0 });
  try {
    assert.equal(await (await fetch(`${url}api/me`)).text(), '/api/me');
    const ws = new WebSocket(`${url!.replace(/^http/, 'ws')}ws?token=t`);
    const [first] = await once(ws, 'message') as [Buffer];
    assert.equal(String(first), '/ws?token=t');
    ws.close();
  } finally {
    entry.close();
    wss.close();
    relay.close();
  }
});
