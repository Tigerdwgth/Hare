// tests/account-quota-crs.test.mts
// 自建中转（CRS）上的 Codex 号额度（lib/account-quota/crs.mts）。本地 HTTP 服务按 CRS 管理接口的真实响应格式回数据
// （/web/auth/login、/admin/openai-accounts，字段取自 CRS 实际返回，数值换成样例）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { CrsQuotaSource } from '../lib/account-quota/crs.mts';
import { dedupe } from '../lib/account-quota/collector.mts';
import type { QuotaRecord } from '../lib/account-quota/shared.mts';

const WEEK = 10080;
function usage(updatedAt: string | null, used: number, resetAt: string) {
  return {
    updatedAt,
    primary: { usedPercent: used, resetAfterSeconds: 598251, windowMinutes: WEEK, resetAt, remainingSeconds: 591595 },
    // 没有第二个窗口时 CRS 就这么记
    secondary: { usedPercent: 0, resetAfterSeconds: 0, windowMinutes: 0, resetAt: updatedAt, remainingSeconds: 0 },
    primaryOverSecondaryPercent: 0,
  };
}
const accounts = [
  { id: 'a1', name: 'team-1', email: 'alice@example.com', accountId: 'ws-alice', planType: 'prolite', isActive: true, schedulable: true,
    status: 'active', codexUsage: usage('2026-12-21T04:50:15.266Z', 1, '2026-12-28T03:01:06.266Z') },
  { id: 'a2', name: 'team-2', email: 'bob@example.com', accountId: 'ws-bob', planType: 'plus', isActive: true, schedulable: false,
    status: 'active', codexUsage: usage('2026-12-21T06:36:13.870Z', 20, '2026-12-27T15:05:24.870Z') },
  // 不该显示的：停用的号、free 号、还没转发过请求（没有额度记录）的号
  { id: 'a3', name: 'off', email: 'carol@example.com', accountId: 'ws-carol', planType: 'plus', isActive: false, codexUsage: usage('2026-12-21T06:00:00.000Z', 5, '2026-12-27T00:00:00.000Z') },
  { id: 'a4', name: 'free', email: 'dave@example.com', accountId: 'ws-dave', planType: 'free', isActive: true, codexUsage: usage('2026-12-21T06:00:00.000Z', 5, '2026-12-27T00:00:00.000Z') },
  { id: 'a5', name: 'new', email: 'erin@example.com', accountId: 'ws-erin', planType: 'plus', isActive: true, codexUsage: null },
];

async function startCrs(t: { after: (fn: () => unknown) => void }) {
  const state = { password: 'admin-secret', tokens: new Set<string>(), logins: 0, listStatus: 200 };
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.method === 'POST' && req.url === '/web/auth/login') {
      const { username, password } = JSON.parse(body);
      if (username !== 'admin' || password !== state.password) { res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"Invalid credentials"}'); return; }
      state.logins++;
      const token = 'session-' + state.logins;
      state.tokens.add(token);
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, token, expiresIn: 86400000, username }));
      return;
    }
    if (req.method === 'GET' && req.url === '/admin/openai-accounts') {
      if (!state.tokens.has(String(req.headers.authorization).replace('Bearer ', ''))) { res.writeHead(401).end('{"error":"Invalid admin token"}'); return; }
      if (state.listStatus !== 200) { res.writeHead(state.listStatus).end('{"error":"upstream"}'); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ success: true, data: accounts }));
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server[Symbol.asyncDispose]());
  return { state, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test('读出中转上可调度的 Codex 号：周窗口、套餐、CRS 记下额度的时间', async (t) => {
  const crs = await startCrs(t);
  const source = new CrsQuotaSource({ name: 'team-relay', url: crs.url, username: 'admin', password: 'admin-secret' });
  const rows = await source.collect();
  assert.deepEqual(rows.map(r => [r.accountKey, r.accountLabel, r.plan]), [
    ['ws-alice', 'alice@example.com（team-relay）', 'prolite'],
    ['ws-bob', 'bob@example.com（team-relay）', 'plus'],
  ]);
  assert.deepEqual(rows[0].windows, [{ id: 'codex-primary', label: '', minutes: WEEK, remainingPercent: 99, resetsAt: Date.parse('2026-12-28T03:01:06.266Z') }]);
  assert.equal(rows[0].fetchedAt, Date.parse('2026-12-21T04:50:15.266Z'));
  assert.equal(rows[0].provider, 'codex');
});

test('管理员令牌复用，失效后重新登录一次', async (t) => {
  const crs = await startCrs(t);
  const source = new CrsQuotaSource({ name: 'team-relay', url: crs.url, username: 'admin', password: 'admin-secret' });
  await source.collect();
  await source.collect();
  assert.equal(crs.state.logins, 1);
  crs.state.tokens.clear(); // CRS 重启或会话到期
  assert.equal((await source.collect()).length, 2);
  assert.equal(crs.state.logins, 2);
});

test('读不到时报在上次见过的号上；一个号都没见过就报在中转名下；不带出密码', async (t) => {
  const crs = await startCrs(t);
  const wrong = new CrsQuotaSource({ name: 'team-relay', url: crs.url, username: 'admin', password: 'wrong-secret' });
  const [failure] = await wrong.collect();
  assert.deepEqual([failure.accountKey, failure.accountLabel, failure.error], ['crs:' + crs.url, 'team-relay', { code: 'unauthorized' }]);
  assert.doesNotMatch(JSON.stringify(failure), /secret/);

  const source = new CrsQuotaSource({ name: 'team-relay', url: crs.url, username: 'admin', password: 'admin-secret' });
  await source.collect();
  crs.state.listStatus = 502;
  const failed = await source.collect();
  assert.deepEqual(failed.map(r => [r.accountKey, r.error?.code, r.windows.length]), [['ws-alice', 'request_failed', 0], ['ws-bob', 'request_failed', 0]]);
});

test('本机登录的号和中转上的同一个号只留一条：读成功的优先，都成功取更新的', () => {
  const row = (fetchedAt: number, label: string, error?: QuotaRecord['error']): QuotaRecord =>
    ({ provider: 'codex', accountKey: 'ws-bob', accountLabel: label, windows: [], fetchedAt, ...(error && { error }) });
  const other: QuotaRecord = { provider: 'claude', accountKey: 'ws-bob', accountLabel: 'bob', windows: [], fetchedAt: 1 };
  assert.deepEqual(dedupe([row(200, 'local'), row(100, 'relay'), other]).map(r => r.accountLabel), ['local', 'bob']);
  assert.deepEqual(dedupe([row(300, 'local', { code: 'expired' }), row(100, 'relay')]).map(r => r.accountLabel), ['relay']);
  assert.deepEqual(dedupe([row(100, 'local'), row(300, 'relay')]).map(r => r.accountLabel), ['relay']);
});
