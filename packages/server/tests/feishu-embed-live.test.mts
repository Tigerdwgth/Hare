import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FeishuApi } from '../feishu-api.mts';
import { componentAuth } from '../feishu-embed.mts';
const access = process.env.HARE_FEISHU_TEST_USER_TOKEN;
const appId = process.env.HARE_FEISHU_APP_ID;
test('live Feishu user identity and component ticket produce browser auth without exposing token/ticket', { skip: !access || !appId }, async () => {
  const auth = await componentAuth(new FeishuApi('feishu', async () => access!), appId!, 'https://relay.example.com/');
  assert.ok(auth.openId); assert.equal(auth.appId, appId); assert.match(auth.signature, /^[a-f0-9]{40}$/);
  assert.deepEqual(auth.jsApiList, ['DocsComponent']); assert.ok(Math.abs(Date.now() - auth.timestamp) < 60000);
  assert.equal(JSON.stringify(auth).includes(access!), false); assert.equal('ticket' in auth, false);
});
