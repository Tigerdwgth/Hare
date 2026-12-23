import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { validateLocalDocument } from '../lib/local-document.mts';
import { resolveShowTarget } from '../lib/show-target.mts';

test('show resolves documents, line numbers, directory indexes and document links before publishing', async t => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-board-')));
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
  // 黑名单目录里的单个文件链接到别处：从黑名单目录进去同样拒绝
  const vault = path.join(cwd, 'vault');
  fs.mkdirSync(vault);
  fs.symlinkSync(path.join(cwd, 'notes.markdown'), path.join(vault, 'linked.md'));
  await assert.rejects(resolveShowTarget({ cwd, target: 'vault/linked.md' }, { blockedSystemPaths: [vault] }), { code: 'access_denied' });
  assert.throws(() => validateLocalDocument(path.join(vault, 'linked.md'), { blockedSystemPaths: [vault] }), { code: 'access_denied' });
});

test('terminal candidates follow the open rules, including files outside the session project', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-probe-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cwd = path.join(tmp, 'workbox');
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, 'notes.md'), 'notes');
  fs.writeFileSync(path.join(tmp, 'outside.html'), 'outside');
  const resolve = (target: string, access = {}) => resolveShowTarget({ target, cwd }, access);
  assert.equal((await resolve('./notes.md:12')).kind, 'md');
  assert.equal((await resolve('../outside.html')).target, fs.realpathSync(path.join(tmp, 'outside.html')));
  await assert.rejects(resolve('notes.md', { blockedSystemPaths: [cwd] }), { code: 'access_denied' });
  fs.writeFileSync(path.join(cwd, 'large.md'), 'x'.repeat(1025));
  await assert.rejects(resolve('large.md', { maxDocSizeKB: 1 }), { code: 'file_too_large' });
});
