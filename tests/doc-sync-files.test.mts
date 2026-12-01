import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DocSyncFiles, readMarkdown, writeMarkdown, readImage, SyncError, sha256 } from '../lib/doc-sync-files.mts';

test('doc sync: real files, atomic CAS, assets, private paths and symlink containment', t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-sync-files-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project'); fs.mkdirSync(root);
  const file = { root, path: 'notes.md' };
  assert.equal(readMarkdown(file).sha256, null);
  const first = writeMarkdown(file, '# First', null, []);
  assert.equal(first.sha256, sha256('# First'));
  assert.throws(() => writeMarkdown(file, 'lost edit', null, []), (e: unknown) => e instanceof SyncError && e.code === 'sync_precondition' && e.params.currentSha256 === first.sha256);
  assert.equal(fs.readFileSync(path.join(root, file.path), 'utf8'), '# First');
  const image = { path: 'notes.assets/pixel.png', data: Buffer.from([1, 2, 3]).toString('base64') };
  writeMarkdown(file, '![](notes.assets/pixel.png)', first.sha256, [image]);
  assert.deepEqual(readImage({ root, path: image.path }), image);
  for (const rel of ['../outside.md', '.env.md', '.git/config.md', 'notes.txt']) assert.throws(() => readMarkdown({ root, path: rel }));
  fs.writeFileSync(path.join(dir, 'outside.md'), 'private');
  fs.symlinkSync(path.join(dir, 'outside.md'), path.join(root, 'link.md'));
  assert.throws(() => readMarkdown({ root, path: 'link.md' }));
  const before = readMarkdown(file);
  assert.throws(() => writeMarkdown(file, 'bad asset', before.sha256, [{ ...image, path: 'other.assets/pixel.png' }]));
  assert.equal(readMarkdown(file).sha256, before.sha256);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith('.tmp')), []);
});

test('doc sync: watches survive atomic rename, deduplicate content and close on disconnect', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-sync-watch-')));
  const file = { root, path: 'watch.markdown' }; writeMarkdown(file, 'one', null, []);
  const events: Record<string, unknown>[] = [];
  const daemon = new DocSyncFiles(message => events.push(message), () => ({}));
  t.after(() => { daemon.close(); fs.rmSync(root, { recursive: true, force: true }); });
  daemon.watch([file]);
  const waitFor = async (count: number) => { for (let i = 0; i < 100 && events.length < count; i++) await delay(10); assert.equal(events.length, count); };
  writeMarkdown(file, 'two', sha256('one'), []); await waitFor(1);
  assert.equal(events[0].sha256, sha256('two'));
  writeMarkdown(file, 'two', sha256('two'), []); await delay(100); assert.equal(events.length, 1);
  writeMarkdown(file, 'three', sha256('two'), []); await waitFor(2);
  daemon.close(); writeMarkdown(file, 'four', sha256('three'), []); await delay(50); assert.equal(events.length, 2);
});
