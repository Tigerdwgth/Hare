import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { startTaskRelay } from './helpers/task-relay.js';
import { DocSyncFiles, DOC_SYNC_FEATURE, DOC_SYNC_FIELDS, readMarkdown, writeMarkdown } from '../../../lib/doc-sync-files.mts';
import type { Binding } from '../feishu-sync-state.mts';

test('Feishu synchronization boundaries', async t => {
  const h = await startTaskRelay({ users: [['alice', 'test-password'], ['bob', 'test-password']], machines: ['workbox'] });
  const { FeishuSync } = await import('../feishu-sync.mts');
  const { FeishuStore } = await import('../feishu-store.mts');
  const auth = await import('../auth.js');
  const store = new FeishuStore(await auth.getDb(), randomBytes(32));
  const sync = new FeishuSync(h.relay, store, { appId: 'example', appSecret: 'example', domain: 'feishu' });
  const machine = await h.machine('workbox', [], { capabilities: [DOC_SYNC_FEATURE] });
  h.relay.feishu = sync;
  const daemon = new DocSyncFiles(msg => machine.send(JSON.stringify(msg)), () => ({}));
  t.after(async () => { daemon.close(); sync.close(); await h.stop(); });
  const root = fs.mkdtempSync(path.join(h.dataDir, 'project-'));
  let afterRead: ((file: string) => void) | undefined;
  machine.on('message', async raw => {
    const msg = JSON.parse(raw.toString());
    if (Object.hasOwn(DOC_SYNC_FIELDS, msg.type)) {
      await daemon.handle(msg);
      if (msg.type === 'doc_sync_read' && afterRead) afterRead(msg.path);
    }
  });
  const tokens = { access: 'test-access', refresh: 'test-refresh', expiresAt: Date.now() + 3600000, refreshExpiresAt: Date.now() + 7200000 };
  store.connect('alice', tokens);
  store.connect('bob', tokens);
  async function revision(value: number) {
    const op = await sync.documents.next();
    assert.equal(op.kind, 'revision');
    op.accept(value);
  }
  async function read(value: number, markdown: string) {
    const op = await sync.documents.next();
    assert.equal(op.kind, 'read');
    op.accept({ revision: value, markdown, images: [] });
  }
  async function savedBinding(id: string) {
    const file = await writeMarkdown({ root, path: id + '.md' }, 'original', null, []);
    const binding: Binding = {
      id, username: 'alice', machineId: 'workbox', root, path: file.path, documentId: id,
      url: 'https://www.feishu.cn/docx/' + id, status: 'synced', error: null, conflict: null,
      baseline: { sha256: file.sha256!, revision: 1, markdown: file.content }, lastSyncAt: 1,
    };
    store.save(binding);
    return binding;
  }

  await t.test('first import preserves a draft created after the initial file check', async () => {
    const target = { root, path: 'import.md' };
    afterRead = file => {
      if (file === target.path) {
        afterRead = undefined;
        fs.writeFileSync(path.join(root, file), 'editor draft');
      }
    };
    const pending = sync.bind('alice', { ...target, mode: 'import', machineId: 'workbox', link: 'https://www.feishu.cn/docx/Imported', folder: '' });
    await revision(1);
    await read(1, 'cloud original');
    const binding = await pending;
    await sync.unbind('alice', binding.id);
    assert.equal((await readMarkdown(target)).content, 'editor draft');
    assert.equal(binding.status, 'conflict');
    assert.equal(binding.conflict!.remote, 'cloud original');
    assert.equal(binding.baseline, null);
  });

  await t.test('remote resolution applies only the revision approved in the dialog', async () => {
    const binding = await savedBinding('approval');
    const local = await writeMarkdown(binding, 'local work', binding.baseline!.sha256, []);
    const pending = sync.sync(binding.id, 'remote', { sha256: local.sha256, revision: 2 });
    await revision(2);
    await read(3, 'unreviewed');
    const result = await pending;
    assert.equal((await readMarkdown(binding)).content, 'local work');
    assert.equal(result.status, 'conflict');
    assert.equal(result.conflict!.revision, 3);
    assert.equal(result.conflict!.remote, 'unreviewed');
    assert.equal(result.baseline!.revision, 1);
  });
});
