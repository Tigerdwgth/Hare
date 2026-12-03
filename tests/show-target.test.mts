import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resolveShowTarget } from '../lib/show-target.mts';

test('show resolves documents, line numbers, directory indexes and document links before publishing', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-board-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const board = path.join(cwd, 'board');
  fs.mkdirSync(board);
  fs.writeFileSync(path.join(board, 'index.html'), '<p>board</p>');
  fs.writeFileSync(path.join(cwd, 'notes.markdown'), '# Notes');
  const resolve = (target: string, title?: string) => resolveShowTarget({ target, title, cwd }, {});
  assert.deepEqual(await resolve('board/', 'Training'), { kind: 'html', title: 'Training', target: path.join(board, 'index.html') });
  assert.deepEqual(await resolve('notes.markdown:14'), { kind: 'md', title: 'notes.markdown', target: path.join(cwd, 'notes.markdown') });
  assert.equal((await resolve('https://workbox.feishu.cn/wiki/Notes')).kind, 'feishu');
  assert.equal((await resolve('https://workbox.larksuite.com/base/Training')).kind, 'feishu');
  assert.equal((await resolve('https://relay.example.com/report')).kind, 'web');
  await assert.rejects(resolve('missing.md'), { code: 'file_not_found' });
  await assert.rejects(resolve('file:///etc/notes.md'), { code: 'unsupported_asset_type' });
  fs.mkdirSync(path.join(cwd, 'empty'));
  await assert.rejects(resolve('empty'), { code: 'show_index_missing' });
  fs.writeFileSync(path.join(board, 'data.json'), '{}');
  await assert.rejects(resolve('board/data.json'), { code: 'unsupported_asset_type' });
  fs.mkdirSync(path.join(cwd, '.private'));
  fs.writeFileSync(path.join(cwd, '.private', 'data.html'), '<p>private</p>');
  fs.symlinkSync(path.join(cwd, '.private', 'data.html'), path.join(cwd, 'alias.html'));
  await assert.rejects(resolve('alias.html'), { code: 'access_denied' });
  await assert.rejects(resolveShowTarget({ cwd, target: 'board/index.html' }, { blockedSystemPaths: [board] }), { code: 'access_denied' });
});

test('terminal probes stay inside the session project and exclude hidden and blocked files', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-probe-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, 'workbox');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'notes.md'), 'notes');
  fs.writeFileSync(path.join(cwd, '.private.md'), 'private');
  fs.writeFileSync(path.join(tmp, 'outside.html'), 'outside');
  fs.symlinkSync('.private.md', path.join(cwd, 'alias.md'));
  fs.symlinkSync('notes.md', path.join(cwd, '.alias.md'));
  fs.symlinkSync('../outside.html', path.join(cwd, 'other.html'));
  const probe = (target: string, access = {}) => resolveShowTarget({ target, cwd, probe: true }, access);
  assert.equal((await probe('./notes.md:12')).kind, 'md');
  for (const target of ['.private.md', 'alias.md', '.alias.md']) {
    await assert.rejects(probe(target), { code: 'access_denied' });
  }
  for (const target of ['../outside.html', 'other.html']) {
    await assert.rejects(probe(target), { code: 'not_in_project_root' });
  }
  await assert.rejects(probe('notes.md', { blockedSystemPaths: [cwd] }), { code: 'access_denied' });
  await assert.rejects(probe('missing.md'), { code: 'file_not_found' });
  fs.writeFileSync(path.join(cwd, 'large.md'), 'x'.repeat(1025));
  await assert.rejects(probe('large.md', { maxDocSizeKB: 1 }), { code: 'file_too_large' });
  assert.equal((await resolveShowTarget({ target: '../outside.html', cwd }, {})).kind, 'html');
});
