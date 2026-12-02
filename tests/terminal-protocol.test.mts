import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';


test('relay and daemon message tables and handlers contain no split operations', () => {
  const removed = ['split_terminal', 'select_pane', 'kill_pane', 'pty_split', 'pty_select_pane', 'pty_kill_pane'];
  for (const file of ['../packages/server/relay.js', '../lib/ws-client.js']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const type of removed) assert.doesNotMatch(source, new RegExp(`\\b${type}\\b`), `${file}: ${type}`);
    assert.doesNotMatch(source, /\bpty_scroll_bottom\b/);
    assert.doesNotMatch(source, /\bscroll_to_bottom\b/);
  }
});
