import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { removeDir } from './helpers/remove-dir.mts';
import { stopChild } from './helpers/stop-child.mts';

test('a directory goes away although a process keeps creating entries in it for a while', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-remove-'));
  // A few entries that cost time to delete, and a writer that stops by itself after half a second
  for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(dir, `file-${i}`), '');
  const writer = spawn(process.execPath, ['-e', `const fs = require('node:fs'), end = Date.now() + 500;
    for (let i = 0; Date.now() < end; i++) { try { fs.mkdirSync(${JSON.stringify(dir)} + '/logs-' + i % 50); } catch {} if (i === 100) console.log('writing'); }`]);
  t.after(() => stopChild(writer));
  await new Promise(resolve => writer.stdout.once('data', resolve));
  removeDir(dir);
  assert.equal(fs.existsSync(dir), false);
});
