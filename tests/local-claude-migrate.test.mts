import assert from 'node:assert/strict';
import { test } from 'node:test';
import { migrationSkip, setupClaudeMigration, waitFor } from './helpers/local-claude-migration.mts';

test('real Claude protects an unsent draft and resumes the saved conversation in zmx', { skip: migrationSkip }, async t => {
  const { machine, zmx, id, session, migrate, tmux, sourceScreen, question, answer } = await setupClaudeMigration(t);
  const plan = await migrate('--dry-run');
  assert.equal(plan.status, 'planned', JSON.stringify(plan));
  assert.equal(plan.conversationId, id);
  const draft = '尚未发送的草稿 saved text';
  tmux('send-keys', '-t', '=' + session + ':', '-l', draft);
  await waitFor(() => sourceScreen().includes(draft), sourceScreen);
  await t.test('dry-run and execution keep the complete draft in the original pane', async () => {
    for (const args of [['--dry-run'], []]) {
      const result = await migrate(...args);
      assert.deepEqual([result.status, result.code], ['skipped', 'HARE_MIGRATION_DRAFT']);
      assert.ok(sourceScreen().includes(draft));
      assert.deepEqual(zmx.names(), []);
    }
  });
  tmux('send-keys', '-t', '=' + session + ':', 'C-u');
  await waitFor(() => !sourceScreen().includes(draft), sourceScreen);
  const result = await migrate();
  assert.equal(result.status, 'migrated', JSON.stringify(result));
  assert.ok(!machine.sessions().includes(session));
  const screen = zmx.screen(session);
  assert.ok(screen.includes(question) && screen.includes(answer), screen);
});
