import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import protocol from '../lib/messaging/protocol.js';
import mcp from '../lib/messaging/mcp-server.js';
import msgCli from '../lib/messaging/cli.js';
import taskCli from '../lib/messaging/task-cli.js';
import migrations from '../lib/migration/cli.js';
import { hareActions } from '../packages/server/frontend/src/composer-hare-actions.ts';

test('composer templates and the agent protocol cover one another in both directions', () => {
  assert.deepEqual(new Set(hareActions.map(row => row.method)), new Set(protocol.METHODS));
  assert.deepEqual(new Set(hareActions.map(row => row.tool)), new Set(mcp.TOOLS.map(tool => tool.name)));
  assert.equal(new Set(hareActions.map(row => row.id)).size, hareActions.length);
  for (const row of hareActions) {
    const tool = mcp.TOOLS.find(tool => tool.name === row.tool);
    assert.ok(tool, row.id);
    const args = z.object(tool.inputSchema).strict().parse(row.args);
    const route = tool.route?.(args);
    assert.equal(route ? route.method : tool.method, row.method, row.id);
    assert.match(row.cli, /^hare (msg |show |docs |task |project$|machines\b|agents migrate |annotations )/, row.id);
  }
});

test('the menu covers every documented message and task subcommand', () => {
  for (const [command, usage] of [['msg', msgCli.USAGE], ['task', taskCli.TASK_USAGE]]) {
    const subcommands = new Set(Array.from(usage.matchAll(/^  ([a-z]+)\b/gm), match => match[1]));
    const inMenu = new Set(hareActions.filter(row => row.cli.startsWith(`hare ${command} `))
      .map(row => row.cli.split(' ')[2]));
    assert.deepEqual(inMenu, subcommands, command);
  }
  const migrationUsage = migrations.USAGE.split('\n\n')[0];
  for (const row of hareActions.filter(row => row.cli.startsWith('hare agents migrate '))) {
    const sub = row.cli.split(' ')[3];
    if (sub !== '@') assert.ok(migrationUsage.includes(`hare agents migrate ${sub} `), row.id);
  }
});
