import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { migrationSkip, setupClaudeMigration } from './helpers/local-claude-migration.mts';

test('real Claude migration keeps the original pane when the resume command opens an untrusted home', { skip: migrationSkip }, async t => {
  const { machine, zmx, session, migrate, question, answer, sourceScreen } = await setupClaudeMigration(t);
  const configFile = path.join(machine.hare, 'config.json');
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  config.agentRestore = { commands: { claude: 'cd "$HOME" && exec claude --resume {id}' } };
  fs.writeFileSync(configFile, JSON.stringify(config));

  const result = await migrate();
  assert.deepEqual([result.status, result.code], ['failed', 'HARE_CLAUDE_TRUST_REQUIRED'], JSON.stringify(result));
  assert.ok(machine.sessions().includes(session));
  const screen = sourceScreen();
  assert.ok(screen.includes(question) && screen.includes(answer), screen);
  assert.deepEqual(zmx.names(), []);
});
