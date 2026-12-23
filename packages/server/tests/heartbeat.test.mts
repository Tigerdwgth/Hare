// packages/server/tests/heartbeat.test.mts
// relay 的心跳（relay.js 的 _startHeartbeat）：真 relay、真 ws 客户端，中间隔一个限速的 TCP 转发，时长按比例缩短。
//   - 大文件上传 / 大文档下载把 pong / ping 堵在后面：连接不断，数据收全；
//   - 不读数据、一直主动发 pong 的浏览器：积压到上限就断开，心跳拦不住它；
//   - 对端真的不动了：没有积压的很快断开，有积压的最多等到 busyMs。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { once } from 'node:events';
import { test, before, after } from 'node:test';
import WebSocket from 'ws';
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor } = taskRelay;
const BYTES_PER_MS = 4_000;
const PAYLOAD = 8_000_000;

let h: Awaited<ReturnType<typeof startTaskRelay>>;
let proxy: net.Server;
before(async () => {
  h = await startTaskRelay({ users: [['alice', 'alice-pass']], machines: ['workbox'] });
  Object.assign((h.relay as unknown as { _heartbeat: object })._heartbeat, { pingMs: 200, pongMs: 100, drainBytesPerSec: 1_000_000, busyMs: 6_000 });
  proxy = net.createServer((client) => {
    const relay = net.connect(h.port, '127.0.0.1');
    for (const [from, to] of [[client, relay], [relay, client]] as const) {
      from.on('data', (chunk) => {
        from.pause();
        to.write(chunk);
        setTimeout(() => from.resume(), chunk.length / BYTES_PER_MS);
      });
      from.on('close', () => to.destroy());
      from.on('error', () => to.destroy());
    }
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
});
after(async () => { proxy.close(); await h.stop(); });

async function connect() {
  const { port } = proxy.address() as net.AddressInfo;
  const known = new Set(h.relay.browsers.keys());
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(h.jwts.alice!)}`, { perMessageDeflate: false });
  h.sockets.push(ws as (typeof h.sockets)[number]);
  await once(ws, 'open');
  const browser = await waitFor(() => [...h.relay.browsers].find(([id]) => !known.has(id))?.[1], '浏览器登记');
  return { ws, browser };
}

test('上传比心跳时限慢得多：连接不断，整条消息收到', async () => {
  const { ws, browser } = await connect();
  const received = once(browser.ws, 'message') as Promise<[Buffer]>;
  const started = Date.now();
  ws.send(JSON.stringify({ type: 'nothing', data: 'x'.repeat(PAYLOAD) }));
  const outcome = await Promise.race([received, once(ws, 'close').then(() => null)]);
  assert.ok(outcome, '传到一半被断开');
  assert.ok(outcome[0].length > PAYLOAD);
  assert.ok(Date.now() - started > 1_000, '传输确实跨过了几次心跳');
  ws.terminate();
});

test('下载比心跳时限慢得多：连接不断，整条消息收到', async () => {
  const { ws, browser } = await connect();
  const received = new Promise<number>((resolve) => ws.on('message', (d: Buffer) => { if (d.length > 1_000_000) resolve(d.length); }));
  browser.ws.send(randomBytes(PAYLOAD));
  const outcome = await Promise.race([received, once(ws, 'close').then(() => 0)]);
  assert.equal(outcome, PAYLOAD);
  ws.terminate();
});

test('对端不动了：没有积压的很快断开；有积压的按积压多等，也不超过上限', async () => {
  const idle = await connect();
  idle.ws.pause();
  const t0 = Date.now();
  await once(idle.browser.ws, 'close');
  assert.ok(Date.now() - t0 < 1_500, `${Date.now() - t0}ms`);

  Object.assign((h.relay as unknown as { _heartbeat: object })._heartbeat, { busyMs: 1_000 });
  const stalled = await connect();
  stalled.ws.pause();
  stalled.browser.ws.send(randomBytes(30_000_000));
  const t1 = Date.now();
  await once(stalled.browser.ws, 'close');
  const took = Date.now() - t1;
  assert.ok(took > 700 && took < 3_000, `${took}ms`);
});

test('不读数据、一直主动发 pong 的浏览器：终端输出积到上限就断开', async () => {
  h.owners.setOwner('workbox', 'main', 'alice');
  Object.assign((h.relay as unknown as { _heartbeat: object })._heartbeat, { pongMs: 2_000, busyMs: 4_000 });
  const machine = await h.machine('workbox', [{ sessionId: 'main' }]);
  const { ws, browser } = await connect();
  ws.send(JSON.stringify({ type: 'open_terminal', machineId: 'workbox', sessionId: 'main', cols: 80, rows: 24 }));
  await waitFor(() => machine.msgs.find(m => m.type === 'pty_open'), 'pty_open');
  ws.pause();
  const alive = setInterval(() => ws.pong(), 20);
  try {
    let gone = false;
    browser.ws.once('close', () => { gone = true; });
    const frame = JSON.stringify({ type: 'pty_data', sessionId: 'main', data: randomBytes(6_000_000).toString('base64') });
    let sent = 0;
    for (; sent < 20 && !gone; sent++) {
      await new Promise<void>((resolve, reject) => machine.send(frame, e => { if (e) reject(e); else resolve(); }));
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    await waitFor(() => gone, '积压超过上限的连接被断开');
    assert.ok(sent > 5, `发了 ${sent} 段就断开，正常的大回执也会被断`);
  } finally { clearInterval(alive); }
});
