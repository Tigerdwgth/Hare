// tests/usage-store.test.js
// 跑在真实 SQLite 上（sql.js），只是把 DB_PATH 指到临时文件。
// DB_PATH 必须在 require('../packages/server/auth') 之前设好 —— auth.js 在模块
// 顶层就把它读进常量了。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP_DB = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-usage-')), 'users.db');
process.env.DB_PATH = TMP_DB;

const store = require('../packages/server/usage-store');

function rec(over = {}) {
  return {
    username: 'kai', machineId: 'workbox', agent: 'claude',
    date: '2026-08-16', model: 'claude-opus-5',
    inputTokens: 100, outputTokens: 200, cacheReadTokens: 300,
    cacheCreationTokens: 40, reasoningTokens: 0, totalTokens: 640, costUSD: 1.25,
    ...over,
  };
}

test('validateRecord 放行合法记录', () => {
  assert.strictEqual(store.validateRecord(rec()), null);
  assert.strictEqual(store.validateRecord(rec({ agent: 'opencode', model: 'deepseek-v4-flash' })), null);
});

test('validateRecord 拦下坏数据', () => {
  for (const [field, value, code] of [
    ['agent', 'gemini', 'usage_unknown_agent'], ['date', '2026/08/16', 'usage_date_format'],
    ['username', '', 'usage_field_required'], ['model', '', 'usage_field_required'],
    ['inputTokens', -5, 'usage_nonnegative_number'], ['costUSD', Number.NaN, 'usage_nonnegative_number'],
  ]) {
    const problem = store.validateRecord(rec({ [field]: value }));
    assert.strictEqual(problem.field, field);
    assert.strictEqual(problem.code, code);
  }
  assert.strictEqual(store.validateRecord(null).code, 'usage_record_object');
});

test('重复上报同一天同模型是覆盖而不是累加', async () => {
  await store.upsertRecords([rec({ costUSD: 1.25, totalTokens: 640 })]);
  await store.upsertRecords([rec({ costUSD: 1.25, totalTokens: 640 })]);
  const s1 = await store.querySummary({ username: 'kai' });
  assert.strictEqual(s1.totals.costUSD, 1.25);
  assert.strictEqual(s1.totals.totalTokens, 640);

  // 当天量涨了再报一次，应当就地更新成新值
  await store.upsertRecords([rec({ costUSD: 3.5, totalTokens: 1000 })]);
  const s2 = await store.querySummary({ username: 'kai' });
  assert.strictEqual(s2.totals.costUSD, 3.5);
  assert.strictEqual(s2.totals.totalTokens, 1000);
});

test('不同 agent / 模型 / 机器 各占一行，不互相覆盖', async () => {
  await store.upsertRecords([
    rec({ agent: 'codex', model: 'gpt-5.6-sol', costUSD: 2, totalTokens: 10, reasoningTokens: 7 }),
    rec({ model: 'claude-fable-5', costUSD: 0.5, totalTokens: 5 }),
    rec({ machineId: 'laptop-a', costUSD: 1, totalTokens: 8 }),
  ]);
  const s = await store.querySummary({ username: 'kai' });
  // 3.5(已有 opus@workbox) + 2 + 0.5 + 1
  assert.ok(Math.abs(s.totals.costUSD - 7) < 1e-9);
  const codex = s.byAgent.find(r => r.agent === 'codex');
  assert.strictEqual(codex.reasoningTokens, 7);
});

test('user 分组能把不同用户分开统计', async () => {
  await store.upsertRecords([rec({ username: 'wendy', costUSD: 10, totalTokens: 99 })]);
  const all = await store.querySummary({ groupBy: 'user' });
  const names = all.groups.map(r => r.key);
  assert.ok(names.includes('kai') && names.includes('wendy'));
  const mine = await store.querySummary({ username: 'kai', groupBy: 'user' });
  assert.ok(mine.groups.every(r => r.key === 'kai'));
});

test('日期区间过滤生效', async () => {
  await store.upsertRecords([rec({ date: '2026-07-01', costUSD: 100, totalTokens: 1 })]);
  const inJuly = await store.querySummary({ since: '2026-07-01', until: '2026-07-31' });
  assert.strictEqual(inJuly.totals.costUSD, 100);
  const inAug = await store.querySummary({ since: '2026-08-01', until: '2026-08-31' });
  assert.ok(inAug.totals.costUSD > 0 && inAug.totals.costUSD < 100);
});

test('trend 按日期升序并区分 harness', async () => {
  const s = await store.querySummary({ username: 'kai', groupBy: 'harness' });
  const dates = s.trend.map(r => r.date);
  assert.deepStrictEqual(dates, [...dates].sort());
  assert.ok(s.trend.some(r => r.key === 'codex'));
});

test('查无数据时 totals 不炸', async () => {
  const s = await store.querySummary({ username: '查无此人' });
  assert.deepStrictEqual(s.groups, []);
  assert.ok(s.totals === null || s.totals.costUSD === null);
});

test.after(() => {
  fs.rmSync(path.dirname(TMP_DB), { recursive: true, force: true });
});

test('validateRecord 拦下非字符串的文本字段（数组会被当成 blob 写进库，对象会让整批写到一半抛错）', () => {
  for (const [field, value] of Object.entries({
    username: ['kai'], machineId: { id: 'workbox' }, model: ['claude-opus-5'], date: ['2026-08-16'], agent: ['claude'],
  })) {
    const problem = store.validateRecord(rec({ [field]: value }));
    assert.strictEqual(problem.field, field);
    assert.strictEqual(problem.code, 'usage_field_text');
  }
});
