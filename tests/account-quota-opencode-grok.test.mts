import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { collectOpenCode, parseConsoleUsage, parseGoUsage } from '../lib/account-quota/opencode.mts';
import { collectGrok, parseGrokUsage, grokSubscription } from '../lib/account-quota/grok.mts';

async function isolate(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'hare-go-grok-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, machineId: 'workbox', env: {} as NodeJS.ProcessEnv };
}

function observeRequests(t: TestContext) {
  const methods: string[] = [];
  const events = channel('undici:request:create');
  const observe = (msg: unknown) => methods.push((msg as {request: {method: string}}).request.method);
  events.subscribe(observe);
  t.after(() => { events.unsubscribe(observe); });
  return methods;
}

// anomalyco/opencode v1.19.6 packages/console/app/src/routes/zen/go/v1/usage.ts
// and @slkiser/opencode-quota@5.0.3 dist/lib/opencode-go.js (Console status).
test('OpenCode Go API and Console meters preserve all three windows and depletion', () => {
  const time = '2030-01-01T03:00:00Z';
  const rolling = {status: 'ok', percent: 12.5, resetsAt: time};
  const windows = parseGoUsage({usage: {rolling, weekly: {...rolling, status: 'rate-limited'}, monthly: rolling}});
  assert.deepEqual(windows.map(w => [w.minutes, w.remainingPercent, w.resetsAt]), [
    [300, 87.5, Date.parse(time)], [10080, 0, Date.parse(time)], [43200, 87.5, Date.parse(time)],
  ]);
  const meter = {usedMicroCents: '25', limitMicroCents: '100'};
  const consoleWindows = parseConsoleUsage({access: {
    endsAt: time, meters: {fiveHour: {...meter, resetsAt: '2030-01-01T01:00:00Z'}, week: meter, month: meter},
  }});
  assert.deepEqual(consoleWindows.map(w => [w.minutes, w.remainingPercent]), [[300, 75], [10080, 75], [43200, 75]]);
  assert.equal(consoleWindows[1].resetsAt, Date.parse(time));
  assert.deepEqual(parseConsoleUsage({access: null}), []);
  assert.throws(() => parseGoUsage({usage: {rolling: {...rolling, percent: null}, weekly: rolling, monthly: rolling}}));
});

// anomalyco/opencode dev packages/core/src/{credential/sql.ts,plugin/provider/opencode.ts}
// and the migration 20260805200742_import_legacy_credentials.ts.
test('OpenCode reads every Console member in SQLite, skips foreign Console logins, and leaves credentials untouched', async t => {
  const ctx = await isolate(t);
  const requests = observeRequests(t);
  const data = join(ctx.home, 'xdg', 'opencode');
  await mkdir(data, {recursive: true});
  ctx.env.XDG_DATA_HOME = join(ctx.home, 'xdg');
  ctx.env.OPENCODE_DB = 'profile.db';
  const file = join(data, 'profile.db');
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, label TEXT, value TEXT, time_updated INTEGER)');
  const save = db.prepare('INSERT INTO credential VALUES (?, ?, 1, ?, ?, 1)');
  for (const [id, org, server] of [['one', 'team-a', 'https://opencode.ai/console'], ['two', 'team-b', 'https://console.opencode.ai'], ['three', 'elsewhere', 'https://relay.example.com']]) {
    save.run(id, 'opencode', 'default', JSON.stringify({
      type: 'oauth', methodID: 'device', refresh: 'unused-refresh', access: 'unused-access', expires: 1,
      metadata: {email: 'alice@example.com', accountID: 'alice', orgID: org, server},
    }));
  }
  // Once v2 owns the logins, a retained pre-migration auth.json must not resurrect a logged-out account.
  await writeFile(join(data, 'auth.json'), '{malformed}');
  const before = await readFile(file);
  const wal = await readFile(file + '-wal');
  const rows = await collectOpenCode(ctx);
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map(r => r.accountKey)).size, 2);
  for (const row of rows) {
    assert.equal(row.error?.code, 'expired');
    assert.match(row.accountLabel, /alice@example.com/);
    assert.doesNotMatch(JSON.stringify(row), /unused-(access|refresh)/);
  }
  assert.deepEqual(await readFile(file), before);
  assert.deepEqual(await readFile(file + '-wal'), wal);
  assert.deepEqual(requests, []);
});

test('OpenCode v1 reads stored logins while a v1 session database exists', async t => {
  const ctx = await isolate(t);
  const dir = join(ctx.home, '.local', 'share', 'opencode');
  await mkdir(dir, {recursive: true});
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec('CREATE TABLE session (id TEXT PRIMARY KEY)');
  db.close();
  const file = join(dir, 'auth.json');
  const bytes = JSON.stringify({opencode: {type: 'oauth', access: 'unused', refresh: 'unused', expires: 1, accountId: 'alice'}});
  await writeFile(file, bytes);
  assert.equal((await collectOpenCode(ctx))[0].error?.code, 'expired');
  assert.equal(await readFile(file, 'utf8'), bytes);
});

// xai-org/grok-build crates/codegen/xai-grok-shell/src/extensions/billing.rs
// and slkiser/opencode-quota v5.0.3 tests/fixtures/xai/{supergrok-weekly,
// subscriptions-heavy.sanitized}.json (trimmed to quota and tier fields).
test('Grok preserves the billing period and the protobuf omitted-zero usage, and identifies active subscriptions', () => {
  const currentPeriod = {type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2030-01-01T00:00:00Z', end: '2030-01-08T00:00:00Z'};
  assert.deepEqual(parseGrokUsage({config: {currentPeriod}}), [
    {id: 'weekly', label: '', minutes: 10080, remainingPercent: 100, resetsAt: Date.parse(currentPeriod.end)},
  ]);
  const [w] = parseGrokUsage({config: {creditUsagePercent: 43.8, currentPeriod: {...currentPeriod, type: 'USAGE_PERIOD_TYPE_MONTHLY'}}});
  assert.equal(w.remainingPercent, 56.2);
  assert.equal(w.minutes, 43200);
  assert.throws(() => parseGrokUsage({config: {creditUsagePercent: '44'}}));
  assert.equal(grokSubscription({subscriptions: [{status: 'SUBSCRIPTION_STATUS_ACTIVE', tier: 'SUBSCRIPTION_TIER_SUPER_GROK_HEAVY'}]}), 'SuperGrok Heavy');
  const heavy = {status: 'SUBSCRIPTION_STATUS_ACTIVE', tier: 'SUBSCRIPTION_TIER_SUPER_GROK_PRO',
    activeOffer: {providerOfferId: 'heavy-p3m-30-may2026', type: 'ACTIVE_OFFER_DISCOUNT'}};
  assert.equal(grokSubscription({subscriptions: [heavy]}), 'SuperGrok Heavy');
  const weekly = {type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-07-13T02:24:00.983423+00:00', end: '2026-07-20T02:24:00.983423+00:00'};
  assert.equal(parseGrokUsage({config: {currentPeriod: weekly, creditUsagePercent: 5, isUnifiedBillingUser: true}})[0].remainingPercent, 95);
  assert.equal(grokSubscription({subscriptions: []}), undefined);
});

// xai-org/grok-build crates/codegen/xai-grok-login/src/{model,storage}.rs.
test('Grok reads scoped auth.json without refreshing, filters API/enterprise logins, and never returns bearer credentials', async t => {
  const ctx = await isolate(t);
  const file = join(ctx.home, 'auth.json');
  ctx.env.GROK_AUTH_PATH = file;
  const requests = observeRequests(t);
  assert.deepEqual(await collectGrok(ctx), []);
  const auth = {key: 'unused-access', refresh_token: 'unused-refresh', user_id: 'alice', email: 'alice@example.com',
    auth_mode: 'oidc', create_time: '2020-01-01T00:00:00Z', oidc_issuer: 'https://auth.x.ai'};
  const other = {'xai::api_key': {...auth, auth_mode: 'api_key'}, enterprise: {...auth, oidc_issuer: 'https://relay.example.com'}};
  await writeFile(file, JSON.stringify(other));
  assert.deepEqual(await collectGrok(ctx), []);
  const bytes = JSON.stringify({...other, 'https://auth.x.ai::cli': auth}, null, 2);
  await writeFile(file, bytes);
  const [row] = await collectGrok(ctx);
  assert.equal(row.error?.code, 'expired');
  assert.equal(row.accountLabel, 'alice@example.com');
  assert.equal(row.accountKey, 'alice');
  assert.doesNotMatch(JSON.stringify(row), /unused-(access|refresh)/);
  assert.equal(await readFile(file, 'utf8'), bytes);
  assert.deepEqual(requests, []);
});

test('Go key aliases deduplicate across installs and malformed keys never enter records or trigger refresh', async t => {
  const ctx = await isolate(t);
  const requests = observeRequests(t);
  const data = join(ctx.home, '.local', 'share', 'opencode');
  const dir = join(ctx.home, '.config', 'opencode');
  await mkdir(data, {recursive: true});
  await mkdir(dir, {recursive: true});
  // A newline in a pasted key fails HTTP header validation before any network access.
  const pasted = 'example-first-line\nexample-second-line';
  const auth = join(data, 'auth.json');
  const bytes = JSON.stringify({'opencode-go': {type: 'api', key: pasted}});
  await writeFile(auth, bytes);
  await writeFile(join(dir, 'opencode.jsonc'), JSON.stringify({providers: {opencode: {settings: {apiKey: '{env:OPENCODE_API_KEY}'}}}}));
  ctx.env.OPENCODE_API_KEY = pasted;
  const records = await collectOpenCode(ctx);
  assert.equal(records.length, 1);
  assert.match(records[0].accountKey, /^key:[0-9a-f]{64}$/);
  assert.equal(records[0].error?.code, 'request_failed');
  assert.doesNotMatch(JSON.stringify(records), /example-(first|second)-line/);
  assert.equal((await collectOpenCode({...ctx, machineId: 'laptop-a'}))[0].accountKey, records[0].accountKey);
  assert.equal(await readFile(auth, 'utf8'), bytes);
  assert.deepEqual(requests, []);
});
