// packages/server/tests/login-throttle.test.mts
// 登录限速（login-guard.mts + index.js 的 /api/login + auth.js 的 bcrypt 闸）：
//   - 真 relay（helpers/task-relay.js）、真 HTTP、真 bcrypt：连续输错到次数就 429、锁着时对的密码也进不去、成功清零、
//     同时发一批请求也绕不过次数上限、不存在的用户名同样被锁、存在与不存在的用户名耗时同一个量级；
//   - 一阵登录请求不拖住事件循环（bcrypt 在 worker 线程里，password-hash.mts）；
//   - LoginThrottle / BcryptGate 本身：注入时钟验锁的时长翻倍与上限、到期后能再试、表的大小有上限；排队超时回「忙」。
import assert from 'node:assert/strict';
import http from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { test, before, after } from 'node:test';
import taskRelay from './helpers/task-relay.js';
import { LoginThrottle, LoginLockedError, BcryptGate, AuthBusyError } from '../login-guard.mts';

const { startTaskRelay } = taskRelay;

let h: Awaited<ReturnType<typeof startTaskRelay>>;
before(async () => {
  h = await startTaskRelay({
    users: [['alice', 'alice-pass'], ['bob', 'bob-pass'], ['carol', 'carol-pass'], ['dave', 'dave-pass'], ['erin', 'erin-pass']],
    machines: [],
  });
});
after(() => h.stop());

const login = (username: string, password: string) => h.request('POST', '/api/login', { body: { username, password } });

/** 只要响应头（Retry-After）。 */
function loginHeaders(username: string, password: string): Promise<http.IncomingHttpHeaders> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ username, password });
    const req = http.request({ host: '127.0.0.1', port: h.port, path: '/api/login', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.headers));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('连续输错 5 次之后 429（带 retryAfter 与 Retry-After），锁着时对的密码也不行', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await login('alice', `nope-${i}`)).status, 401, `第 ${i + 1} 次`);
  const locked = await login('alice', 'nope-6');
  assert.equal(locked.status, 429);
  assert.equal(locked.body.code, 'login_locked');
  assert.ok(locked.body.params.retryAfter >= 1 && locked.body.params.retryAfter <= 30, JSON.stringify(locked.body));
  const retryAfter = Number((await loginHeaders('alice', 'nope-7'))['retry-after']);
  assert.ok(retryAfter >= 1 && retryAfter <= 30, String(retryAfter));
  const right = await login('alice', 'alice-pass');
  assert.equal(right.status, 429, '锁着时不比对密码');
  // 别的账号不受影响
  assert.equal((await login('bob', 'bob-pass')).status, 200);
});

test('登录成功清零：输错 4 次、对 1 次、再错 4 次都还是 401', async () => {
  for (let i = 0; i < 4; i++) assert.equal((await login('carol', 'nope')).status, 401);
  assert.equal((await login('carol', 'carol-pass')).status, 200);
  for (let i = 0; i < 4; i++) assert.equal((await login('carol', 'nope')).status, 401);
  assert.equal((await login('carol', 'carol-pass')).status, 200);
});

test('同时发 12 个错的：失败名额在比对之前就占上，只有 5 个真的比对了密码（401），其余 429', async () => {
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => login('dave', `burst-${i}`)));
  const statuses = results.map(r => r.status);
  assert.equal(statuses.filter(s => s === 401).length, 5, statuses.join(','));
  assert.equal(statuses.filter(s => s === 429).length, 7, statuses.join(','));
});

test('不存在的用户名同样计数、同样被锁（否则「会不会被锁」就能用来枚举账号）', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await login('nobody-here', 'x')).status, 401);
  const r = await login('nobody-here', 'x');
  assert.equal(r.status, 429);
  assert.equal(r.body.code, 'login_locked');
});

test('存在与不存在的用户名：比对耗时同一个量级（不存在的也跑一次 bcrypt）', async () => {
  const timeOf = async (username: string) => {
    const t0 = performance.now();
    assert.equal((await login(username, 'wrong-password')).status, 401);
    return performance.now() - t0;
  };
  const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
  const present: number[] = [];
  const absent: number[] = [];
  for (let i = 0; i < 3; i++) {
    present.push(await timeOf('erin'));
    absent.push(await timeOf(`ghost-${i}`));
  }
  const [p, a] = [median(present), median(absent)];
  // cost 12 的 bcrypt 至少几十毫秒；旧代码里不存在的用户名一两毫秒就回来了
  assert.ok(a > 20, `不存在的用户名太快：${a.toFixed(1)}ms`);
  assert.ok(a > p / 4 && a < p * 4, `耗时差太多：存在 ${p.toFixed(1)}ms，不存在 ${a.toFixed(1)}ms`);
});

test('一阵不认识的用户名来登录：比对在 worker 线程里，事件循环不停', async () => {
  const delay = monitorEventLoopDelay({ resolution: 5 });
  delay.enable();
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => login(`flood-${i}`, 'x')));
  delay.disable();
  assert.deepEqual(results.map(r => r.status), Array(6).fill(401));
  const meanMs = delay.mean / 1e6;
  assert.ok(meanMs < 40, `事件循环平均停了 ${meanMs.toFixed(0)}ms`);
});

test('LoginThrottle：锁的时长翻倍、有上限；到期后能再试一次（那一次失败又加锁）；成功清零', () => {
  let now = 1_000_000;
  const t = new LoginThrottle({ freeFailures: 3, baseLockMs: 1000, maxLockMs: 5000, now: () => now });
  for (let i = 0; i < 2; i++) t.reserve('kai');
  assert.equal(t.lockedFor('kai'), 0);
  t.reserve('kai');   // 第 3 次：允许比对，同时加锁
  assert.equal(t.lockedFor('kai'), 1000);
  assert.throws(() => t.reserve('kai'), (e: unknown) => e instanceof LoginLockedError && e.retryAfterMs === 1000);
  const locks: number[] = [];
  for (let i = 0; i < 4; i++) {
    now += t.lockedFor('kai');
    t.reserve('kai');
    locks.push(t.lockedFor('kai'));
  }
  assert.deepEqual(locks, [2000, 4000, 5000, 5000]);
  t.succeed('kai');
  assert.equal(t.lockedFor('kai'), 0);
  t.reserve('kai');
  assert.equal(t.lockedFor('kai'), 0, '清零后重新从头数');
});

test('LoginThrottle：拿海量用户名来刷，表的大小有上限；很长的用户名照样计数', () => {
  let now = 0;
  const t = new LoginThrottle({ freeFailures: 2, maxEntries: 100, now: () => now });
  for (let i = 0; i < 1000; i++) { now += 1; t.reserve(`spray-${i}`); }
  assert.ok(t.size <= 100, String(t.size));
  const long = 'x'.repeat(5000);
  t.reserve(long);
  t.reserve(long);
  assert.ok(t.lockedFor(long) > 0);
});

test('BcryptGate：并发上限之外排队，排太久回 AuthBusyError（不调用 fn）；fn 抛错名额照样归还', async () => {
  const gate = new BcryptGate(1, 50);
  let release!: () => void;
  const held = gate.run(() => new Promise<void>(r => { release = r; }));
  let called = false;
  await assert.rejects(gate.run(async () => { called = true; }), (e: unknown) => e instanceof AuthBusyError);
  assert.equal(called, false);
  release();
  await held;
  await assert.rejects(gate.run(() => { throw new Error('boom'); }), /boom/);
  assert.equal(await gate.run(async () => 'free'), 'free', '抛错之后名额回来了');
});
