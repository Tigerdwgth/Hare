import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import restore from '../lib/agent-restore.js';
import * as zmx from '../lib/terminal/zmx-backend.mts';
import * as terminal from '../lib/terminal/index.mts';

const skip = zmxSkipReason();
const iso = createIsolatedZmx('hzpr-');
iso?.useInProcess();
after(() => iso?.kill());

test('zmx shell accepts restore only after drawing a stable prompt', { skip }, async () => {
  iso!.start('shell', ['/bin/sh', '-i']);
  assert.equal(await restore.waitUntilReady(await zmx.paneInfo('zmx:shell'), 10000), null);
});

test('a foreground service blocks restore immediately', { skip }, async () => {
  iso!.start('busy', ['sleep', '30']);
  const start = Date.now();
  assert.match(await restore.waitUntilReady(await zmx.paneInfo('zmx:busy'), 15000) || '', /sleep/);
  assert.ok(Date.now() - start < 5000);
});

test('a new shell may run programs of its own startup files first; one that was there before is not waited for', { skip }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-startup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rc = path.join(dir, 'rc');
  fs.writeFileSync(rc, 'set -m\nsleep 4\nPS1="ready> "\n');
  iso!.start('startup', ['/bin/bash', '--rcfile', rc, '-i']);
  const busy = async () => { const pane = await zmx.paneInfo('zmx:startup'); assert.notEqual(pane!.foreground, pane!.pid); return pane; };
  const pane = await t.waitFor(busy, { timeout: 3000, interval: 50 });
  assert.ok(await restore.waitUntilReady(pane, 15000));
  assert.equal(await restore.waitUntilReady(pane, 15000, { fresh: true }), null);
  assert.match(await terminal.cursorLine('zmx:startup') ?? '', /ready>/);
});
