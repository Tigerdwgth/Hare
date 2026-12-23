// packages/server/tests/traffic-stats.test.mts
// relay 流量统计（traffic-stats.mts，docs/traffic-stats.md）：
//   - 真 relay（helpers/task-relay.js：真 HTTP + 真 WebSocket + 真 sql.js 库）+ 真浏览器连接 + 扮演开发机的真 WS 连接，发真消息，
//     核对按方向 × 类型、按机器、按用户的条数与字节数（字节数按线上实际收发的帧长核对）；统计里没有任何内容；
//   - 整点滚动（时钟注入）：到了新的一小时写一行 traffic.jsonl；同一小时重启后的两行在接口里合并；
//   - 保留上限：文件压实到最近 retainHours 行，重新载入只剩这些；
//   - 只读接口只有管理员能取；
//   - 类型名不让对端撑爆内存。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import WebSocket from 'ws';
import path from 'node:path';
import taskRelay from './helpers/task-relay.js';
import { createTrafficMeter, mergeRecords, TRAFFIC_FILE, OTHER_TYPE, INVALID_TYPE } from '../traffic-stats.mts';
import type { HourRecord, TrafficMeter } from '../traffic-stats.mts';

const { startTaskRelay, waitFor, sleep, S } = taskRelay;
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 30, 5, 0, 0);   // 某个整点
const SECRET = 'SECRET-MARKER-7f3a';

let h: Awaited<ReturnType<typeof startTaskRelay>>;
let t = T0 + 10 * 60_000;
let meter: TrafficMeter;

before(async () => {
  h = await startTaskRelay({ users: [['admin', 'pw-admin', 'admin'], ['alice', 'pw-alice'], ['bob', 'pw-bob']], machines: ['m1'] });
  // 换成时钟可注入的计量器，并接上这个 relay 的数据目录（与 index.js 启动时 initTraffic 同一个调用）
  meter = createTrafficMeter({ now: () => t, retainHours: 4 });
  (h.relay as unknown as { traffic: TrafficMeter }).traffic = meter;
  meter.init(h.dataDir);
});

after(async () => {
  meter.stop();
  await h.stop();
});

const lines = (): HourRecord[] => fs.readFileSync(path.join(h.dataDir, TRAFFIC_FILE), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('真消息：浏览器 → 机器、机器 → 浏览器，按类型、按机器、按用户的条数与字节数都对得上；统计里没有内容', async () => {
  h.owners.setOwner('m1', 's1', 'alice');
  const m1 = await h.machine('m1', [S('s1')]);
  const alice = await h.browser('alice');
  const bob = await h.browser('bob');
  // alice 打开 s1 的终端（relay 记下她在看）
  alice.send(JSON.stringify({ type: 'open_terminal', machineId: 'm1', sessionId: 's1', cols: 80, rows: 24 }));
  await waitFor(() => m1.msgs.find((m) => m.type === 'pty_open'), 'pty_open 转到开发机');
  const base = meter.recent(1).current;
  const before = (r: HourRecord, ...keys: string[]) => keys.reduce((o: any, k) => o?.[k], r) || { frames: 0, bytes: 0 };

  // 浏览器发 5 条输入，每条长度不同
  const inputs = [1, 10, 100, 1000, 5000].map((n) => JSON.stringify({ type: 'terminal_input', machineId: 'm1', sessionId: 's1', data: Buffer.from(`${SECRET}${'x'.repeat(n)}`).toString('base64') }));
  for (const f of inputs) alice.send(f);
  await waitFor(() => m1.msgs.filter((m) => m.type === 'pty_input').length === 5, '5 条输入到了开发机');
  const inBytes = inputs.reduce((s, f) => s + Buffer.byteLength(f), 0);

  // 开发机发 4 帧输出；alice 实际收到的每一帧长度按线上算
  let aliceGot = 0;
  let aliceFrames = 0;
  alice.on('message', (d: Buffer) => { if (JSON.parse(String(d)).type === 'pty_data') { aliceGot += d.length; aliceFrames += 1; } });
  const outputs = [3, 300, 30_000, 60_000].map((n) => JSON.stringify({ type: 'pty_data', sessionId: 's1', data: Buffer.from(`${SECRET}${'y'.repeat(n)}`).toString('base64') }));
  for (const f of outputs) m1.send(f);
  await waitFor(() => aliceFrames === 4, 'alice 收到 4 帧输出');
  const outBytes = outputs.reduce((s, f) => s + Buffer.byteLength(f), 0);
  await sleep(50);

  const cur = meter.recent(1).current;
  const diff = (keys: string[]) => {
    const a = before(cur, ...keys);
    const b = before(base, ...keys);
    return { frames: a.frames - b.frames, bytes: a.bytes - b.bytes };
  };
  assert.deepEqual(diff(['total', 'b2m', 'terminal_input']), { frames: 5, bytes: inBytes });
  assert.deepEqual(diff(['users', 'alice', 'b2m', 'terminal_input']), { frames: 5, bytes: inBytes });
  assert.deepEqual(diff(['machines', 'm1', 'b2m', 'terminal_input']), { frames: 5, bytes: inBytes });
  assert.deepEqual(diff(['total', 'm2b', 'pty_data']), { frames: 4, bytes: outBytes });
  assert.deepEqual(diff(['machines', 'm1', 'm2b', 'pty_data']), { frames: 4, bytes: outBytes });
  // 按用户的 m2b 是 relay 实际发给这个用户浏览器的帧（补了 machineId，所以比开发机发来的长一点）
  assert.deepEqual(diff(['users', 'alice', 'm2b', 'pty_data']), { frames: 4, bytes: aliceGot });
  assert.ok(aliceGot > outBytes);
  assert.deepEqual(diff(['users', 'bob', 'm2b', 'pty_data']), { frames: 0, bytes: 0 }, 'bob 没在看，没收到');
  // 开发机上线时的 register / active_sessions 也记了
  assert.ok(before(cur, 'machines', 'm1', 'm2b', 'register').frames >= 1);
  assert.ok(before(cur, 'users', 'bob', 'm2b', 'active_sessions').frames >= 1, 'relay 发给 bob 的列表算 bob 的');

  // 收到的坏帧也算（占了带宽），记在 _invalid 下
  alice.send('not json');
  await waitFor(() => before(meter.recent(1).current, 'users', 'alice', 'b2m', INVALID_TYPE).frames === 1, '坏帧记一条');
  assert.equal(before(meter.recent(1).current, 'users', 'alice', 'b2m', INVALID_TYPE).bytes, 8);

  // 只有元数据：统计里没有任何内容
  assert.ok(!JSON.stringify(meter.recent(1)).includes(SECRET.slice(0, 6)));
  assert.ok(!JSON.stringify(meter.recent(1)).includes(Buffer.from(SECRET).toString('base64').slice(0, 12)));
  alice.close();
  bob.close();
  m1.close();
});

test('线上字节（wire）：开着压缩的真连接连发重复的 JSON，按机器 / 用户记的 wire 远小于负载字节；连接关掉后最后一段也结算', async () => {
  h.owners.setOwner('m1', 's1', 'alice');
  const m1 = await h.machine('m1', [S('s1')]);
  const alice = await h.browser('alice');
  assert.ok(String((m1 as unknown as { extensions: string }).extensions).includes('permessage-deflate'), '开发机连接协商了压缩');
  assert.ok(String((alice as unknown as { extensions: string }).extensions).includes('permessage-deflate'), '浏览器连接协商了压缩');
  alice.send(JSON.stringify({ type: 'open_terminal', machineId: 'm1', sessionId: 's1', cols: 80, rows: 24 }));
  await waitFor(() => m1.msgs.find((m) => m.type === 'pty_open'), 'pty_open 转到开发机');
  const base = meter.recent(1).current;
  let got = 0;
  alice.on('message', (d: Buffer) => { if (JSON.parse(String(d)).type === 'pty_data') got += 1; });
  // 同一屏内容反复重绘（终端输出的常态）：每帧 ~8KB，超过 ws 的压缩阈值（1KB）
  const frame = JSON.stringify({ type: 'pty_data', sessionId: 's1', data: Buffer.from('$ npm test\n'.repeat(560)).toString('base64') });
  for (let i = 0; i < 40; i++) m1.send(frame);
  await waitFor(() => got === 40, 'alice 收到 40 帧', 10000);
  const cur = meter.recent(1).current;
  const payloadIn = cur.machines.m1!.m2b.pty_data!.bytes - (base.machines.m1?.m2b.pty_data?.bytes ?? 0);
  const payloadOut = cur.users.alice!.m2b.pty_data!.bytes - (base.users.alice?.m2b.pty_data?.bytes ?? 0);
  const wireIn = cur.wire!.machines.m1!.in - (base.wire?.machines.m1?.in ?? 0);
  const wireOut = cur.wire!.users.alice!.out - (base.wire?.users.alice?.out ?? 0);
  assert.equal(payloadIn, 40 * Buffer.byteLength(frame), '老字段照旧记压缩前的负载');
  assert.ok(wireIn > 0 && wireIn * 20 < payloadIn, `开发机上行：线上 ${wireIn} 字节，负载 ${payloadIn} 字节`);
  assert.ok(wireOut > 0 && wireOut * 20 < payloadOut, `发给 alice：线上 ${wireOut} 字节，负载 ${payloadOut} 字节`);
  assert.equal(cur.wire!.total.in, Object.values(cur.wire!.machines).concat(Object.values(cur.wire!.users)).reduce((n, c) => n + c.in, 0), 'total 是机器与用户之和');

  // 断开：关闭帧那几个字节在 close 时结算，之后不再变
  m1.close();
  alice.close();
  await waitFor(() => h.relay.machines.size === 0, '开发机断开');
  await sleep(50);
  const closed = meter.recent(1).current.wire!;
  await sleep(50);
  assert.deepEqual(meter.recent(1).current.wire, closed);
  assert.ok(closed.machines.m1!.out >= cur.wire!.machines.m1!.out);
});

test('线上字节（wire）从鉴权通过那一刻记起：连上就收到的首批消息也算在内', async () => {
  const base = meter.recent(1).current.wire?.users.bob?.out ?? 0;
  // 不协商压缩：线上字节 = 每条消息的负载 + 帧头，所以 wire.out 至少是收到的负载之和
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws?token=${encodeURIComponent(h.jwts.bob!)}`, { perMessageDeflate: false });
  let received = 0;
  let count = 0;
  ws.on('message', (d: Buffer) => { received += d.length; count += 1; });
  await waitFor(() => count > 0, 'bob 收到首批消息');
  await sleep(100);
  ws.close();
  await once(ws, 'close');
  await sleep(50);
  const out = (meter.recent(1).current.wire?.users.bob?.out ?? 0) - base;
  assert.ok(out >= received, `wire.out ${out} 字节，收到的负载 ${received} 字节（${count} 条）`);
});

test('mergeRecords：旧版 relay 写的行没有 wire，和新行照样合并', () => {
  const hour = '2026-11-30T07:00:00.000Z';
  const old: HourRecord = { hour, total: { b2m: {}, m2b: { x: { frames: 1, bytes: 9 } }, http: {} }, machines: {}, users: {} };
  const fresh: HourRecord = { ...old, wire: { total: { in: 3, out: 4 }, machines: { m1: { in: 3, out: 0 } }, users: { alice: { in: 0, out: 4 } } } };
  const [merged] = mergeRecords([old, fresh, old]);
  assert.deepEqual(merged?.total.m2b.x, { frames: 3, bytes: 27 });
  assert.deepEqual(merged?.wire, fresh.wire);
  assert.deepEqual(mergeRecords([old])[0]?.wire, { total: { in: 0, out: 0 }, machines: {}, users: {} });
});

test('整点滚动：到了新的一小时写一行，接口取得到；同一小时 relay 重启后的两行按小时合并', async () => {
  assert.equal(meter.tick(), null, '同一小时不写');
  const beforeTotal = meter.recent(1).current.total;
  t = T0 + HOUR + 5;   // 跨过整点
  const rec = meter.tick();
  assert.ok(rec);
  assert.equal(rec.hour, new Date(T0).toISOString());
  assert.deepEqual(rec.total, beforeTotal);
  const file = lines();
  assert.equal(file.length, 1);
  assert.deepEqual(file[0], rec);
  assert.deepEqual(meter.recent(1).current.total, { b2m: {}, m2b: {}, http: {} }, '新的一小时从零开始');

  // 同一小时里「重启」：先 flush 一行，再计一些，再到整点写第二行 —— 接口里合并成一行
  meter.ingress('b2m', 'terminal_input', 10, 'alice', 'm1');
  meter.flush();
  meter.ingress('b2m', 'terminal_input', 5, 'alice', 'm1');
  t = T0 + 2 * HOUR + 5;
  meter.tick();
  const hourLines = lines().filter((r) => r.hour === new Date(T0 + HOUR).toISOString());
  assert.equal(hourLines.length, 2);
  const merged = meter.recent(3).hours.find((r) => r.hour === new Date(T0 + HOUR).toISOString());
  assert.deepEqual(merged?.total.b2m.terminal_input, { frames: 2, bytes: 15 });
  assert.deepEqual(merged?.users.alice?.b2m.terminal_input, { frames: 2, bytes: 15 });
  assert.equal(meter.tick(), null, '没有流量的小时不写');
});

test('只读接口：管理员取得到最近 N 小时；普通用户 403、没登录 401', async () => {
  await h.login('admin', 'pw-admin');
  const r = await h.request('GET', '/api/admin/traffic?hours=3', { token: h.jwts.admin });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { window: 3, ...JSON.parse(JSON.stringify(meter.recent(3))) });
  assert.deepEqual(r.body.hours.map((x: HourRecord) => x.hour), [new Date(T0).toISOString(), new Date(T0 + HOUR).toISOString()]);
  assert.deepEqual(r.body.hours[1].users.alice.b2m.terminal_input, { frames: 2, bytes: 15 });
  const narrow = await h.request('GET', '/api/admin/traffic?hours=1', { token: h.jwts.admin });
  assert.deepEqual(narrow.body.hours.map((x: HourRecord) => x.hour), [new Date(T0 + HOUR).toISOString()], '只取最近 1 小时');
  assert.equal((await h.request('GET', '/api/admin/traffic?hours=99999', { token: h.jwts.admin })).body.window, 720, '最多 30 天');
  const denied = await h.request('GET', '/api/admin/traffic', { token: h.jwts.alice });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'admin_required');
  assert.equal((await h.request('GET', '/api/admin/traffic')).status, 401);
});

test('保留上限：文件压实到最近 retainHours 行，重新载入只剩这些', () => {
  for (let i = 0; i < 10; i += 1) {
    meter.ingress('m2b', 'pty_data', 100 + i, null, 'm1');
    t += HOUR;
    meter.tick();
  }
  const file = lines();
  assert.ok(file.length <= 8, `文件里 ${file.length} 行，上限的两倍是 8`);
  const reloaded = createTrafficMeter({ now: () => t, retainHours: 4 });
  const { records } = reloaded.init(h.dataDir);
  reloaded.stop();
  assert.equal(records, 4);
  const hours = reloaded.recent(24 * 30).hours;
  assert.deepEqual(hours.map((r) => r.total.m2b.pty_data?.bytes), [106, 107, 108, 109], '留下的是最近 4 小时');
  // 再写一行后文件仍不超过上限的两倍
  assert.ok(lines().length <= 8);
});

test('类型名：非字符串记 _invalid，太长或种类太多记 _other；按用户 / 机器的统计同样归并', () => {
  let now = T0;
  const m = createTrafficMeter({ now: () => now, maxTypes: 3 });
  m.ingress('b2m', 42, 1, 'alice', null);
  m.ingress('b2m', 'x'.repeat(65), 2, 'alice', null);
  for (const type of ['a', 'b', 'c', 'd', 'e']) m.ingress('b2m', type, 10, 'alice', 'm1');
  m.ingress('b2m', 'a', 10, 'alice', 'm1');
  const cur = m.recent(1).current;
  // 上限 3 个键（_invalid / _other 也占位）：_invalid、_other、a；b–e 都进 _other
  assert.deepEqual(Object.keys(cur.total.b2m).sort(), [INVALID_TYPE, OTHER_TYPE, 'a'].sort());
  assert.deepEqual(cur.total.b2m[OTHER_TYPE], { frames: 5, bytes: 42 });
  assert.deepEqual(cur.total.b2m.a, { frames: 2, bytes: 20 });
  assert.deepEqual(cur.users.alice?.b2m[OTHER_TYPE], { frames: 5, bytes: 42 });
  assert.deepEqual(cur.machines.m1?.b2m[OTHER_TYPE], { frames: 4, bytes: 40 });
  now += HOUR;
  assert.ok(m.tick());
  m.stop();
});

test('mergeRecords：同一小时的行相加、按时间排序', () => {
  const r = (hour: string, bytes: number): HourRecord => ({
    hour, total: { b2m: { x: { frames: 1, bytes } }, m2b: {}, http: {} }, machines: { m1: { b2m: { x: { frames: 1, bytes } }, m2b: {}, http: {} } }, users: {},
  });
  const out = mergeRecords([r('2026-11-30T06:00:00.000Z', 1), r('2026-11-30T05:00:00.000Z', 2), r('2026-11-30T06:00:00.000Z', 3)]);
  assert.deepEqual(out.map((x) => [x.hour, x.total.b2m.x]), [
    ['2026-11-30T05:00:00.000Z', { frames: 1, bytes: 2 }],
    ['2026-11-30T06:00:00.000Z', { frames: 2, bytes: 4 }],
  ]);
  assert.deepEqual(out[1]?.machines.m1?.b2m.x, { frames: 2, bytes: 4 });
});

test('same-hour restarts expose one cumulative current hour and append only new traffic', t => {
  const dir = fs.mkdtempSync(path.join(h.dataDir, 'restart-'));
  let time = T0;
  const open = () => {
    const meter = createTrafficMeter({ now: () => time, maxTypes: 3, retainHours: 1 });
    meter.init(dir);
    t.after(() => meter.stop());
    return meter;
  };
  for (const bytes of [5, 10, 15]) {
    const meter = open();
    meter.delivered('first', bytes, 'alice');
    meter.flush();
    meter.stop();
  }
  const meter = open();
  meter.delivered('last', 30, 'alice');
  const { hours, current } = meter.recent(1);
  assert.deepEqual(hours, []);
  assert.deepEqual(current.users.alice.m2b, { first: { frames: 3, bytes: 30 }, [OTHER_TYPE]: { frames: 1, bytes: 30 } });
  time += HOUR;
  meter.tick();
  const after = open().recent(1);
  assert.deepEqual(after.hours, [current]);
  assert.deepEqual(after.current.users, {});
});

test('traffic initialization spanning an hour boundary labels traffic with the serving hour', t => {
  const dir = fs.mkdtempSync(path.join(h.dataDir, 'start-'));
  let time = T0 - 1;
  const meter = createTrafficMeter({ now: () => time });
  t.after(() => meter.stop());
  time = T0 + 1;
  meter.init(dir);
  meter.ingress('http', 'preview', 7, 'alice', 'workbox');
  time += HOUR;
  const record = meter.tick()!;
  assert.equal(record.hour, new Date(T0).toISOString());
  assert.equal(record.total.http.preview.bytes, 7);
});

test('each direction caps types even when reserved and delivered-only types arrive last', () => {
  const meter = createTrafficMeter({ maxTypes: 3 });
  for (const type of ['a', 'b', 'c', 'd', null]) meter.ingress('b2m', type, 1, 'alice', 'workbox');
  for (const type of ['e', 'f', 'g', 'h', null]) meter.delivered(type, 2, 'alice');
  meter.ingress('m2b', 'i', 3, null, 'workbox');
  const { current } = meter.recent(1);
  assert.deepEqual(current.total.b2m, { a: { frames: 1, bytes: 1 }, [OTHER_TYPE]: { frames: 3, bytes: 3 }, [INVALID_TYPE]: { frames: 1, bytes: 1 } });
  assert.deepEqual(current.users.alice.m2b, { e: { frames: 1, bytes: 2 }, [OTHER_TYPE]: { frames: 3, bytes: 6 }, [INVALID_TYPE]: { frames: 1, bytes: 2 } });
  assert.deepEqual(current.total.m2b, { [OTHER_TYPE]: { frames: 1, bytes: 3 } });
});
