// tests/ws-client-stats.test.js
// 负载上报（docs/agent-tasks.md 4.1 / 7.2 节）：真 WsClient + 真采集器 + 本地真 ws 服务端充当 relay。
// 只把周期缩短（15s / 60s → 毫秒级）以免测试太慢，节奏判定与采集都是生产代码。
// 本文件改了 HOME / HARE_HOME，单独成文件（node --test 每个文件一个进程）。
const assert = require('node:assert');
const { test, after, mock } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const realCpus = os.cpus().length;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-wsstats-')));
process.env.HOME = path.join(root, 'home');
process.env.HARE_HOME = path.join(root, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(root, 'ipc');
delete process.env.TAILSCALE_SOCKS5;
fs.mkdirSync(process.env.HOME, { recursive: true });
// WsClient 连上后会扫 zmx 会话，因此测试和 daemon 共用私有 socket 目录。
const iso = createIsolatedZmx('hare-wss-');
if (iso) iso.useInProcess();

const WebSocket = require('ws');
const { WsClient, STATS_INTERVAL, STATS_HEARTBEAT, AGENT_VERSION_REFRESH } = require('../lib/ws-client');
const { PtyManager } = require('../lib/pty-manager');
const { statsChanged, AGENT_CLIS } = require('../lib/machine-stats');

after(() => {
  if (iso) iso.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

/** 本地真 ws 服务端 + 真 WsClient。received 里每条都带服务端收到的时刻 _rx。 */
async function startRelay(stats) {
  const wss = new WebSocket.Server({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const received = [];
  const sockets = [];
  wss.on('connection', (s) => {
    sockets.push(s);
    s.on('message', (raw) => received.push({ ...JSON.parse(raw.toString()), _rx: Date.now(), _conn: sockets.length }));
  });
  const pty = new PtyManager();
  const client = new WsClient({
    url: `ws://127.0.0.1:${wss.address().port}`, machineToken: 't', machineId: 'm-stats',
    defaultWorkDir: process.env.HOME, ptyManager: pty, stats,
  });
  client.connect();
  const waitFor = async (pred, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const hit = received.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('等待超时');
  };
  const close = async () => {
    client.disconnect();
    pty.destroyAll();
    await new Promise((r) => wss.close(r));
  };
  return { wss, sockets, received, client, waitFor, close };
}

async function until(cond, ms) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const statsMsgs = (received, conn) => received.filter((m) => m.type === 'machine_stats' && (conn === undefined || m._conn === conn));

test('默认节奏：15 秒采、60 秒保底、agent 版本每小时', () => {
  assert.strictEqual(STATS_INTERVAL, 15_000);
  assert.strictEqual(STATS_HEARTBEAT, 60_000);
  assert.strictEqual(AGENT_VERSION_REFRESH, 3_600_000);
});

test('register 声明 stats/1（没挂消息模块时不声明 messaging/1、tasks/1）；machine_stats 字段齐全、数值合理', async () => {
  const relay = await startRelay({ intervalMs: 300, heartbeatMs: 1200 });
  try {
    const reg = await relay.waitFor((m) => m.type === 'register');
    assert.ok(reg.capabilities.includes('stats/1'));
    // 派活走消息投递：没挂消息模块（这里的 WsClient 就没挂）就不能声明 tasks/1
    assert.equal(reg.capabilities.includes('messaging/1'), false);
    assert.equal(reg.capabilities.includes('tasks/1'), false);
    // 直接浏览（lib/site-files.mts）不依赖消息模块：Node 能跑 .mts 就声明
    assert.equal(reg.capabilities.includes('site/1'), !!process.features.typescript);
    const s = await relay.waitFor((m) => m.type === 'machine_stats');
    assert.deepStrictEqual(Object.keys(s).filter((k) => !k.startsWith('_')).sort(),
      ['agents', 'at', 'cpu', 'disk', 'gpuError', 'gpus', 'mem', 'os', 'type']);
    assert.strictEqual(s.cpu.cores, realCpus);
    assert.ok(s.cpu.util >= 0 && s.cpu.util <= 1);
    assert.ok(s.mem.availMB > 0 && s.mem.availMB <= s.mem.totalMB, JSON.stringify(s.mem));
    assert.strictEqual(s.os.platform, process.platform);
    assert.ok(Array.isArray(s.gpus));
    assert.ok(s.gpuError === null || typeof s.gpuError === 'string');
    // 磁盘：defaultWorkDir 与 ~ 同一分区，只报一条
    assert.deepStrictEqual(s.disk.map((d) => d.path), [process.env.HOME]);
    assert.ok(Object.keys(s.agents).every((k) => AGENT_CLIS.includes(k)));
    assert.ok(Math.abs(s.at - s._rx) < 5000);
  } finally {
    await relay.close();
  }
});

test('只在有变化或保底到期时发：相邻两条要么数据有变化、要么间隔已到保底；任意间隔不超过保底', async () => {
  const intervalMs = 300;
  const heartbeatMs = 1200;
  const relay = await startRelay({ intervalMs, heartbeatMs });
  try {
    await relay.waitFor((m) => m.type === 'machine_stats');
    await new Promise((r) => setTimeout(r, 5000));
    const msgs = statsMsgs(relay.received);
    assert.ok(msgs.length >= 4, `5 秒内只收到 ${msgs.length} 条`);
    // 一个周期内最多一次采集，所以发送次数不会超过周期数（+首份）
    assert.ok(msgs.length <= Math.ceil(5000 / intervalMs) + 2, `收到 ${msgs.length} 条，超过了周期数`);
    let unchangedPairs = 0;
    for (let i = 1; i < msgs.length; i++) {
      const gap = msgs[i].at - msgs[i - 1].at;
      // 保底：间隔不超过 heartbeatMs（采集本身耗时与计时器抖动给 250ms 余量）
      assert.ok(gap <= heartbeatMs + 250, `第 ${i} 条与上一条间隔 ${gap}ms，超过保底 ${heartbeatMs}ms`);
      if (!statsChanged(msgs[i - 1], msgs[i])) {
        unchangedPairs++;
        // 数据没变却发了 → 只能是保底到期（再等一个周期就超过 heartbeatMs）
        assert.ok(gap > heartbeatMs - intervalMs - 20, `数据没变却在 ${gap}ms 后重发`);
      }
    }
    console.log(`[ws-client-stats] ${msgs.length} 条，其中保底发送 ${unchangedPairs} 条`);
  } finally {
    await relay.close();
  }
});

test('断线即停采停发；重连后第一份立即发（relay 断线已清空这台机器的负载）', async () => {
  const relay = await startRelay({ intervalMs: 300, heartbeatMs: 60_000 });
  try {
    await relay.waitFor((m) => m.type === 'machine_stats' && m._conn === 1);
    relay.sockets[0].terminate();
    await until(() => !relay.client.isConnected(), 3000);
    assert.strictEqual(relay.client.isConnected(), false);
    assert.strictEqual(relay.client._stats.timer, null);
    const before = statsMsgs(relay.received).length;
    // 断线后第一次重连在 1 秒内（lib/reconnect-backoff.mts）；保底是 60 秒，所以重连后能马上收到，只可能是「新连接的第一份必发」
    const again = await relay.waitFor((m) => m.type === 'machine_stats' && m._conn === 2, 12_000);
    const reg2 = relay.received.find((m) => m.type === 'register' && m._conn === 2);
    assert.ok(reg2 && again._rx - reg2._rx < 3000, '重连后第一份负载应在几秒内到达');
    assert.strictEqual(statsMsgs(relay.received, 1).length, before);
  } finally {
    await relay.close();
  }
});

test('msg_deliver 新字段：from 可为 null、taskId / taskKind / fromUser 为字符串；坏字段回对应消息的失败回执', async () => {
  const relay = await startRelay({ intervalMs: 60_000, heartbeatMs: 60_000 });
  try {
    await relay.waitFor((m) => m.type === 'register');
    const send = (msg) => relay.sockets[0].send(JSON.stringify(msg));
    send({ type: 'msg_deliver', messageId: 'm_ok', sessionId: 's-ok', text: 'hi', from: null,
      fromUser: 'alice', taskId: 'T-1', taskKind: 'assign' });
    send({ type: 'msg_deliver', messageId: 'm_old', sessionId: 's-old', text: 'hi', from: { machineId: 'a', sessionId: 'b' } });
    send({ type: 'msg_deliver', messageId: 'm_bad', sessionId: 's-bad', text: 'hi', from: null, taskId: 42 });
    send({ type: 'msg_deliver', messageId: 'm_bad2', sessionId: 's-bad2', text: 'hi', from: 'alice' });
    const err = await relay.waitFor((m) => m.type === 'msg_undeliverable' && m.messageId === 'm_bad');
    assert.equal(err.sessionId, 's-bad');
    assert.equal(err.reason, 'delivery_failed');
    const err2 = await relay.waitFor((m) => m.type === 'msg_undeliverable' && m.messageId === 'm_bad2');
    assert.equal(err2.sessionId, 's-bad2');
    assert.equal(err2.reason, 'delivery_failed');
    // 同一连接按序处理：坏消息的回执都到了，前两条若被拒，回执一定更早到
    assert.ok(!relay.received.some((m) => m.type === 'msg_undeliverable' && (m.sessionId === 's-ok' || m.sessionId === 's-old')));
  } finally {
    await relay.close();
  }
});

test('心跳：relay 的 ping 被一条大消息堵在后面、字节还在进来时不断开；什么都不来了才断开', async () => {
  const relay = await startRelay({ intervalMs: 60_000 });
  await relay.waitFor((m) => m.type === 'register');
  const [server] = relay.sockets;
  server.pause();   // 不读 daemon 的 ping，也就没有 pong：daemon 只能靠收到的字节判断
  const link = relay.client._ws;
  const { bytesRead } = link._socket;
  relay.client._stopClientHeartbeat();   // 真定时器先停，换成拨的时钟再起
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  try {
    relay.client._startClientHeartbeat();
    // 10 MB 的文本帧只来了头和一部分
    const header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(10_000_000n, 2);
    server._socket.write(header);
    for (let i = 1; i <= 4; i++) {
      server._socket.write(Buffer.alloc(1000, 'x'));
      await until(() => link._socket.bytesRead >= bytesRead + 10 + i * 1000, 2000);
      mock.timers.tick(30_000);
      assert.strictEqual(link.readyState, WebSocket.OPEN, `第 ${i} 个 30 秒`);
    }
    mock.timers.tick(30_000);
    mock.timers.tick(30_000);
    assert.notStrictEqual(link.readyState, WebSocket.OPEN, '字节停了 60 秒');
  } finally {
    mock.timers.reset();
    server.terminate();   // 停读的一端看不到对端关闭，不断开的话服务端关不掉
    await relay.close();
  }
});
