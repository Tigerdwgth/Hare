import { test } from 'node:test';
import assert from 'node:assert/strict';
import { componentPageUrl, componentSignature, wikiComponentUrl } from '../feishu-embed.mts';
import { startTaskRelay } from './helpers/task-relay.js';

test('wiki component opens the underlying object on the tenant domain with its anchor', () => {
  const link = 'https://workbox.feishu.cn/drive/wiki/NodeToken?from=project#heading';
  for (const [type, path] of [['docx', 'docx'], ['doc', 'docs'], ['sheet', 'sheets']]) {
    assert.equal(wikiComponentUrl(link, { obj_type: type, obj_token: 'ObjectToken', title: '' }),
      `https://workbox.feishu.cn/${path}/ObjectToken?from=project#heading`);
  }
  assert.throws(() => wikiComponentUrl(link, { obj_type: 'bitable', obj_token: 'ObjectToken', title: '' }), { code: 'embed_unsupported' });
});

test('component signature matches the official millisecond SHA-1 vector', () => {
  assert.equal(componentSignature('a885c93b03d6b6057e992ddda519e6ac857b5d6c', 'Y7a8KkqX041bsSwT', 1609904126124, 'https://m.mm.cn/ttc/3541093/3131_1.html'), 'fc87e50e5fa427ffad0685cc5040a004531d8e9c');
});
test('component page URL excludes both query and fragment and binds to the requesting host', () => {
  for (const suffix of ['?open=workbox#notes', '#notes?open=workbox']) assert.equal(componentPageUrl(`https://relay.example.com/m${suffix}`, 'https://relay.example.com', 'relay.example.com'), 'https://relay.example.com/m');
  for (const value of [null, 'invalid', 'https://other.example.com/', 'https://alice@relay.example.com/']) assert.throws(() => componentPageUrl(value, 'https://relay.example.com', 'relay.example.com'));
  assert.throws(() => componentPageUrl('https://relay.example.com/', undefined, 'relay.example.com'));
});
test('real relay requires Hare authentication, reports missing app/account, and never returns secrets', async t => {
  const h = await startTaskRelay({ users: [['alice', 'password']], machines: [] });
  t.after(() => h.stop());
  const origin = `http://127.0.0.1:${h.port}`;
  const request = (token: string, url = origin) => fetch(`${origin}/api/feishu/embed`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ url }) });
  assert.equal((await request('invalid')).status, 401);
  let response = await request(h.jwts.alice);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(((await response.json()) as { code: string }).code, 'embed_not_configured');
  assert.equal(((await (await request(h.jwts.alice, 'https://other.example.com/')).json()) as { code: string }).code, 'sync_bad_origin');
  const { FeishuSync } = await import('../feishu-sync.mts');
  const { FeishuStore } = await import('../feishu-store.mts');
  const auth = await import('../auth.js');
  const sync = new FeishuSync(h.relay, new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens')), { appId: 'test-app', appSecret: 'test-app-secret', domain: 'feishu' });
  h.relay.feishu = sync;
  t.after(() => sync.close());
  response = await request(h.jwts.alice);
  const body = await response.text(); assert.equal(JSON.parse(body).code, 'embed_connect'); assert.equal(body.includes('test-app-secret'), false);
});
