// tests/file-browser.test.js
const assert = require('node:assert');
const { test } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listDir } = require('../lib/ws-client');

test('listDir returns dirs only', () => {
  const result = listDir('/tmp');
  assert.ok(Array.isArray(result));
  for (const entry of result) {
    assert.ok('name' in entry);
    assert.ok('path' in entry);
  }
});

test('listDir handles missing path', () => {
  assert.throws(() => listDir('/nonexistent/path/xyz'), { code: 'ENOENT' });
});

test('listDir excludes hidden dirs', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.cache'));
  fs.mkdirSync(path.join(dir, 'docs'));
  assert.deepStrictEqual(listDir(dir).map(entry => entry.name), ['docs']);
});
