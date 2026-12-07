// Integration with the official Antigravity CLI. An installed agy or HARE_TEST_AGY
// pointing to Google's extracted binary enables the live CLI case. All requests
// terminate on the loopback TLS server. It never contacts a Google account.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { collectAgy, parseAgyLogin } from '../lib/account-quota/agy.mts';

const profile = { auth_method: 'consumer', unified: true, id_token_email: 'alice@example.com', project_id: 'example',
  user_tier: 'g1-pro-tier', tier_display_name: 'Google AI Pro',
  token: { token_type: 'Bearer', access_token: 'sample', refresh_token: 'unused-refresh', expiry: '2099-01-01T00:00:00Z' } };

test('agy strips refresh credentials and omits free tiers and signed-out metadata', () => {
  const login = parseAgyLogin(JSON.stringify(profile));
  assert.ok(login);
  assert.equal(login.id_token_email, 'alice@example.com');
  assert.equal(login.tier_display_name, 'Google AI Pro');
  assert.doesNotMatch(JSON.stringify(login), /refresh/);
  assert.equal(parseAgyLogin(JSON.stringify({...profile, token: null})), undefined);
  assert.equal(parseAgyLogin(JSON.stringify({...profile, user_tier: 'free-tier'})), undefined);
});

test('agy reads both Darwin go-keyring encodings and rejects corrupt payloads', () => {
  // zalando/go-keyring keyring_darwin.go, macOSXKeychain.Get and setCommand.
  const json = JSON.stringify(profile);
  const hex = Buffer.from(json).toString('hex');
  const b64 = Buffer.from(json).toString('base64');
  const expected = parseAgyLogin(json);
  assert.deepEqual(parseAgyLogin('go-keyring-encoded:' + hex.toUpperCase()), expected);
  assert.deepEqual(parseAgyLogin('go-keyring-base64:' + b64), expected);
  assert.throws(() => parseAgyLogin('go-keyring-encoded:' + hex + 'xx'));
  assert.throws(() => parseAgyLogin('go-keyring-base64:' + b64 + '?'));
});

test('agy skips credential storage when the CLI is absent', async t => {
  const home = await mkdtemp(join(tmpdir(), 'hare-agy-test-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const dir = join(home, '.gemini', 'antigravity-cli');
  await mkdir(dir, {recursive: true});
  await writeFile(join(dir, 'antigravity-oauth-token'), '{broken}');
  assert.deepEqual(await collectAgy({home, machineId: 'workbox', env: {PATH: home}}), []);
});

test('official agy reads only an access-token pipe and reports quota without refreshing or changing stored credentials', async t => {
  let installed = process.env.HARE_TEST_AGY;
  if (!installed) {
    for (const dir of (process.env.PATH ?? '').split(delimiter)) {
      const candidate = join(dir, 'agy');
      try { await access(candidate); installed = candidate; break; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
  }
  if (!installed) return t.skip('official agy binary unavailable');
  const home = await mkdtemp(join(tmpdir(), 'hare-agy-test-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const bin = join(home, 'bin');
  const dir = join(home, '.gemini', 'antigravity-cli');
  await Promise.all([mkdir(bin), mkdir(dir, {recursive: true})]);
  await symlink(installed, join(bin, 'agy'));
  const file = join(dir, 'antigravity-oauth-token');
  const bytes = JSON.stringify(profile, null, 2);
  await writeFile(file, bytes);
  const cert = join(home, 'ca.pem');
  const key = join(home, 'key.pem');
  await promisify(execFile)('openssl', ['req','-newkey','rsa:2048','-x509','-nodes','-days','1','-keyout',key,
    '-out',cert,'-subj','/CN=*.googleapis.com','-addext','subjectAltName=DNS:*.googleapis.com']);

  const requests: string[] = [];
  const foreignHosts: string[] = [];
  let sentRefresh = false;
  let readWithAccess = false;
  let status = 200;
  // QuotaSummaryGroup and QuotaSummaryBucket protobuf JSON, as consumed by
  // agy 1.5.25. The process runs its real auth, eligibility and usage code.
  const google = createHttpsServer({key: await readFile(key), cert: await readFile(cert)}, async (req, res) => {
    const path = req.url!;
    requests.push(req.method + ' ' + path);
    for await (const chunk of req) if (chunk.toString().includes('unused-refresh')) sentRefresh = true;
    let payload: unknown = {};
    if (path === '/v1internal:loadCodeAssist') payload = {cloudaicompanionProject: 'example',
      currentTier: {id: 'g1-pro-tier', name: 'Google AI Pro'}, paidTier: {id: 'g1-pro-tier', name: 'Google AI Pro'}};
    if (path === '/oauth2/v2/userinfo') payload = {id: 'alice', email: 'alice@example.com'};
    if (path === '/v1internal:retrieveUserQuotaSummary') {
      if (req.headers.authorization === 'Bearer sample') readWithAccess = true;
      payload = {groups: [{displayName: 'Gemini Models', buckets: [{bucketId: 'gemini-weekly', displayName: 'Weekly Limit Remaining',
        window: 'weekly', remainingFraction: 0.75, resetTime: '2099-01-01T00:00:00Z'}]}]};
    }
    res.writeHead(path.startsWith('/v1internal:') ? status : 200, {'Content-Type': 'application/json'});
    res.end(JSON.stringify(payload));
  });
  google.listen(0, '127.0.0.1');
  await once(google, 'listening');
  t.after(async () => {
    google.closeAllConnections();
    await google[Symbol.asyncDispose]();
  });
  const proxy = createServer();
  const tunnels = new Set<import('node:stream').Duplex>();
  proxy.on('connect', (req, socket, head) => {
    if (!/^[a-z0-9.-]+\.googleapis\.com:443$/.test(req.url!)) {
      foreignHosts.push(req.url!);
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    tunnels.add(socket);
    const upstream = connect((google.address() as AddressInfo).port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    socket.on('error', () => upstream.destroy());
    upstream.on('error', () => socket.destroy());
    socket.on('close', () => { tunnels.delete(socket); upstream.destroy(); });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(async () => {
    for (const socket of tunnels) socket.destroy();
    await proxy[Symbol.asyncDispose]();
  });
  const proxyUrl = 'http://127.0.0.1:' + (proxy.address() as AddressInfo).port;
  const ctx = {home, machineId: 'workbox', env: {PATH: bin, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1',
    HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, SSL_CERT_FILE: cert}};
  const [record] = await collectAgy(ctx);
  assert.equal(record.error, undefined);
  assert.equal(record.accountLabel, 'alice@example.com');
  assert.equal(record.plan, 'Google AI Pro');
  assert.equal(record.windows[0].remainingPercent, 75);
  assert.equal(await readFile(file, 'utf8'), bytes);
  assert.deepEqual(await readdir(dir), ['antigravity-oauth-token']);
  assert.ok(requests.includes('POST /v1internal:retrieveUserQuotaSummary'));
  status = 401;
  assert.equal((await collectAgy(ctx))[0].error?.code, 'unauthorized');
  assert.equal(readWithAccess, true);
  assert.equal(sentRefresh, false);
  assert.deepEqual(foreignHosts, []);
  assert.ok(!requests.some(path => /\/token(?:[/?]|$)|refresh/i.test(path)));
  const before = requests.length;
  const retryAt = Date.now() + 300000;
  assert.deepEqual((await collectAgy({...ctx, retryAt}))[0].error, {code: 'rate_limited', retryAt});
  const expired = JSON.stringify({...profile, token: {...profile.token, expiry: '2001-01-01T00:00:00Z'}});
  await writeFile(file, expired);
  assert.equal((await collectAgy(ctx))[0].error?.code, 'expired');
  assert.equal(requests.length, before);
  assert.equal(await readFile(file, 'utf8'), expired);
});
