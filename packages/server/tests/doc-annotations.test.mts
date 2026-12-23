// packages/server/tests/doc-annotations.test.mts
// 批注的字数上限（doc-annotations.mts）：写入时拒绝过长的文字与引用，已经存着的更长的照样载入、能看能删。真文件。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { AnnotationStore, type Author } from '../doc-annotations.mts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-annotations-'));
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const alice: Author = { username: 'alice', kind: 'human', name: 'alice', machineId: '', sessionId: '', agent: '' };
const FILE = '/w/notes.md';
const quote = { exact: 'release', prefix: 'the ', suffix: ' list', start: 4 };
const long = 'x'.repeat(100_001);

test('过长的批注、回复、改写和引用被拒；引用里多余的字段不存；旧文件里更长的照样载入', () => {
  const file = path.join(dir, 'doc-annotations.json');
  let store = new AnnotationStore();
  store.init(dir);
  const change = (input: Record<string, unknown>) => store.change('workbox', FILE, alice, input);
  const invalid = { code: 'annotation_invalid' };

  const selection = { ...quote, exact: 'y'.repeat(100_000) };
  const [thread] = change({ action: 'create', quote: { ...selection, extra: long }, text: 'ok' });
  assert.deepEqual(thread!.quote, selection, '整段选中的长引用照收');
  const saved = fs.readFileSync(file, 'utf8');
  const threadId = thread!.id;
  assert.throws(() => change({ action: 'create', quote, text: long }), invalid);
  for (const field of ['exact', 'prefix', 'suffix']) {
    assert.throws(() => change({ action: 'create', quote: { ...quote, [field]: long }, text: 'ok' }), invalid, field);
  }
  assert.throws(() => change({ action: 'reply', threadId, text: long }), invalid);
  assert.throws(() => change({ action: 'edit', threadId, commentId: thread!.comments[0]!.id, text: long }), invalid);
  assert.equal(fs.readFileSync(file, 'utf8'), saved);

  const old = JSON.parse(saved);
  old.threads[0].quote.exact = long;
  old.threads[0].comments[0].text = long;
  fs.writeFileSync(file, JSON.stringify(old));
  store = new AnnotationStore();
  store.init(dir);
  assert.equal(change({ action: 'reply', threadId, text: 'still here' })[0]!.comments.length, 2);
});
