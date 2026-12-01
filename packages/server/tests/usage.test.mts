import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import harness from './helpers/task-relay.js';
const require = createRequire(import.meta.url);
interface Row { key: string; costUSD: number; totalTokens: number; machine_id: string; machineId: string }
interface Summary { since: string | null; until: string | null; totals: Row; groups: Row[]; trend: Row[]; byMachine: Row[]; machineHarnesses: Row[]; machineModels: Row[]; machineDates: Row[]; availableMachines: Row[]; code?: string }

let h: Awaited<ReturnType<typeof harness.startTaskRelay>>;
const records = [
  { username: 'alice', machineId: 'workbox', agent: 'claude', date: '2026-11-29', model: 'opus', totalTokens: 1e9, costUSD: 10 },
  { username: 'alice', machineId: 'workbox', agent: 'codex', date: '2026-11-30', model: 'gpt-5', totalTokens: 2e9, costUSD: 20 },
  { username: 'bob', machineId: 'workbox', agent: 'claude', date: '2026-11-29', model: 'opus', totalTokens: 3e9, costUSD: 30 },
  { username: 'bob', machineId: 'laptop-a', agent: 'opencode', date: '2026-11-30', model: 'qwen', totalTokens: 4e9, costUSD: 40 },
  { username: 'alice', machineId: 'gpubox1', agent: 'claude', date: '2026-10-01', model: 'opus', totalTokens: 5e9, costUSD: 50 },
  { username: 'bob', machineId: 'laptop-a', agent: 'opencode', date: '2026-12-01', model: 'qwen', totalTokens: 6e9, costUSD: 0 },
];
async function postRecords(token: string, rows: unknown) {
  return fetch(`http://127.0.0.1:${h.port}/api/usage/report`, { method: 'POST', headers: { 'x-machine-token': token, 'Content-Type': 'application/json' }, body: JSON.stringify({ records: rows }) });
}
async function report() {
  for (const [machineId, token] of Object.entries(h.tokens)) {
    const rows = records.filter(row => row.machineId === machineId);
    const response = await postRecords(token, rows);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { written: number }).written, rows.length);
  }
}
const summary = (query = '', user = 'alice'): Promise<{status:number; body:Summary}> => h.request('GET', '/api/usage/summary?' + query, { token: h.jwts[user] });
before(async () => {
  h = await harness.startTaskRelay({ users: [['alice', 'password', 'admin'], ['bob', 'password']], machines: ['workbox', 'laptop-a', 'gpubox1'] });
  await report();
});
after(async () => { await h.stop(); });
test('usage report checks the reporting machine before accepting any rows', async () => {
  const valid = { ...records[0], costUSD: 1 };
  // A trailing malformed record keeps this validation probe side-effect free on older relays.
  const response = await postRecords(h.tokens.workbox, [valid, records[3], null]);
  assert.equal(response.status, 403);
  assert.deepEqual((await response.json() as { params: object }).params, { index: 1, field: 'machineId' });
  assert.equal((await summary('machineId=workbox')).body.totals.costUSD, 60);
});
test('usage report validation identifies the record and field for translation', async () => {
  const response = await postRecords(h.tokens.workbox, [records[0], { ...records[1], totalTokens: -1 }]);
  assert.equal(response.status, 400);
  const problem = await response.json() as { code: string; params: object };
  assert.equal(problem.code, 'usage_nonnegative_number');
  assert.deepEqual(problem.params, { index: 1, field: 'totalTokens' });
});
test('real report is idempotent and persisted; machine ranking and breakdowns reconcile', async () => {
  await report();
  const { status, body } = await summary('since=2026-11-29&until=2026-11-30');
  assert.equal(status, 200); assert.equal(body.totals.costUSD, 100); assert.equal(body.totals.totalTokens, 1e10);
  assert.deepEqual(body.groups.map(r => [r.key, r.costUSD]), [['workbox',60], ['laptop-a',40]]);
  for (const machine of body.byMachine) {
    for (const rows of [body.machineHarnesses, body.machineModels, body.machineDates]) {
      assert.equal(rows.filter(r => r.machine_id === machine.machineId).reduce((sum, r) => sum+r.costUSD, 0), machine.costUSD);
    }
  }
  const SQL = await require('sql.js')();
  const db = new SQL.Database(fs.readFileSync(path.join(h.dataDir, 'users.db')));
  assert.equal(db.exec('SELECT COUNT(*) FROM usage_records')[0].values[0][0], records.length); db.close();
});
test('machine multiselect combines with all groupings and date bounds, preserving filter options', async () => {
  for (const groupBy of ['machine', 'user', 'harness', 'model']) {
    const { body } = await summary(`groupBy=${groupBy}&since=2026-11-29&until=2026-11-30&machineId=workbox&machineId=laptop-a`);
    assert.equal(body.groups.reduce((sum,r) => sum+r.costUSD,0), 100);
    assert.equal(body.trend.reduce((sum,r) => sum+r.costUSD,0),100);
  }
  const { body } = await summary('machineId=laptop-a&since=2026-11-29&until=2026-11-30&groupBy=user');
  assert.deepEqual(body.groups.map(r => r.key), ['bob']); assert.equal(body.totals.costUSD,40);
  assert.equal(body.availableMachines.length,2);
});
test('ordinary user cannot widen scope with username or machine filters; admin may restrict to self', async () => {
  const { body } = await summary('username=alice&groupBy=user&machineId=workbox&machineId=gpubox1', 'bob');
  assert.deepEqual(body.groups.map(r => r.key), ['bob']); assert.equal(body.totals.costUSD,30);
  assert.deepEqual(body.availableMachines.map(r => r.machineId), ['laptop-a','workbox']);
  assert.ok(body.machineModels.every(r => r.machine_id === 'workbox'));
  const self = await summary('username=alice'); assert.equal(self.body.totals.costUSD,80);
});
test('empty selection result and zero-cost tokens remain distinct', async () => {
  const empty = await summary('machineId=gpubox1','bob'); assert.deepEqual(empty.body.groups,[]);
  const free = await summary('since=2026-12-01&until=2026-12-01','bob');
  assert.equal(free.body.totals.costUSD,0); assert.equal(free.body.totals.totalTokens,6e9); assert.equal(free.body.groups.length,1);
});
test('reported-day windows use the latest date within the authorized user and machine selection', async () => {
  const { body: all } = await summary('days=7');
  assert.deepEqual([all.since, all.until, all.totals.costUSD], ['2026-11-25', '2026-12-01', 100]);
  const { body: self } = await summary('days=1&username=alice');
  assert.deepEqual([self.since, self.until, self.totals.costUSD], ['2026-11-30', '2026-11-30', 20]);
  const { body: machine } = await summary('days=30&machineId=gpubox1');
  assert.deepEqual([machine.since, machine.until, machine.totals.costUSD], ['2026-09-02', '2026-10-01', 50]);
  const { body: empty } = await summary('days=1&username=alice&machineId=gpubox1', 'bob');
  assert.deepEqual([empty.since, empty.until, empty.groups], [null, null, []]);
});
test('query boundary rejects invalid dimensions and structured machine filters with a translated code', async () => {
  for (const query of ['groupBy=unknown', 'machineId[x]=workbox', 'machineId=', 'groupBy=machine&groupBy=user',
    'days=0', 'days=1&days=7', 'days=1&since=2026-11-29', 'days=30&until=2026-11-30']) {
    const result = await summary(query); assert.equal(result.status,400); assert.equal(typeof result.body.code,'string');
  }
  const denied = await h.request('GET','/api/usage/summary'); assert.equal(denied.status,401);
});
