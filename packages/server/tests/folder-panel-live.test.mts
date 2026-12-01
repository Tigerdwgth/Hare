import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import * as folders from '../session-folders.mts';
import helper from './helpers/task-relay.js';
const token = process.env.HARE_FEISHU_TEST_USER_TOKEN;
test('real Feishu project panel: create in personal root, resolve link title, associate, unlink and delete', { skip: !token, timeout: 60000 }, async t => {
  const h = await helper.startTaskRelay({ users: [['alice', 'password']], machines: [] });
  const require = createRequire(import.meta.url);
  const auth = require('../auth.js');
  const { FeishuStore } = await import('../feishu-store.mts');
  const { FeishuSync } = await import('../feishu-sync.mts');
  const domain = process.env.HARE_FEISHU_TEST_DOMAIN === 'lark' ? 'lark' : 'feishu';
  const store = new FeishuStore(await auth.getDb(), auth.deriveHkdfSecret('feishu-tokens'));
  store.connect('alice', { access: token!, refresh: '', expiresAt: Date.now() + 600000, refreshExpiresAt: Date.now() + 600000 });
  const sync = new FeishuSync(h.relay, store, { appId: '', appSecret: '', domain });
  h.relay.feishu = sync;
  folders.init(h.dataDir);
  const project = folders.createFolder('alice', `hare-sync-test-${randomUUID()}`)!;
  let createdId: string | null = null;
  try {
    const created = await h.request('POST', `/api/project-folders/${project.id}/documents`, { token: h.jwts.alice, body: {} });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const document = folders.listFolders('alice')[0].panel.documents[0]; assert.ok(document.kind === 'feishu'); createdId = document.documentId;
    assert.ok(createdId); assert.equal(document.name, project.name);
    assert.equal((await sync.api('alice').document(createdId)).title, project.name);
    const linked = await h.request('POST', `/api/project-folders/${project.id}/items`, { token: h.jwts.alice, body: { collection: 'documents', action: 'add', url: document.url, name: 'Ignored local title' } });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    const again = folders.listFolders('alice')[0].panel.documents[1];
    assert.ok(again.kind === 'feishu');
    assert.equal(again.documentId, createdId); assert.equal(again.name, project.name);
    folders.deleteFolder('alice', project.id);
    assert.equal((await sync.api('alice').document(createdId)).title, project.name, 'deleting a folder must leave its cloud document intact');
  } finally {
    try { if (createdId) { await sync.api('alice').delete(createdId); t.diagnostic('Temporary cloud document deleted.'); } }
    finally { sync.close(); await h.stop(); folders._resetForTest(); }
  }
});
