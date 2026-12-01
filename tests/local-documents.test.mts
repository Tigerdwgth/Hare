import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startAnnotationDemo } from './helpers/annotation-demo.mts';
import { AnnotationStore } from '../packages/server/doc-annotations.mts';
import * as folders from '../packages/server/session-folders.mts';
import { validateLocalDocument } from '../lib/local-document.mts';
import helper from '../packages/server/tests/helpers/task-relay.js';

test(
  'local documents: real daemon file checks, private folder, shared threads and session CLI',
  { timeout: 90000 },
  async (t) => {
    const d = await startAnnotationDemo();
    try {
      const { h, md, html, dir, add, call } = d;
      const oversized = path.join(dir, 'oversized.html');
      fs.writeFileSync(oversized, Buffer.alloc(1024 * 1024 + 1));
      assert.throws(() => validateLocalDocument(oversized, { maxSiteFileMB: 1 }), {
        code: 'file_too_large', params: { size: 1025, limit: 1024 },
      });
      for (const ext of ['md', 'markdown', 'html', 'htm']) {
        const f = path.join(dir, 'example.' + ext);
        fs.writeFileSync(f, 'text');
        assert.equal(validateLocalDocument(f).path, f);
      }
      const directory = path.join(dir, 'folder.md');
      fs.mkdirSync(directory);
      assert.equal((await add(directory)).body.code, 'not_regular_file');
      assert.equal((await add(path.join(dir, 'missing.md'))).body.code, 'file_not_found');
      assert.equal((await add('relative.md')).body.code, 'path_not_absolute');
      assert.deepEqual((await add('/example.txt')).body.params, { ext: '.txt' });
      assert.equal((await add(md, 'bob')).body.code, 'folder_not_found');
      const a = await h.browser('alice'),
        b = await h.browser('bob'),
        other = await h.browser('alice');
      const action = (ws: typeof a, file: string, body: object) =>
        ws.req('doc_annotation', { machineId: 'workbox', path: file, ...body }, ['doc_annotation_result']);
      for (const ws of [a, b]) assert.deepEqual((await action(ws, md, { action: 'subscribe' })).threads, []);
      await action(other, html, { action: 'subscribe' });
      assert.equal(
        (await action(a, md, { action: 'create', quote: { start: 0 }, text: 'Please clarify' })).code,
        'annotation_invalid',
      );
      const quote = { exact: 'release checklist', prefix: 'the ', suffix: ' before', start: 21 };
      assert.ok((await action(a, md, { action: 'create', quote, text: 'Please clarify' })).ok);
      const pushed = await helper.waitFor(() => b.msgs.find((m) => m.type === 'doc_annotations'), 'shared update');
      const thread = pushed.threads[0],
        comment = thread.comments[0];
      assert.equal(
        other.msgs.some((m) => m.type === 'doc_annotations'),
        false,
      );
      assert.equal(
        (await action(b, md, { action: 'edit', threadId: thread.id, commentId: comment.id, text: 'x' })).code,
        'annotation_forbidden',
      );
      const args = ['--machine', 'workbox', '--path', md],
        id = ['--thread', thread.id];
      assert.equal((await call(['list', ...args])).threads[0].id, thread.id);
      await call(['reply', ...args, ...id, '-m', 'Updated the checklist']);
      const seen = await helper.waitFor(
        () => a.msgs.find((m) => m.type === 'doc_annotations' && m.threads[0].comments.length === 2),
        'CLI reply',
      );
      assert.deepEqual(seen.threads[0].comments[1].author, {
        kind: 'agent',
        username: 'alice',
        name: 'review',
        machineId: 'workbox',
        sessionId: 'review',
        agent: 'codex',
      });
      assert.equal((await call(['read', ...args, ...id])).threads[0].comments[1].text, 'Updated the checklist');
      assert.equal(
        (
          await action(a, md, {
            action: 'assign',
            threadId: thread.id,
            target: { machineId: 'workbox', sessionId: 'review' },
          })
        ).ok,
        true,
      );
      await call(['resolve', ...args, ...id]);
      assert.deepEqual((await call(['list', ...args])).threads, []);
      const saved = new AnnotationStore();
      saved.init(h.dataDir);
      assert.equal(saved.list('workbox', md)[0].resolved, true);
      const file = path.join(h.dataDir, 'doc-annotations.json');
      fs.renameSync(file, file + '.saved');
      fs.mkdirSync(file);
      const rejected = await action(a, md, { action: 'reply', threadId: thread.id, text: 'Cannot persist' });
      assert.equal(rejected.code, 'annotation_failed');
      assert.equal(h.relay.localDocs.store.list('workbox', md)[0].comments.length, 2);
      fs.rmdirSync(file);
      fs.renameSync(file + '.saved', file);
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      data.threads[0].comments[0].author.kind = 'invalid';
      fs.writeFileSync(file, JSON.stringify(data));
      assert.throws(() => new AnnotationStore().init(h.dataDir), /Invalid annotation author/);
      const tree = path.join(h.dataDir, folders.FILE_NAME),
        old = JSON.parse(fs.readFileSync(tree, 'utf8'));
      old.version = 4;
      old.folders[0].panel.documents = [
        { id: 'doc', name: 'Saved link', url: 'https://workbox.feishu.cn/docx/ABC', documentId: 'ABC' },
      ];
      fs.writeFileSync(tree, JSON.stringify(old));
      folders.init(h.dataDir);
      const migrated = JSON.parse(fs.readFileSync(tree, 'utf8'));
      assert.equal(migrated.version, 6);
      assert.deepEqual(migrated.folders[0].panel.documents, [{ ...old.folders[0].panel.documents[0], kind: 'feishu' }]);
      await t.test('dotted paths share browser subscriptions, CLI replies and migrated threads', async () => {
        const alias = md.replace('/review.md', '/./review.md');
        const first = await action(a, alias, { action: 'subscribe' });
        assert.equal(first.threads[0]?.id, thread.id);
        const count = a.msgs.length;
        await call(['reply', ...args, ...id, '-m', 'Alias update']);
        for (const file of [md, alias]) {
          await helper.waitFor(() => a.msgs.slice(count).find(m => m.type === 'doc_annotations' && m.path === file), file);
        }
        assert.ok((await action(a, alias, { action: 'reply', threadId: thread.id, text: 'Browser reply' })).ok);
        assert.equal((await call(['read', ...args, ...id])).threads[0].comments.at(-1).text, 'Browser reply');
        const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
        legacy.version = 1;
        legacy.threads[0].path = alias;
        fs.writeFileSync(file, JSON.stringify(legacy));
        saved.init(h.dataDir);
        assert.equal(saved.list('workbox', md)[0].id, thread.id);
        assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).threads[0].path, md);
      });
      await t.test('assigned multibyte annotation reaches the private agent pane intact', async () => {
        const discussion = '审阅意见📄'.repeat(1100);
        await action(a, md, { action: 'create', quote, text: discussion });
        const threads = (await action(a, md, { action: 'subscribe' })).threads;
        const assigned = await action(a, md, { action: 'assign', threadId: threads.at(-1).id, target: { machineId: 'workbox', sessionId: 'review' } });
        assert.equal(assigned.ok, true);
        const prompts = path.join(dir, 'prompts');
        await helper.waitFor(() => fs.existsSync(prompts) && fs.readFileSync(prompts, 'utf8').includes(discussion), 'complete multibyte annotation in pane', 10000);
      });
    } finally {
      await d.close();
    }
  },
);
