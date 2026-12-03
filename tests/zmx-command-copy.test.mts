import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import pty from 'node-pty';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { joinCommandRows } from '../packages/server/frontend/src/terminal-command-copy.js';

const frontend = createRequire(new URL('../packages/server/frontend/package.json', import.meta.url));

test('copying a command from zmx preserves soft wraps and shell continuations', { skip: zmxSkipReason() }, async t => {
  const zmx = createIsolatedZmx('hz-copy-')!;
  t.after(() => zmx.kill());
  const { Terminal } = frontend('@xterm/xterm');
  const term = new Terminal({ cols: 24, rows: 10, allowProposedApi: true });
  const content = ['echo 012345678901234567890123456789 >>', '  result.txt', 'END'];
  const client = pty.spawn(zmx.real, ['attach', 'workbox', '/bin/sh', '-c',
    'read -r line && printf "%s\\n" "$@" && exec sleep 60', 'sh', ...content], {
    cols: term.cols, rows: term.rows, env: { ...zmx.env(), ZMX_DIR: zmx.dir },
  });
  t.after(() => { client.kill(); term.dispose(); });
  client.onData(bytes => term.write(bytes));
  const deadline = Date.now() + 5000;
  while (zmx.zmx(['get', 'workbox']).status !== 0) {
    if (Date.now() > deadline) throw new Error('zmx session did not start');
    await delay(20);
  }
  client.write('\r');
  for (;;) {
    const rows = Array.from({ length: term.buffer.active.length }, (_, index) => {
      const line = term.buffer.active.getLine(index);
      return { text: line.translateToString(true), wrapped: line.isWrapped };
    });
    const start = rows.findIndex(row => row.text.startsWith('echo '));
    const end = rows.findIndex(row => row.text === 'END');
    if (end > start && start >= 0) {
      assert.ok(rows[start + 1].wrapped);
      assert.equal(joinCommandRows(rows.slice(start, end)), content.slice(0, 2).map(line => line.trim()).join(' '));
      break;
    }
    if (Date.now() > deadline) throw new Error('command output did not reach xterm');
    await delay(20);
  }
});
