// tests/direct-terminal.test.mts
// 终端直连在开发机这一端（lib/direct-terminal.mts）与入场票（lib/direct-ticket.mts）。
// 直连服务是真的：监听 127.0.0.1 的真端口，用真 ws 客户端连；写进会话的字节由替身记下来。
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { signTicket, verifyTicket, newTicketKey, isDirectUrl, TICKET_TTL_MS } from '../lib/direct-ticket.mts';
import { DirectTerminalServer, tailnetAddress } from '../lib/direct-terminal.mts';

const MACHINE = 'workbox';

test('票：签了能验；改一个字节、换钥匙、过期、缺字段都不认', () => {
  const key = newTicketKey();
  const t = { machineId: MACHINE, sessionId: 'build', subId: 'sub-1', exp: 1_000 + TICKET_TTL_MS };
  const token = signTicket(key, t);
  assert.deepEqual(verifyTicket(key, token, 1_000), t);
  assert.equal(verifyTicket(newTicketKey(), token, 1_000), null, '别的钥匙签的');
  const [body, sig] = token.split('.') as [string, string];
  const forged = Buffer.from(JSON.stringify({ ...t, sessionId: 'other' })).toString('base64url');
  assert.equal(verifyTicket(key, `${forged}.${sig}`, 1_000), null, '换了负载、签名还是旧的');
  assert.equal(verifyTicket(key, `${body}.${sig.slice(0, -2)}`, 1_000), null, '签名被截短');
  assert.equal(verifyTicket(key, token, t.exp + 1), null, '过期');
  assert.equal(verifyTicket(key, signTicket(key, { ...t, subId: '' }), 1_000), null, '缺字段');
  for (const junk of [undefined, '', 'abc', '.', `${body}.`, 42]) assert.equal(verifyTicket(key, junk, 1_000), null);
});

test('直连地址只认 ws:// / wss:// 带主机和端口的根路径', () => {
  for (const ok of ['ws://100.64.1.2:7682/', 'wss://box.example.ts.net:8443/', 'wss://box.example.ts.net/']) assert.equal(isDirectUrl(ok), true, ok);
  for (const bad of ['http://100.64.1.2:7682/', 'ws://u:p@h:1/', 'ws://h:1/x', 'ws://h:1/?a', 'javascript:alert(1)', 7])
    assert.equal(isDirectUrl(bad), false, String(bad));
});

test('tailnet 地址：只取 100.64.0.0/10 的 IPv4，回环与普通内网不算', () => {
  const v4 = (address: string, internal = false) => ({ address, family: 'IPv4' as const, internal, netmask: '', mac: '', cidr: null });
  assert.equal(tailnetAddress({ lo0: [v4('127.0.0.1', true)], en0: [v4('192.168.1.20')], utun4: [v4('100.101.102.103')] }), '100.101.102.103');
  assert.equal(tailnetAddress({ en0: [v4('100.63.255.1'), v4('100.128.0.1')] }), null, '100.64/10 之外的 100.x 不算');
  assert.equal(tailnetAddress({}), null);
});

// ── 直连服务 ─────────────────────────────────────────────

let server: DirectTerminalServer | null = null;
const clients: WebSocket[] = [];

afterEach(async () => {
  for (const c of clients.splice(0)) c.terminate();
  await server?.stop();
  server = null;
});

interface Client {
  ws: WebSocket;
  msgs: Record<string, unknown>[];
  send(m: object): void;
  next(type: string): Promise<Record<string, unknown>>;
}

async function connect(url: string): Promise<Client> {
  const ws = new WebSocket(url);
  clients.push(ws);
  const msgs: Record<string, unknown>[] = [];
  const taken = new WeakSet<object>();   // next() 交出去过的消息，不再交第二次
  const waiters: [string, (m: Record<string, unknown>) => void][] = [];
  ws.on('message', raw => {
    const m = JSON.parse(raw.toString()) as Record<string, unknown>;
    msgs.push(m);
    const i = waiters.findIndex(([type]) => type === m.type);
    if (i >= 0) { taken.add(m); waiters.splice(i, 1)[0]![1](m); }
  });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return {
    ws, msgs,
    send: m => ws.send(JSON.stringify(m)),
    // 等不到就报错，别让测试一直挂着（node --test 默认不限时）
    next: type => new Promise((resolve, reject) => {
      const seen = msgs.find(m => m.type === type && !taken.has(m));
      if (seen) { taken.add(seen); resolve(seen); return; }
      const timer = setTimeout(() => reject(new Error(`等不到 ${type}`)), 3_000);
      waiters.push([type, m => { clearTimeout(timer); resolve(m); }]);
    }),
  };
}

const settle = () => new Promise(resolve => setTimeout(resolve, 50));

async function start(options: { firstSubscribeMs?: number; heartbeatMs?: number } = {}) {
  const written: [string, string][] = [];
  server = new DirectTerminalServer({ ...options, machineId: MACHINE, write: (sessionId, data) => { written.push([sessionId, Buffer.from(data, 'base64').toString()]); } });
  const urls = await server.listen({ host: '127.0.0.1' });
  const key = newTicketKey();
  server.setKey(key, 'relay-1');
  const ticket = (sessionId: string, subId: string, extra = {}) =>
    signTicket(key, { machineId: MACHINE, sessionId, subId, exp: Date.now() + TICKET_TTL_MS, ...extra });
  return { url: urls[0] as string, urls, written, ticket, key };
}

test('端口被占：listen 报错，不带走进程；不写端口就由系统分配', async () => {
  server = new DirectTerminalServer({ machineId: MACHINE, write: () => {} });
  const [url] = await server.listen({ host: '127.0.0.1' });
  assert.equal(new URL(url!).port, String(server.port));
  const second = new DirectTerminalServer({ machineId: MACHINE, write: () => {} });
  await assert.rejects(second.listen({ host: '127.0.0.1', port: server.port }), { code: 'EADDRINUSE' });
});

test('监听：报出的地址就是实际端口；普通 HTTP 请求回 426', async () => {
  const { urls } = await start();
  assert.equal(urls.length, 1);
  assert.match(urls[0] as string, /^ws:\/\/127\.0\.0\.1:\d+\/$/);
  const res = await fetch((urls[0] as string).replace('ws://', 'http://'));
  assert.equal(res.status, 426);
});

test('凭票订阅：只收到自己订阅的会话的输出；敲的键按订阅写进对应会话', async () => {
  const { url, written, ticket } = await start();
  const a = await connect(url);
  a.send({ type: 'subscribe', subId: 'sa', ticket: ticket('build', 'sa') });
  assert.deepEqual(await a.next('subscribed'), { type: 'subscribed', subId: 'sa', sessionId: 'build' });
  assert.equal(server!.subscriberCount('build'), 1);

  server!.output('build', Buffer.from('hello').toString('base64'));
  server!.output('other', Buffer.from('secret').toString('base64'));
  const data = await a.next('pty_data');
  assert.deepEqual(data, { type: 'pty_data', machineId: MACHINE, sessionId: 'build', data: Buffer.from('hello').toString('base64') });
  await settle();
  assert.equal(a.msgs.filter(m => m.type === 'pty_data').length, 1, '没订阅的会话一个字节也不给');

  a.send({ type: 'terminal_input', subId: 'sa', data: Buffer.from('ls\r').toString('base64') });
  a.send({ type: 'terminal_input', subId: 'nope', data: Buffer.from('rm\r').toString('base64') });
  await settle();
  assert.deepEqual(written, [['build', 'ls\r']], '没订阅过的订阅号写不进任何会话');
});

test('票不对一律不认：别的机器的、订阅号对不上的、过期的、伪造的', async () => {
  const { url, ticket } = await start();
  const c = await connect(url);
  const cases = [
    ['s1', ticket('build', 's1', { machineId: 'laptop-a' })],
    ['s2', ticket('build', 'other-sub')],
    ['s3', ticket('build', 's3', { exp: Date.now() - 1 })],
    ['s4', signTicket(newTicketKey(), { machineId: MACHINE, sessionId: 'build', subId: 's4', exp: Date.now() + 10_000 })],
  ] as const;
  for (const [subId, t] of cases) {
    c.send({ type: 'subscribe', subId, ticket: t });
    assert.deepEqual(await c.next('subscribe_error'), { type: 'subscribe_error', subId, code: 'ticket_invalid' });
  }
  assert.equal(server!.subscriberCount('build'), 0);
});

test('别的连接拿同一个订阅号：不认（订阅号不能被抢）；输入也写不进去', async () => {
  const { url, written, ticket } = await start();
  const a = await connect(url);
  const b = await connect(url);
  const t = ticket('build', 'sa');
  a.send({ type: 'subscribe', subId: 'sa', ticket: t });
  await a.next('subscribed');
  b.send({ type: 'subscribe', subId: 'sa', ticket: t });
  assert.equal((await b.next('subscribe_error')).code, 'ticket_invalid');
  b.send({ type: 'terminal_input', subId: 'sa', data: Buffer.from('x').toString('base64') });
  await settle();
  assert.deepEqual(written, []);
});

test('relay 收回订阅（direct_close）：浏览器收到 direct_closed，之后的输出不再给它', async () => {
  const { url, ticket } = await start();
  const a = await connect(url);
  a.send({ type: 'subscribe', subId: 'sa', ticket: ticket('build', 'sa') });
  await a.next('subscribed');
  server!.close('sa', 'released');
  assert.deepEqual(await a.next('direct_closed'), { type: 'direct_closed', subId: 'sa', code: 'released' });
  server!.output('build', Buffer.from('late').toString('base64'));
  await settle();
  assert.equal(a.msgs.some(m => m.type === 'pty_data'), false);
  assert.equal(server!.subscriberCount('build'), 0);
});

test('收回之后同一张票（30 秒内仍未过期）再订阅不认；direct_close 先于 subscribe 到也不认', async () => {
  const { url, ticket } = await start();
  const a = await connect(url);
  const t = ticket('build', 'sa');
  a.send({ type: 'subscribe', subId: 'sa', ticket: t });
  await a.next('subscribed');
  server!.close('sa', 'revoked');
  await a.next('direct_closed');
  a.send({ type: 'subscribe', subId: 'sa', ticket: t });
  assert.deepEqual(await a.next('subscribe_error'), { type: 'subscribe_error', subId: 'sa', code: 'ticket_invalid' });

  server!.close('sb', 'revoked');   // 票签了还没用就被收回
  a.send({ type: 'subscribe', subId: 'sb', ticket: ticket('build', 'sb') });
  assert.equal((await a.next('subscribe_error')).code, 'ticket_invalid');
  assert.equal(server!.subscriberCount('build'), 0);
});

test('票一次性：订阅过的连接走了，别的连接拿同一张票也进不来；原连接退订后重订可以', async () => {
  const { url, ticket } = await start();
  const a = await connect(url);
  const t = ticket('build', 'sa');
  a.send({ type: 'subscribe', subId: 'sa', ticket: t });
  await a.next('subscribed');
  a.send({ type: 'unsubscribe', subId: 'sa' });
  a.send({ type: 'subscribe', subId: 'sa', ticket: t });
  await a.next('subscribed');
  a.ws.close();
  for (let i = 0; i < 40 && server!.subscriberCount('build'); i++) await settle();
  const b = await connect(url);
  b.send({ type: 'subscribe', subId: 'sa', ticket: t });
  assert.equal((await b.next('subscribe_error')).code, 'ticket_invalid');
  assert.equal(server!.subscriberCount('build'), 0);
});

test('退订与断线都摘掉订阅；同一个 relay 换钥匙时旧票还认一次，relay 换了进程则全部断开', async () => {
  const { url, ticket, key } = await start();
  const a = await connect(url);
  a.send({ type: 'subscribe', subId: 'sa', ticket: ticket('build', 'sa') });
  await a.next('subscribed');
  a.send({ type: 'unsubscribe', subId: 'sa' });
  await settle();
  assert.equal(server!.subscriberCount('build'), 0);

  // daemon 重连同一个 relay：新钥匙，刚签出去的旧票照样认
  server!.setKey(newTicketKey(), 'relay-1');
  a.send({ type: 'subscribe', subId: 'sb', ticket: ticket('build', 'sb') });
  await a.next('subscribed');
  // relay 重启（进程编号变了）：之前的订阅全部作废
  server!.setKey(newTicketKey(), 'relay-2');
  assert.deepEqual(await a.next('direct_closed'), { type: 'direct_closed', subId: 'sb', code: 'relay_restarted' });
  assert.equal(server!.subscriberCount('build'), 0);
  assert.ok(key);

  const b = await connect(url);
  const t2 = ticket('build', 'sc');
  b.send({ type: 'subscribe', subId: 'sc', ticket: t2 });
  assert.equal((await b.next('subscribe_error')).code, 'ticket_invalid', '两把钥匙之前的旧票不再认');
  b.ws.close();
});

test('浏览器断线：它的订阅随连接摘掉', async () => {
  const { url, ticket } = await start();
  const a = await connect(url);
  a.send({ type: 'subscribe', subId: 'sa', ticket: ticket('build', 'sa') });
  await a.next('subscribed');
  a.ws.close();
  for (let i = 0; i < 40 && server!.subscriberCount('build'); i++) await settle();
  assert.equal(server!.subscriberCount('build'), 0);
});

test('应用层心跳：浏览器发 ping 回 pong（浏览器发不了协议层 ping，换网后靠它认出死连接）', async () => {
  const { url } = await start();
  const a = await connect(url);
  a.send({ type: 'ping' });
  assert.deepEqual(await a.next('pong'), { type: 'pong' });
});

/** 等连接被服务端断开；超时报错。 */
const closed = (ws: WebSocket, ms = 10_000) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('连接没有被断开')), ms);
  ws.once('close', () => { clearTimeout(timer); resolve(); });
});

test('只发不收的连接：回执或输出积到上限就断开，不会一直占着 daemon 的内存', async () => {
  const { url, ticket } = await start();
  // 没有票：每条坏订阅回一条带订阅号的错误
  const flood = await connect(url);
  flood.ws.pause();
  for (let i = 0; i < 80_000; i++) flood.send({ type: 'subscribe', subId: 'x'.repeat(256), ticket: 'bad' });
  const resumed = setTimeout(() => flood.ws.resume(), 1_500);   // 不读的一端看不到断开，过一会儿放开
  await closed(flood.ws);
  clearTimeout(resumed);
  assert.ok(flood.msgs.length < 80_000, `积着的回执没有全发出来（收到 ${flood.msgs.length} 条）`);

  // 有票的观众停止读：输出积到上限，这条订阅摘掉
  const viewer = await connect(url);
  viewer.send({ type: 'subscribe', subId: 'sv', ticket: ticket('build', 'sv') });
  await viewer.next('subscribed');
  viewer.ws.pause();
  const mib = Buffer.alloc(1024 * 1024).toString('base64');
  for (let i = 0; i < 30; i++) { server!.output('build', mib); await settle(); if (!server!.subscriberCount('build')) break; }
  assert.equal(server!.subscriberCount('build'), 0);
});

test('一直没有凭票订阅成功的连接到点断开（发 ping 不算）；订阅过的连接退订后照留', async () => {
  const { url, ticket } = await start({ firstSubscribeMs: 300 });
  const page = await connect(url);
  page.send({ type: 'subscribe', subId: 'sp', ticket: ticket('build', 'sp') });
  await page.next('subscribed');
  page.send({ type: 'unsubscribe', subId: 'sp' });
  const idle = await connect(url);
  idle.send({ type: 'ping' });
  await idle.next('pong');
  await closed(idle.ws, 2_000);
  await new Promise(resolve => setTimeout(resolve, 400));
  page.send({ type: 'ping' });
  await page.next('pong');
});

test('慢网络上一大段文字还在来：pong 排在它后面也不断开；什么都不来的才断', async () => {
  const { url, ticket, written } = await start({ heartbeatMs: 150 });
  const slow = new WebSocket(url, { autoPong: false }), silent = new WebSocket(url, { autoPong: false });
  clients.push(slow, silent);
  const open = (ws: WebSocket) => new Promise(resolve => ws.once('open', resolve));
  const gone = new Promise(resolve => silent.once('close', resolve));
  await Promise.all([open(slow), open(silent)]);
  slow.send(JSON.stringify({ type: 'subscribe', subId: 'sub-slow', ticket: ticket('build', 'sub-slow') }));
  await new Promise(resolve => slow.once('message', resolve));
  const line = JSON.stringify({ type: 'terminal_input', subId: 'sub-slow', data: 'QUJD'.repeat(20) });
  for (const part of line) {   // 一条消息拆成一百多片，前后一秒多
    slow.send(part, { fin: false });
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  slow.send('', { fin: true });
  await gone;
  for (let i = 0; i < 100 && !written.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(written.length, 1);
  assert.equal(slow.readyState, WebSocket.OPEN);
});

test('只发协议层 ping、不收 pong 的连接：待发的 pong 有上限（ws >= 8.23，GHSA-37g9-w4hg-h9qr）', async () => {
  const { url } = await start();
  const { ws } = await connect(url);
  let pongs = 0;
  ws.on('pong', () => { pongs++; });
  ws.pause();
  const payload = Buffer.alloc(125);
  const sent = 60_000;
  for (let i = 0; i < sent; i++) ws.ping(payload);
  await new Promise(resolve => setTimeout(resolve, 1_000));
  ws.resume();
  await new Promise(resolve => setTimeout(resolve, 1_000));
  assert.ok(pongs < sent / 2, `收到 ${pongs} 个 pong`);
});
