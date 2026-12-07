// Exercise the production collector, fetch transport, expiry and read-only file
// access together. TLS terminates on loopback, with a CA trusted only by the child.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as httpsServer } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

test('overlapping refreshes share one request and Retry-After still permits local logout and account switches', {
  skip: !process.allowedNodeEnvironmentFlags.has('--use-env-proxy') && 'Node native HTTPS proxy support required',
}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'quota-backoff-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'profile');
  await mkdir(dir);
  const profile = join(dir, '.claude.json');
  const secret = join(dir, '.credentials.json');
  const bytes = JSON.stringify({ claudeAiOauth: { accessToken:'sample', refreshToken:'never-sent', subscriptionType:'pro' } });
  await writeFile(secret, bytes);
  await writeFile(profile, JSON.stringify({ oauthAccount: { accountUuid:'alice', emailAddress:'alice@example.com' } }));
  const key = join(home, 'key'), cert = join(home, 'cert');
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
    '-nodes','-keyout',key,'-out',cert,'-days','1','-subj','/CN=api.anthropic.com','-addext','subjectAltName=DNS:api.anthropic.com']);
  const requests: string[] = [];
  const provider = httpsServer({key:await readFile(key),cert:await readFile(cert)}, (req,res) => {
    requests.push(req.method + ' ' + req.url);
    assert.equal(req.headers.authorization, 'Bearer sample');
    assert.equal(req.headers['anthropic-beta'], 'oauth-2025-04-20');
    if (requests.length === 1) {
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({ seven_day:{ utilization:32, resets_at:'2030-12-01T00:00:00Z' } }));
    } else {
      res.writeHead(429,{'retry-after':'1800'});
      res.end();
    }
  });
  provider.listen(0,'127.0.0.1');
  await once(provider,'listening');
  t.after(()=>provider[Symbol.asyncDispose]());
  const proxy = createServer();
  proxy.on('connect',(req,client,head)=>{
    assert.equal(req.url, 'api.anthropic.com:443');
    const upstream = connect((provider.address() as AddressInfo).port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    client.on('close',()=>upstream.destroy());
  });
  proxy.listen(0,'127.0.0.1');
  await once(proxy,'listening');
  t.after(()=>proxy[Symbol.asyncDispose]());
  const module = new URL('../lib/account-quota/collector.mts', import.meta.url);
  const program = `import {AccountQuotaCollector} from ${JSON.stringify(module.href)};
    import {unlink,writeFile} from 'node:fs/promises';
    const collector = new AccountQuotaCollector('workbox');
    const first = await Promise.all([collector.collect(),collector.collect()]);
    const limited = await collector.collect();
    await unlink(process.env.PROFILE);
    const loggedOut = await collector.collect();
    await writeFile(process.env.PROFILE, JSON.stringify({oauthAccount:{accountUuid:'bob',emailAddress:'bob@example.com'}}));
    const switched = await collector.collect();
    console.log(JSON.stringify({first,limited,loggedOut,switched}));`;
  const {stdout} = await promisify(execFile)(process.execPath,['--use-env-proxy','--input-type=module','-e',program], {
    env:{ HOME:home, CLAUDE_CONFIG_DIR:dir, PROFILE:profile, PATH:'', NODE_EXTRA_CA_CERTS:cert,
      HTTPS_PROXY:'http://127.0.0.1:'+(proxy.address() as AddressInfo).port },
  });
  const {first,limited,loggedOut,switched} = JSON.parse(stdout);
  assert.deepEqual(first[0],first[1]);
  assert.equal(first[0][0].windows[0].remainingPercent,68);
  assert.equal(limited[0].error.code,'rate_limited');
  assert.ok(limited[0].error.retryAt > Date.now()+29*60_000);
  assert.deepEqual(loggedOut,[]);
  assert.equal(switched[0].accountKey,'bob');
  assert.equal(switched[0].error.retryAt,limited[0].error.retryAt);
  assert.deepEqual(requests,['GET /api/oauth/usage','GET /api/oauth/usage']);
  assert.equal(await readFile(secret,'utf8'),bytes);
  assert.doesNotMatch(stdout,/never-sent|Bearer sample/);
});
