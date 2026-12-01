import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DocSyncFiles, readMarkdown, writeMarkdown, readImage, SyncError, sha256 } from '../lib/doc-sync-files.mts';

test('doc sync: ordinary Markdown image destinations survive write, read and watch', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-image-links-')));
  const events: Record<string, unknown>[] = [];
  const daemon = new DocSyncFiles(message => events.push(message), () => ({}));
  t.after(() => { daemon.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const file = { root, path: 'notes.md' };
  const urls = ['50%off.png', '%FF.png', 'diagram.pdf', './logo', 'shot.png?raw=1', 'shot.png#part', '#part', '../other.png', '.draft/art.png'];
  const content = urls.map(url => `![diagram](${url})`).join('\n\n');
  const published = await writeMarkdown(file, content, null, []);
  assert.equal(published.content, content);
  assert.equal(published.sha256, sha256(content));
  assert.deepEqual(await readMarkdown(file), published);
  await daemon.watch([file]);
  assert.deepEqual(events, []);
  assert.equal(daemon.watchers.length, 1);
  fs.mkdirSync(path.join(root, 'directory.png'));
  await assert.rejects(writeMarkdown(file, '![](directory.png)', published.sha256, []), { code: 'sync_bad_path' });
  assert.equal(fs.readFileSync(path.join(root, file.path), 'utf8'), content);
});

test('doc sync: a failed multi-image pull leaves every published image intact', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-image-commit-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = { root, path: 'notes.md' };
  const assets = path.join(root, 'notes.assets');
  fs.mkdirSync(assets);
  const old = '![](notes.assets/first.svg)';
  fs.writeFileSync(path.join(root, file.path), old);
  fs.writeFileSync(path.join(assets, 'first.svg'), 'old pixels');
  fs.mkdirSync(path.join(assets, 'second.svg'));
  const observed = await readMarkdown(file);
  const images = ['first.svg', 'second.svg'].map(name => ({ path: 'notes.assets/' + name, data: Buffer.from('new pixels').toString('base64') }));
  const next = old + '\n\n![](notes.assets/second.svg)\n\n`![](notes.assets/first.svg)`';
  await assert.rejects(() => writeMarkdown(file, next, observed.sha256, images));
  assert.equal(fs.readFileSync(path.join(assets, 'first.svg'), 'utf8'), 'old pixels');
  assert.equal(fs.readFileSync(path.join(root, file.path), 'utf8'), old);
  assert.deepEqual(fs.readdirSync(assets).sort(), ['first.svg', 'second.svg']);
  fs.rmdirSync(path.join(assets, 'second.svg'));
  const committed = await writeMarkdown(file, next, observed.sha256, images);
  const link = /^!\[\]\(([^)]+)\)/.exec(committed.content)![1];
  assert.notEqual(link, 'notes.assets/first.svg');
  assert.equal(fs.readFileSync(path.join(root, link), 'utf8'), 'new pixels');
  assert.equal(fs.readFileSync(path.join(assets, 'first.svg'), 'utf8'), 'old pixels');
  assert.ok(committed.content.endsWith('`![](notes.assets/first.svg)`'));
});

test('doc sync: an image-only edit changes the snapshot and rejects a stale pull', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-image-cas-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = { root, path: 'notes.md' };
  fs.mkdirSync(path.join(root, 'art'));
  const image = path.join(root, 'art', 'local pixel.png');
  const content = '![preview][id]\n\n[id]: art/local%20pixel.png';
  fs.writeFileSync(path.join(root, file.path), content);
  fs.writeFileSync(image, 'original');
  const original = await readMarkdown(file);
  fs.writeFileSync(image, 'locally edited');
  await assert.rejects(() => writeMarkdown(file, 'cloud change', original.sha256, []),
    (error: unknown) => error instanceof SyncError && error.code === 'sync_precondition');
  assert.notEqual((await readMarkdown(file)).sha256, original.sha256);
  assert.equal(fs.readFileSync(path.join(root, file.path), 'utf8'), content);
  assert.equal(fs.readFileSync(image, 'utf8'), 'locally edited');
  fs.unlinkSync(image);
  const missing = await readMarkdown(file);
  fs.mkdirSync(image);
  await assert.rejects(() => readMarkdown(file), (error: unknown) => error instanceof SyncError && error.code === 'sync_bad_path');
  fs.rmdirSync(image);
  assert.equal((await readMarkdown(file)).sha256, missing.sha256);
});

test('doc sync: watches track renamed image saves and follow new Markdown references', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-image-watch-')));
  const file = { root, path: 'notes.md' };
  fs.mkdirSync(path.join(root, 'art'));
  const image = path.join(root, 'art', 'one.png');
  fs.writeFileSync(image, 'first');
  fs.writeFileSync(path.join(root, file.path), '![](art/one.png)');
  const events: Record<string, unknown>[] = [];
  const daemon = new DocSyncFiles(msg => events.push(msg), () => ({}));
  t.after(() => { daemon.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await daemon.watch([file]);
  fs.writeFileSync(image + '.next', 'second');
  fs.renameSync(image + '.next', image);
  await waitForEvents(1);
  fs.mkdirSync(path.join(root, 'drawings'));
  const other = path.join(root, 'drawings', 'two.svg');
  fs.writeFileSync(other, 'new image');
  fs.writeFileSync(path.join(root, file.path), '![](drawings/two.svg)');
  await waitForEvents(2);
  fs.writeFileSync(other, 'edited image');
  await waitForEvents(3);
  fs.writeFileSync(image, 'unused image');
  await delay(50);
  assert.equal(events.length, 3);
  async function waitForEvents(count: number) {
    for (let i = 0; i < 100 && events.length < count; i++) await delay(10);
    assert.equal(events.length, count);
    assert.equal(events[count - 1].sha256, (await readMarkdown(file)).sha256);
  }
});

test('doc sync: real files, atomic CAS, assets, private paths and symlink containment', async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-sync-files-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'project'); fs.mkdirSync(root);
  const file = { root, path: 'notes.md' };
  assert.equal((await readMarkdown(file)).sha256, null);
  const first = await writeMarkdown(file, '# First', null, []);
  assert.equal(first.sha256, sha256('# First'));
  await assert.rejects(() => writeMarkdown(file, 'lost edit', null, []), (e: unknown) => e instanceof SyncError && e.code === 'sync_precondition' && e.params.currentSha256 === first.sha256);
  assert.equal(fs.readFileSync(path.join(root, file.path), 'utf8'), '# First');
  const image = { path: 'notes.assets/pixel.png', data: Buffer.from([1, 2, 3]).toString('base64') };
  await writeMarkdown(file, '![](notes.assets/pixel.png)', first.sha256, [image]);
  assert.deepEqual(await readImage({ root, path: image.path }), image);
  for (const rel of ['../outside.md', '.env.md', '.git/config.md', 'notes.txt']) await assert.rejects(() => readMarkdown({ root, path: rel }));
  fs.writeFileSync(path.join(dir, 'outside.md'), 'private');
  fs.symlinkSync(path.join(dir, 'outside.md'), path.join(root, 'link.md'));
  await assert.rejects(() => readMarkdown({ root, path: 'link.md' }));
  const before = await readMarkdown(file);
  await assert.rejects(() => writeMarkdown(file, 'bad asset', before.sha256, [{ ...image, path: 'other.assets/pixel.png' }]));
  assert.equal((await readMarkdown(file)).sha256, before.sha256);
  assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith('.tmp')), []);
});

test('doc sync: watches survive atomic rename, deduplicate content and close on disconnect', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-sync-watch-')));
  const file = { root, path: 'watch.markdown' }; await writeMarkdown(file, 'one', null, []);
  const events: Record<string, unknown>[] = [];
  const daemon = new DocSyncFiles(message => events.push(message), () => ({}));
  t.after(() => { daemon.close(); fs.rmSync(root, { recursive: true, force: true }); });
  await daemon.watch([file]);
  const waitFor = async (count: number) => { for (let i = 0; i < 100 && events.length < count; i++) await delay(10); assert.equal(events.length, count); };
  await writeMarkdown(file, 'two', sha256('one'), []); await waitFor(1);
  assert.equal(events[0].sha256, sha256('two'));
  await writeMarkdown(file, 'two', sha256('two'), []); await delay(100); assert.equal(events.length, 1);
  await writeMarkdown(file, 'three', sha256('two'), []); await waitFor(2);
  daemon.close(); await writeMarkdown(file, 'four', sha256('three'), []); await delay(50); assert.equal(events.length, 2);
});
