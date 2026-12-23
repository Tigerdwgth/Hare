// tests/pty-output-batcher.test.js
// daemon 终端输出合批。前半部分用注入的时钟测语义（顺序、前沿立即发、节流窗口、上限、结束标记、断线丢弃、会话隔离）；
// 后半部分走真 WebSocket + 真 WsClient + 真 PtyManager + 私有 zmx 会话，cat 一个大文件，
// 核对消息条数确实降下来、字节顺序完整、结束标记在最后。
// 本文件改了 HOME / HARE_HOME / IPC，所以单独成文件（node --test 每个文件一个进程）。
const assert = require('node:assert');
const { test, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-ptyb-'));
process.env.HOME = path.join(root, 'home');
process.env.HARE_HOME = path.join(root, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(root, 'ipc');
// 测试和进程内 daemon 共用这个私有 zmx socket 目录。
const iso = createIsolatedZmx('hare-ptyb-t-');
if (iso) iso.useInProcess();
fs.mkdirSync(process.env.HOME, { recursive: true });

const WebSocket = require('ws');
const { createPtyOutputBatcher } = require('../lib/pty-output-batcher');
const { WsClient } = require('../lib/ws-client');
const { PtyManager } = require('../lib/pty-manager');

const hasZmx = !!iso;

after(() => {
  if (iso) iso.kill();   // 只是 -S 指定的这个私有 server
  fs.rmSync(root, { recursive: true, force: true });
});

/** 手动推进的时钟：setTimer/clearTimer 注入给合批器，advance(ms) 按到期顺序触发。 */
function manualClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer(id) { timers.delete(id); },
    advance(ms) {
      const until = now + ms;
      for (;;) {
        let next = null;
        for (const [id, t] of timers) if (t.at <= until && (!next || t.at < next[1].at)) next = [id, t];
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = until;
    },
    pending: () => timers.size,
  };
}

function setup(opts = {}) {
  const clock = manualClock();
  const sent = [];
  const b = createPtyOutputBatcher({
    send: (id, data) => sent.push([id, Buffer.from(data, 'base64').toString()]),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, delayMs: 8, ...opts,
  });
  return { b, clock, sent };
}

test('空闲会话的第一段输出立即发（回显不加延迟），窗口内后续输出攒成一条', () => {
  const { b, clock, sent } = setup();
  b.push('s', 'a');
  assert.deepStrictEqual(sent, [['s', 'a']], '第一段不等定时器');
  b.push('s', 'b'); b.push('s', 'c'); b.push('s', '中文');
  assert.strictEqual(sent.length, 1, '窗口内的不立即发');
  clock.advance(8);
  assert.deepStrictEqual(sent, [['s', 'a'], ['s', 'bc中文']]);
});

test('持续输出时每个窗口至多一条；停下一个窗口后回到空闲，下一段又立即发', () => {
  const { b, clock, sent } = setup();
  for (let i = 0; i < 100; i++) { b.push('s', String(i % 10)); clock.advance(1); }
  // 100ms 持续输出：前沿 1 条 + 每 8ms 一条
  assert.ok(sent.length <= 1 + Math.ceil(100 / 8), `条数 ${sent.length}`);
  clock.advance(8);   // 把残余发完
  clock.advance(8);   // 空窗口：回到空闲
  assert.strictEqual(clock.pending(), 0, '空闲后不留定时器');
  assert.strictEqual(b.pendingSessions(), 0);
  assert.strictEqual(sent.map(x => x[1]).join(''), Array.from({ length: 100 }, (_, i) => i % 10).join(''), '字节顺序不变');
  const n = sent.length;
  b.push('s', 'x');
  assert.deepStrictEqual(sent[n], ['s', 'x'], '空闲后的回显立即发');
});

test('缓冲攒到上限立即发，不等定时器', () => {
  const { b, clock, sent } = setup({ maxBytes: 10 });
  b.push('s', 'lead');
  b.push('s', '12345'); b.push('s', '6789');
  assert.strictEqual(sent.length, 1);
  b.push('s', 'A');   // 累计 10 字节
  assert.deepStrictEqual(sent, [['s', 'lead'], ['s', '123456789A']]);
  b.push('s', 'tail');
  clock.advance(8);
  assert.deepStrictEqual(sent.at(-1), ['s', 'tail']);
});

test('end：残余先发，再发结束标记；之后定时器不再触发', () => {
  const { b, clock, sent } = setup();
  b.push('s', 'a'); b.push('s', 'b');
  b.end('s');
  assert.deepStrictEqual(sent, [['s', 'a'], ['s', 'b'], ['s', '']]);
  clock.advance(100);
  assert.strictEqual(sent.length, 3, '结束标记之后没有任何数据');
  // 没有缓冲的会话 end 也照常发结束标记（与旧协议一致）
  b.end('t');
  assert.deepStrictEqual(sent.at(-1), ['t', '']);
});

test('clear（断线）：残余丢弃、定时器全部停掉', () => {
  const { b, clock, sent } = setup();
  b.push('s', 'a'); b.push('s', 'dropped');
  b.push('t', 'b'); b.push('t', 'dropped');
  b.clear();
  assert.strictEqual(clock.pending(), 0);
  clock.advance(100);
  assert.deepStrictEqual(sent, [['s', 'a'], ['t', 'b']]);
  b.push('s', 'after');
  assert.deepStrictEqual(sent.at(-1), ['s', 'after'], '重连后的新输出立即发');
});

test('不同会话各自独立：一个会话的持续输出不拖延另一个会话的回显', () => {
  const { b, clock, sent } = setup();
  b.push('busy', 'x'); b.push('busy', 'y');
  b.push('idle', 'echo');
  assert.deepStrictEqual(sent, [['busy', 'x'], ['idle', 'echo']]);
  b.end('idle');
  clock.advance(8);
  assert.deepStrictEqual(sent, [['busy', 'x'], ['idle', 'echo'], ['idle', ''], ['busy', 'y']]);
});

test('空数据不发、不开窗口', () => {
  const { b, clock, sent } = setup();
  b.push('s', '');
  assert.strictEqual(sent.length, 0);
  assert.strictEqual(clock.pending(), 0);
});

// ── 真 zmx 端到端 ──────────────────────────────────────────────

async function connectRelay() {
  const wss = new WebSocket.Server({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const pty = new PtyManager();
  const client = new WsClient({
    url: `ws://127.0.0.1:${wss.address().port}`,
    machineToken: 't', machineId: 'm', ptyManager: pty,
  });
  const received = [];
  const sock = await new Promise((resolve) => {
    wss.once('connection', (s) => {
      s.on('message', (raw) => received.push(JSON.parse(raw.toString())));
      resolve(s);
    });
    client.connect();
  });
  const close = async () => {
    client.disconnect();
    pty.destroyAll();
    await new Promise((r) => wss.close(r));
  };
  return { send: (m) => sock.send(JSON.stringify(m)), received, close, pty };
}

const until = async (cond, ms = 15000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('真 zmx cat 大文件：每 8ms 至多一条 pty_data，字节流逐字节一致，结束标记在最后', { skip: hasZmx ? false : 'zmx 不可用' }, async () => {
  const file = path.join(root, 'big.txt');
  const N = 20000;
  fs.writeFileSync(file, Array.from({ length: N }, (_, i) => `line-${String(i).padStart(6, '0')} \x1b[32mok\x1b[0m 中文\n`).join(''));
  const relay = await connectRelay();
  const id = `hare-ptyb-${process.pid}`;
  // 统计 PTY 回调次数：在 PtyManager 交给 WsClient 的回调外面数一次（不改变数据）
  // 同时原样留一份，用来核对合批后的字节流与 PTY 吐出来的逐字节一致
  let onDataCalls = 0, firstAt = 0, lastAt = 0;
  const raw = [];
  const origCreate = relay.pty.create.bind(relay.pty);
  relay.pty.create = (sid, opts) => origCreate(sid, { ...opts, onData: (d) => {
    lastAt = performance.now();
    firstAt ||= lastAt;
    onDataCalls++; raw.push(d); opts.onData(d);
  } });
  try {
    relay.send({ type: 'pty_open', sessionId: id, cols: 120, rows: 40, command: ['sh', '-c', `sleep 0.3; cat ${file}; echo __DONE__; sleep 600`] });
    const text = () => relay.received.filter(m => m.type === 'pty_data' && m.sessionId === id)
      .map(m => Buffer.from(m.data, 'base64').toString()).join('');
    await until(() => text().includes('__DONE__'));
    const dataMsgs = relay.received.filter(m => m.type === 'pty_data' && m.sessionId === id && m.data);
    assert.ok(onDataCalls > 50, `PTY 回调 ${onDataCalls} 次`);
    // 上限按「每 8ms 至多一条，攒满 64KB 另发一条」算，不写死倍数：机器慢时同样的输出摊在更多个窗口里。
    // 定时器可能早到不足 1ms，所以除以 7；加的 2 是第一条和收尾那条
    const most = (lastAt - firstAt) / 7 + Buffer.byteLength(raw.join('')) / (64 * 1024) + 2;
    assert.ok(dataMsgs.length <= most && dataMsgs.length < onDataCalls,
      `合批后 ${dataMsgs.length} 条，最多 ${most.toFixed(1)} 条，PTY 回调 ${onDataCalls} 次`);
    // 等最后一个节流窗口发完，再逐字节对比
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(text(), raw.join(''), '合批后的字节流与 PTY 原始输出逐字节一致');
    assert.ok(text().includes(`line-${String(N - 1).padStart(6, '0')}`));

    // 关掉 PTY：结束标记是这个会话的最后一条
    relay.send({ type: 'pty_close', sessionId: id });
    await until(() => relay.received.some(m => m.type === 'pty_data' && m.sessionId === id && m.data === ''));
    await new Promise((r) => setTimeout(r, 50));
    const mine = relay.received.filter(m => m.type === 'pty_data' && m.sessionId === id);
    assert.strictEqual(mine.at(-1).data, '');
    assert.strictEqual(mine.filter(m => m.data === '').length, 1);
  } finally {
    await relay.close();
    iso.zmx(['kill', `cc-${id}`]);
  }
});
