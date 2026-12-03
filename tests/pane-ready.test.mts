import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import restore from '../lib/agent-restore.js';
import * as zmx from '../lib/terminal/zmx-backend.mts';

const skip = zmxSkipReason();
const iso = createIsolatedZmx('hzpr-');
iso?.useInProcess();
after(() => iso?.kill());

test('zmx shell accepts restore only after drawing a stable prompt', { skip }, async () => {
  iso!.start('shell', ['/bin/sh', '-i']);
  assert.equal(await restore.waitUntilReady(zmx.listPanes('shell')[0], 10000), null);
});

test('a foreground service blocks restore immediately', { skip }, async () => {
  iso!.start('busy', ['sleep', '30']);
  const start = Date.now();
  assert.match(await restore.waitUntilReady(zmx.listPanes('busy')[0], 15000) || '', /sleep/);
  assert.ok(Date.now() - start < 5000);
});
