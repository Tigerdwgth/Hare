import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
  await t.test('a space at the start of the editor is preserved even when the cursor covers it', async () => {
    const pane = '=' + session + ':';
    const column = () => Number(tmux('display-message', '-p', '-t', pane, '#{cursor_x}'));
    tmux('send-keys', '-t', pane, '-l', ' ');
    await waitFor(() => column() === 3, sourceScreen);
    tmux('send-keys', '-t', pane, 'Left');
    await waitFor(() => column() === 2, sourceScreen);
    assert.equal((await migrate('--dry-run')).status, 'skipped');
    tmux('send-keys', '-t', pane, 'Right');
    await waitFor(() => column() === 3, sourceScreen);
    tmux('send-keys', '-t', pane, 'BSpace');
    await waitFor(() => column() === 2, sourceScreen);
  });
  await t.test('typing after target verification prevents the final tmux close', async () => {
    // Pause the real tmux command queue immediately before it evaluates the close.
    tmux('set-option', '-s', 'command-alias[200]',
      'if-shell=wait-for -S close-ready ; wait-for allow-close ; if-shell');
    const closing = migrate();
    try {
      await promisify(execFile)(machine.tmux.real, ['-S', machine.tmux.sock, '-f', '/dev/null', 'wait-for', 'close-ready'],
        { env: machine.env(), timeout: 30_000 });
      tmux('send-keys', '-t', '=' + session + ':', '-l', draft);
      await waitFor(() => sourceScreen().includes(draft), sourceScreen);
    } finally {
      tmux('wait-for', '-S', 'allow-close');
      tmux('set-option', '-su', 'command-alias[200]');
    }
    const stopped = await closing;
    assert.deepEqual([stopped.status, stopped.code], ['skipped', 'HARE_MIGRATION_PROMPT_CHANGED']);
    assert.deepEqual(zmx.names(), []);
    assert.ok(sourceScreen().includes(draft));
    tmux('send-keys', '-t', '=' + session + ':', 'C-u');
    await waitFor(() => !sourceScreen().includes(draft), sourceScreen);
  });
  const result = await migrate();
  assert.equal(result.status, 'migrated', JSON.stringify(result));
  assert.ok(!machine.sessions().includes(session));
  const screen = zmx.screen(session);
  assert.ok(screen.includes(question) && screen.includes(answer), screen);
});
