import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { ptyManagerModule } from './helpers/legacy.mts';

const require = createRequire(import.meta.url);
const { createIsolatedTmux } = require('./helpers/isolated-tmux.js') as typeof import('./helpers/isolated-tmux.js');

test('relay and daemon message tables and handlers contain no split operations', () => {
  const removed = ['split_terminal', 'select_pane', 'kill_pane', 'pty_split', 'pty_select_pane', 'pty_kill_pane'];
  for (const file of ['../packages/server/relay.js', '../lib/ws-client.js']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const type of removed) assert.doesNotMatch(source, new RegExp(`\\b${type}\\b`), `${file}: ${type}`);
    assert.match(source, /\bpty_scroll_bottom\b/);
    assert.match(source, /\bscroll_to_bottom\b/);
  }
});

test('PtyManager attaches the whole manually split tmux window and forwards input to either pane', async () => {
  const iso = createIsolatedTmux('hare-window-');
  assert.ok(iso, 'tmux is required');
  iso.useInProcess();
  const pm = new (ptyManagerModule().PtyManager)({ codexWhip: { enabled: false } });
  const session = 'manual-window';
  const waitFor = async (pred: () => boolean) => {
    const deadline = Date.now() + 5000;
    while (!pred()) {
      assert.ok(Date.now() < deadline, 'tmux output/input did not arrive');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  try {
    assert.equal(iso.tmux(['new-session', '-d', '-s', session, '-x', '100', '-y', '30', 'printf "LEFT-PANE\\n"; exec cat']).status, 0);
    assert.equal(iso.tmux(['split-window', '-h', '-t', `=${session}:`, 'printf "RIGHT-PANE\\n"; exec cat']).status, 0);
    await waitFor(() => iso.capture(`=${session}:0.0`).includes('LEFT-PANE') && iso.capture(`=${session}:0.1`).includes('RIGHT-PANE'));
    let output = '';
    pm.create(session, { cols: 100, rows: 30, onData: data => { output += data; } });
    await waitFor(() => output.includes('LEFT-PANE') && output.includes('RIGHT-PANE'));
    pm.write(session, 'right-input\r');
    await waitFor(() => iso.capture(`=${session}:0.1`).includes('right-input'));
    // The user's native tmux prefix + o switches panes through ordinary terminal input.
    pm.write(session, '\x02o');
    await waitFor(() => iso.tmux(['display-message', '-p', '-t', `=${session}:`, '#{pane_index}']).stdout.trim() === '0');
    pm.write(session, 'left-input\r');
    await waitFor(() => iso.capture(`=${session}:0.0`).includes('left-input'));
    assert.ok(!iso.capture(`=${session}:0.1`).includes('left-input'));
  } finally {
    pm.destroyAll();
    iso.kill();
  }
});
