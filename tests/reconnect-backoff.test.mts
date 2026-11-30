// tests/reconnect-backoff.test.mts
// daemon 断线重连的节奏（lib/reconnect-backoff.mts）：纯函数，随机源与时钟注入，不起任何进程。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyClose, nextDelay, createReconnectBackoff, DEFAULT_POLICY } from '../lib/reconnect-backoff.mts';
import type { CloseKind } from '../lib/reconnect-backoff.mts';

const LOW = () => 0;
const HIGH = () => 0.999999;

test('classifyClose：按关闭码与最近一次错误判断原因', () => {
  const cases: [number, { tlsFailed?: boolean; errorMessage?: string }, CloseKind][] = [
    [1006, {}, 'network'],
    [1000, {}, 'network'],
    [1011, {}, 'network'],
    [1012, {}, 'restart'],
    [1001, {}, 'restart'],
    [4001, {}, 'rejected'],
    [4003, {}, 'rejected'],
    [4000, {}, 'superseded'],
    [1006, { errorMessage: 'Unexpected server response: 401' }, 'rejected'],
    [1006, { errorMessage: 'Unexpected server response: 403' }, 'rejected'],
    [1006, { errorMessage: 'Unexpected server response: 502' }, 'network'],
    [1006, { errorMessage: 'Unexpected server response: 4010' }, 'network'],
    [1006, { tlsFailed: true }, 'tls'],
    // 证书没过优先于别的判断（握手都没成功，关闭码只会是 1006）
    [4001, { tlsFailed: true }, 'tls'],
  ];
  for (const [code, extra, kind] of cases) assert.equal(classifyClose(code, extra), kind, `${code} ${JSON.stringify(extra)}`);
});

test('网络故障：1 秒起指数增长、30 秒封顶；等量抖动，至少等半个窗口', () => {
  const windows = [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000];
  windows.forEach((w, n) => {
    assert.equal(nextDelay('network', n, LOW), w / 2, `第 ${n} 次下限`);
    assert.ok(nextDelay('network', n, HIGH) <= w && nextDelay('network', n, HIGH) >= w - 1, `第 ${n} 次上限`);
  });
  // 次数再大也不溢出、不超过上限
  assert.equal(nextDelay('network', 10_000, HIGH), 30000);
  assert.equal(nextDelay('network', -3, LOW), 500, '负数按 0 算');
});

test('relay 重启（1012 / 1001）：第一次全抖动、窗口 1 秒（可以几乎立刻连）；之后照网络故障的节奏', () => {
  assert.equal(nextDelay('restart', 0, LOW), 0);
  assert.ok(nextDelay('restart', 0, HIGH) <= 1000);
  assert.ok(nextDelay('restart', 0, () => 0.5) < nextDelay('network', 0, () => 0.5), '首次间隔比网络故障短');
  assert.equal(nextDelay('restart', 1, LOW), nextDelay('network', 1, LOW));
  assert.equal(nextDelay('restart', 5, HIGH), nextDelay('network', 5, HIGH));
});

test('令牌被拒 / 证书没过 / 被顶替：慢节奏，30 秒起、最长 10 分钟，从不「几乎立刻」重试', () => {
  for (const kind of ['rejected', 'tls', 'superseded'] as const) {
    assert.equal(nextDelay(kind, 0, LOW), 30_000, kind);
    assert.ok(nextDelay(kind, 0, HIGH) <= 60_000);
    assert.equal(nextDelay(kind, 1, LOW), 60_000);
    assert.equal(nextDelay(kind, 20, HIGH), 600_000);
    assert.ok(nextDelay(kind, 20, LOW) >= 300_000);
  }
});

test('抖动把同时断开的一批客户端摊开：1000 台第一次重连落在 0.5–1 秒，任意 50ms 里不超过 15%', () => {
  let seed = 42;
  const random = () => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed / 2 ** 31; };
  const delays = Array.from({ length: 1000 }, () => nextDelay('network', 0, random));
  assert.ok(delays.every((d) => d >= 500 && d <= 1000));
  const buckets = new Map<number, number>();
  for (const d of delays) buckets.set(Math.floor(d / 50), (buckets.get(Math.floor(d / 50)) || 0) + 1);
  assert.ok(Math.max(...buckets.values()) <= 150, `最挤的 50ms 里有 ${Math.max(...buckets.values())} 台`);
  // relay 重启：0–1 秒
  const restart = Array.from({ length: 1000 }, () => nextDelay('restart', 0, random));
  assert.ok(Math.min(...restart) < 100 && Math.max(...restart) > 900, '摊满整个窗口');
});

test('状态机：连续失败逐次加长；连上稳定 30 秒后清零；连上几秒又断不算好了', () => {
  let t = 0;
  const b = createReconnectBackoff({ random: LOW, now: () => t });
  assert.deepEqual(b.closed('network'), { delayMs: 500, attempt: 0 });
  assert.deepEqual(b.closed('network'), { delayMs: 1000, attempt: 1 });
  assert.deepEqual(b.closed('network'), { delayMs: 2000, attempt: 2 });
  // 连上 5 秒就断：不清零
  b.opened(); t += 5000;
  assert.deepEqual(b.closed('network'), { delayMs: 4000, attempt: 3 });
  // 连上满 30 秒再断：清零
  b.opened(); t += DEFAULT_POLICY.stableMs;
  assert.deepEqual(b.closed('network'), { delayMs: 500, attempt: 0 });
  // 稳定连接之后 relay 重启：走重启的短间隔
  b.opened(); t += 60_000;
  assert.deepEqual(b.closed('restart'), { delayMs: 0, attempt: 0 });
  // 重启后第一次没连上（relay 还没起来，1006）：接着按网络故障的第 1 次
  assert.deepEqual(b.closed('network'), { delayMs: 1000, attempt: 1 });
  assert.equal(b.attempt, 2);
});

test('策略可注入（测试里缩短时间用）', () => {
  const policy = { ...DEFAULT_POLICY, baseMs: 10, capMs: 40, rejectedBaseMs: 100, rejectedCapMs: 200 };
  assert.deepEqual([0, 1, 2, 3].map((n) => nextDelay('network', n, LOW, policy)), [5, 10, 20, 20]);
  assert.deepEqual([0, 1, 2].map((n) => nextDelay('rejected', n, LOW, policy)), [50, 100, 100]);
});
