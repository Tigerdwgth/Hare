import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { collectCodex, parseCodexUsage } from '../lib/account-quota/codex.mts';

test('Codex rejects a quota response from a different workspace', () => {
  // rust-v0.172.0 GetAccountRateLimitsResponse adds accountId. Earlier versions omit it.
  const rateLimits = { primary: null, secondary: null };
  assert.throws(() => parseCodexUsage({ accountId: 'bob', rateLimits }, 'alice'), { code: 'invalid_data' });
  assert.deepEqual(parseCodexUsage({ accountId: null, rateLimits }, 'alice').windows, []);
  assert.deepEqual(parseCodexUsage({ rateLimits }, 'alice').windows, []);
});

test('official Codex app-server queries local ChatGPT usage, preserves credentials and sanitizes failures', async t => {
  const home = await mkdtemp(join(tmpdir(), 'hare-codex-quota-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, '.codex');
  await mkdir(dir);

  // The installed client may also check for updates, plugins and app config.
  // Refuse all proxy requests locally. Only this test's loopback backend bypasses it.
  const deny = createServer((_req, res) => res.writeHead(403).end());
  deny.on('connect', (_req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'));
  deny.listen(0, '127.0.0.1');
  await once(deny, 'listening');
  t.after(() => deny[Symbol.asyncDispose]());
  const proxy = 'http://127.0.0.1:' + (deny.address() as AddressInfo).port;
  const env = {
    PATH: process.env.PATH, HOME: home, CODEX_HOME: dir, TMPDIR: home,
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '127.0.0.1',
  };
  const version = spawnSync('codex', ['--version'], { cwd: home, env, encoding: 'utf8' });
  if ((version.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return t.skip('Codex CLI is unavailable');
  assert.equal(version.status, 0, 'installed codex --version under temporary HOME');

  // openai/codex backend-client/src/client.rs::usage_payload_maps_primary_and_additional_rate_limits.
  const window = (used: number, seconds: number) => ({
    used_percent: used, limit_window_seconds: seconds, reset_after_seconds: 600, reset_at: 1_860_000_000,
  });
  const usage = {
    account_id: 'workbox', user_id: 'alice', plan_type: 'plus',
    rate_limit: { allowed: true, limit_reached: false, primary_window: window(21, 18_000), secondary_window: window(32, 604_800) },
    credits: { has_credits: true, unlimited: false, balance: '23.75' },
  };
  const jwt = (payload: object) => [Buffer.from('{}').toString('base64url'), Buffer.from(JSON.stringify(payload)).toString('base64url'), 'fixture'].join('.');
  const access = jwt({ exp: Math.floor(Date.now() / 1000) + 3600 });
  const auth = {
    auth_mode: 'chatgpt', OPENAI_API_KEY: 'unused', last_refresh: new Date().toISOString(),
    tokens: { account_id: 'workbox', access_token: access, refresh_token: 'unusable-fixture',
      id_token: jwt({ email: 'alice@example.com', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'workbox' } }) },
  };
  const bytes = JSON.stringify(auth);
  const credentialFile = join(dir, 'auth.json');
  await writeFile(credentialFile, bytes);
  const requests: { method?: string; workspace: boolean; authorized: boolean }[] = [];
  let usageStatus = 200;
  const backend = createServer((req, res) => {
    if (req.url?.split('?')[0] !== '/backend-api/wham/usage') { res.writeHead(404).end(); return; }
    requests.push({ method: req.method, workspace: req.headers['chatgpt-account-id'] === 'workbox', authorized: req.headers.authorization === 'Bearer ' + access });
    res.writeHead(usageStatus, { 'Content-Type': 'application/json' }).end(JSON.stringify(usageStatus === 200 ? usage : { detail: 'private-upstream-body' }));
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  t.after(() => backend[Symbol.asyncDispose]());
  const configFile = join(dir, 'config.toml');
  const config = [
    'chatgpt_base_url = "http://127.0.0.1:' + (backend.address() as AddressInfo).port + '/backend-api"',
    'cli_auth_credentials_store = "file"', 'check_for_update_on_startup = false',
    '[analytics]', 'enabled = false', '[feedback]', 'enabled = false',
  ].join('\n');
  await writeFile(configFile, config);
  const ctx = { home, machineId: 'workbox', env };
  const [row] = await collectCodex(ctx);
  assert.equal(row.accountKey, 'workbox');
  assert.equal(row.accountLabel, 'alice@example.com');
  assert.equal(row.plan, 'plus');
  assert.deepEqual(row.windows.map(w => [w.minutes, w.remainingPercent, w.resetsAt]), [
    [300, 79, 1_860_000_000_000], [10080, 68, 1_860_000_000_000],
  ]);
  assert.deepEqual(row.credits, { hasCredits: true, unlimited: false, balance: '23.75' });
  assert.deepEqual(requests, [{ method: 'GET', workspace: true, authorized: true }]);
  assert.equal(await readFile(credentialFile, 'utf8'), bytes);
  const noEmail = { 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'workbox' } };
  await writeFile(credentialFile, JSON.stringify({ ...auth, tokens: { ...auth.tokens, id_token: jwt(noEmail) } }));
  const [withoutEmail] = await collectCodex(ctx);
  assert.equal(withoutEmail.accountLabel, 'workbox');
  assert.equal(withoutEmail.accountKey, 'workbox');
  assert.equal(withoutEmail.windows.length, 2);

  usage.plan_type = 'free';
  assert.deepEqual(await collectCodex(ctx), []);
  usage.plan_type = 'plus';
  const count = requests.length;
  for (const alternative of [{ personal_access_token: 'unused' }, { bedrock_api_key: {} },
    { bedrock_access_keys: {} }, { OPENAI_API_KEY: 'unused' }]) {
    await writeFile(credentialFile, JSON.stringify({ tokens: auth.tokens, ...alternative }));
    assert.deepEqual(await collectCodex(ctx), []);
  }
  assert.equal(requests.length, count);
  await writeFile(credentialFile, bytes);
  usageStatus = 503;
  const [failure] = await collectCodex(ctx);
  assert.deepEqual(failure.error, { code: 'request_failed' });
  assert.doesNotMatch(JSON.stringify(failure), /private-upstream-body|fixture/);
  await writeFile(credentialFile, JSON.stringify({ ...auth, tokens: { ...auth.tokens, id_token: undefined } }));
  const [missingClaims] = await collectCodex(ctx);
  assert.equal(missingClaims.accountKey, 'workbox');
  assert.equal(missingClaims.accountLabel, 'workbox');
  assert.deepEqual(missingClaims.error, { code: 'unauthorized' });

  const before = requests.length;
  await writeFile(configFile, 'model_provider = "custom"\n' + config);
  assert.deepEqual(await collectCodex(ctx), []);
  assert.equal(requests.length, before);
});
