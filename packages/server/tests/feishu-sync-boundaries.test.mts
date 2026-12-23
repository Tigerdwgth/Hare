import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import initSqlJs from 'sql.js';
import { startTaskRelay, waitFor } from './helpers/task-relay.js';
import { DocSyncFiles, DOC_SYNC_FEATURE, DOC_SYNC_FIELDS, readMarkdown, sha256, writeMarkdown, type ImageFile } from '../../../lib/doc-sync-files.mts';
import type { Binding } from '../feishu-sync-state.mts';

test('Feishu synchronization boundaries', async t => {
  const h = await startTaskRelay({ users: [['alice', 'test-password'], ['bob', 'test-password']], machines: ['workbox', 'gpubox1'] });
  const { FeishuSync } = await import('../feishu-sync.mts');
  const { FeishuStore } = await import('../feishu-store.mts');
  const auth = await import('../auth.js');
  const key = randomBytes(32);
  const store = new FeishuStore(await auth.getDb(), key);
  const sync = new FeishuSync(h.relay, store, { appId: 'example', appSecret: 'example', domain: 'feishu' });
  const machine = await h.machine('workbox', [], { capabilities: [DOC_SYNC_FEATURE] });
  h.relay.feishu = sync;
  const changes: Record<string, unknown>[] = [];
  const daemon = new DocSyncFiles(msg => {
    if (msg.type === 'doc_sync_changed') changes.push(msg);
    machine.send(JSON.stringify(msg));
  }, () => ({}));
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
  async function read(value: number, markdown: string, images: ImageFile[] = []) {
    const op = await sync.documents.next();
    assert.equal(op.kind, 'read');
    op.accept({ revision: value, markdown, images });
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

  await t.test('one poll persists status changes together after both observations', async () => {
    const a = await savedBinding('batchA'), b = await savedBinding('batchB');
    for (const binding of [a, b]) { binding.status = 'offline'; store.save(binding); }
    const dbPath = process.env.DB_PATH!, previous = path.join(root, 'before-batch');
    fs.linkSync(dbPath, previous);
    const pending = sync.poll();
    const first = await sync.documents.next(), second = await sync.documents.next();
    assert.equal(first.kind, 'revision');
    assert.equal(second.kind, 'revision');
    const finishedFirst = sync.running.get(first.id)!;
    first.accept(1);
    await finishedFirst;
    const during = fs.statSync(dbPath).ino;
    second.accept(1);
    await pending;
    assert.equal(during, fs.statSync(previous).ino);
    assert.notEqual(fs.statSync(dbPath).ino, during);
    store.remove(a.id); store.remove(b.id);
  });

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

  await t.test('matching Markdown with different image bytes requires an initial conflict', async () => {
    const file = { root, path: 'initial.md' };
    const image = { path: 'initial.assets/figure.png', data: Buffer.from('local figure').toString('base64') };
    const local = await writeMarkdown(file, '![](initial.assets/figure.png)', null, [image]);
    const run = sync.bind('alice', { ...file, machineId: 'workbox', mode: 'bind', folder: '', link: 'https://www.feishu.cn/docx/ImageBinding' });
    await revision(1);
    await read(1, local.content, [{ ...image, data: Buffer.from('cloud figure').toString('base64') }]);
    const binding = await run;
    await sync.unbind('alice', binding.id);
    assert.equal(binding.status, 'conflict');
    assert.equal(binding.baseline, null);
  });

  await t.test('image-only saves push bytes or conflict, and a pull records the published image path', async () => {
    const b = await savedBinding('illustrated');
    const image = { path: 'illustrated.assets/figure.png', data: Buffer.from('cloud figure').toString('base64') };
    const markdown = '![](illustrated.assets/figure.png)';
    await sync.applyRemote(b, await readMarkdown(b), { revision: 2, markdown, images: [image] });
    // An existing installation may have a body-only baseline.
    b.baseline!.sha256 = sha256(markdown);
    store.save(b);
    const absolute = path.join(root, image.path);
    await sync.watch('workbox');
    fs.writeFileSync(absolute, 'local figure');
    await waitFor(() => changes.some(event => event.path === b.path), 'image change notification');
    const push = await waitFor(() => sync.running.get(b.id) && { run: sync.running.get(b.id)! }, 'watch-triggered push');
    await revision(2);
    const op = await sync.documents.next();
    assert.equal(op.kind, 'write');
    assert.equal((await op.readImage(image.path)).data, Buffer.from('local figure').toString('base64'));
    op.accept({ revision: 3, blocks: [] });
    assert.equal((await push.run).baseline!.sha256, (await readMarkdown(b)).sha256);
    daemon.close();
    fs.writeFileSync(absolute, 'another local edit');
    const poll = sync.sync(b.id);
    await revision(4);
    await read(4, markdown + '\n\nCloud edit', [image]);
    const conflict = (await poll).conflict!;
    assert.equal(conflict.revision, 4);
    assert.equal(fs.readFileSync(absolute, 'utf8'), 'another local edit');
    const pull = sync.sync(b.id, 'remote', { revision: 4, sha256: conflict.sha256 });
    await revision(4);
    await read(4, markdown + '\n\nCloud edit', [image]);
    const baseline = (await pull).baseline!;
    const published = await readMarkdown(b);
    assert.equal(baseline.markdown, published.content);
    assert.equal(baseline.sha256, published.sha256);
    assert.notEqual(published.content, markdown + '\n\nCloud edit');

    // Both sides changed only the picture: the texts are equal, and the stored conflict still needs no second read.
    fs.writeFileSync(path.join(root, /\((.+?)\)/.exec(published.content)![1]!), 'a third local figure');
    const first = sync.sync(b.id);
    await revision(5);
    await read(5, published.content, [{ ...image, data: Buffer.from('new cloud figure').toString('base64') }]);
    const stored = (await first).conflict!;
    assert.equal(stored.local, stored.remote);
    let done = false;
    const again = sync.sync(b.id).then(binding => { done = true; return binding; });
    await revision(5);
    await waitFor(() => done || sync.documents.queued.length > 0, 'the next poll');
    const reads = sync.documents.queued.length;
    if (reads) await read(5, published.content);
    assert.equal((await again).status, 'conflict');
    assert.equal(reads, 0, 'an unchanged image conflict is not read again');
  });

  await t.test('unchanged online and offline polls preserve the persisted database file', async () => {
    const online = await savedBinding('quiet');
    const offline = { ...online, id: 'offline', documentId: 'offline', machineId: 'laptop-a', status: 'offline' as const };
    store.save(offline);
    const dbPath = process.env.DB_PATH!;
    const saved = path.join(root, 'database-at-start');
    fs.linkSync(dbPath, saved);
    const pending = sync.sync(online.id);
    await revision(1);
    assert.equal((await pending).status, 'synced');
    await sync.sync(offline.id);
    assert.equal(fs.statSync(dbPath).ino, fs.statSync(saved).ino);
  });

  await t.test('status polling omits document bodies; only the owner can load the conflict', async () => {
    const binding = await savedBinding('summary');
    binding.status = 'conflict';
    binding.conflict = { local: 'private draft', remote: 'cloud version', revision: 5, sha256: binding.baseline!.sha256 };
    store.save(binding);
    const list = await h.request('GET', '/api/feishu', { token: h.jwts.alice });
    const summary = list.body.bindings.find((b: { id: string }) => b.id === binding.id);
    assert.equal(Object.hasOwn(summary, 'baseline'), false);
    assert.deepEqual(summary.conflict, { revision: binding.conflict.revision, sha256: binding.conflict.sha256 });
    const route = '/api/feishu/bindings/summary/conflict';
    assert.deepEqual((await h.request('GET', route, { token: h.jwts.alice })).body.conflict, binding.conflict);
    assert.equal((await h.request('GET', route, { token: h.jwts.bob })).body.code, 'sync_binding_missing');
  });

  await t.test('disconnect discards a remote snapshot received after the account was disconnected', async () => {
    const binding = await savedBinding('disconnect');
    await sync.watch('workbox');
    const pending = sync.sync(binding.id);
    await revision(2);
    const read = await sync.documents.next();
    assert.equal(read.kind, 'read');
    const disconnected = sync.disconnect('alice');
    assert.equal(read.signal.aborted, true);
    read.accept({ revision: 2, markdown: 'late response', images: [] });
    const result = await pending;
    await disconnected;
    assert.equal((await readMarkdown(binding)).content, 'original');
    assert.equal(result.status, 'reauthorize');
    assert.equal(binding.baseline!.revision, 1);
    const file = path.join(root, binding.path);
    fs.renameSync(file, file + '.saved');
    fs.mkdirSync(file);
    await waitFor(() => changes.some(event => event.path === binding.path && event.code === 'sync_bad_path'), 'late watch error');
    await assert.rejects(sync.readLocal(binding), /sync_bad_path/);
    assert.equal(binding.status, 'reauthorize');
    daemon.close();
    assert.equal((await sync.sync(binding.id)).status, 'reauthorize');
  });

  await t.test('separate users can bind distinct files and documents while another import is running', async () => {
    store.connect('alice', tokens);
    const input = { root, machineId: 'workbox', mode: 'import' as const, folder: '' };
    const first = sync.bind('alice', { ...input, path: 'first.md', link: 'https://www.feishu.cn/docx/First' });
    const held = await sync.documents.next();
    assert.equal(held.kind, 'revision');
    try {
      const second = sync.bind('bob', { ...input, path: 'second.md', link: 'https://www.feishu.cn/docx/Second' });
      await Promise.race([waitFor(() => sync.documents.queued.length, 'second revision'), second]);
      const op = await sync.documents.next();
      assert.equal(op.kind, 'revision');
      op.accept(1);
      await read(1, 'second document');
      const result = await second;
      assert.equal(result.status, 'synced');
      assert.equal((await readMarkdown(result)).content, 'second document');
      await assert.rejects(sync.bind('bob', { ...input, path: 'third.md', link: 'https://www.feishu.cn/docx/First' }), /sync_already_bound/);
    } finally {
      held.accept(1);
      await read(1, 'first document');
      await first;
    }
  });

  await t.test('an offline first import reloads its create precondition until explicit resolution', async () => {
    const target = { root, path: 'resumed.md' }, machineId = 'gpubox1';
    async function connect() {
      const socket = await h.machine(machineId, [], { capabilities: [DOC_SYNC_FEATURE] });
      const files = new DocSyncFiles(msg => socket.send(JSON.stringify(msg)), () => ({}));
      const deliver = (msg: Record<string, unknown>) => { if (Object.hasOwn(DOC_SYNC_FIELDS, String(msg.type))) void files.handle(msg); };
      socket.on('message', raw => deliver(JSON.parse(raw.toString())));
      socket.msgs.forEach(deliver);
      t.after(() => files.close());
      return socket;
    }
    const socket = await connect();
    const pending = sync.bind('alice', { ...target, mode: 'import', machineId, link: 'https://www.feishu.cn/docx/Resumed', folder: '' });
    await revision(1);
    const remote = await sync.documents.next();
    assert.equal(remote.kind, 'read');
    socket.close();
    await waitFor(() => !sync.online(machineId), 'import target disconnected');
    remote.accept({ revision: 1, markdown: 'cloud original', images: [] });
    const binding = await pending;
    assert.equal(binding.status, 'offline');
    fs.writeFileSync(path.join(root, target.path), 'offline draft');

    const SQL = await initSqlJs();
    const disk = new SQL.Database(fs.readFileSync(process.env.DB_PATH!));
    const resumed = new FeishuSync(h.relay, new FeishuStore(disk, key), sync.config);
    h.relay.feishu = resumed;
    try {
      await connect();
      async function answer() {
        const revision = await resumed.documents.next();
        assert.equal(revision.kind, 'revision'); revision.accept(1);
        const remote = await resumed.documents.next();
        assert.equal(remote.kind, 'read'); remote.accept({ revision: 1, markdown: 'cloud original', images: [] });
      }
      let run = resumed.sync(binding.id);
      await answer();
      const result = await run;
      assert.equal(result.status, 'conflict');
      assert.equal((await readMarkdown(target)).content, 'offline draft');
      run = resumed.sync(binding.id, 'remote', { sha256: result.conflict!.sha256, revision: 1 });
      await answer();
      assert.equal((await run).status, 'synced');
      assert.equal((await readMarkdown(target)).content, 'cloud original');
    } finally {
      h.relay.feishu = sync;
      resumed.close();
      disk.close();
    }
  });
});
