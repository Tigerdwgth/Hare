import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import bindings from '../lib/agent-bindings.js';
import { createIsolatedTmux } from './helpers/legacy.mts';
import { until } from './helpers/daemon-rig.mts';
import { migrationEnvironment } from '../lib/terminal/process-argv.mts';
import { inspectTmuxSession } from '../lib/terminal/tmux-migration-plan.mts';

test('tmux migration inspects the actual foreground and preserves other shell jobs', async t => {
  const tmux = createIsolatedTmux();
  if (!tmux) return t.skip('tmux unavailable');
  t.after(() => tmux.kill());
  tmux.useInProcess();
  const file = path.join(tmux.root, 'bindings.json');
  const ledger = bindings.createBindingLedger({ file });
  const inspect = () => inspectTmuxSession('workbox', { ledger, hookInfo: () => null });
  const created = tmux.tmux(['new-session', '-d', '-s', 'workbox', '-e', 'HARE_EXAMPLE=a=b', '/bin/sh', '-i']);
  assert.equal(created.status, 0, created.stderr);
  const shell = await inspect();
  assert.equal(shell.kind, 'shell');
  assert.equal(migrationEnvironment(shell.source!.foregroundPid).HARE_EXAMPLE, 'a=b');
  tmux.tmux(['send-keys', '-t', '=workbox:', `sleep 300 & env -u TMUX "${tmux.real}" -S "${tmux.sock}" wait-for -S ready`, 'Enter']);
  assert.equal(tmux.tmux(['wait-for', 'ready']).status, 0);
  const job = await inspect();
  assert.equal(job.code, 'HARE_MIGRATION_PROCESS');
  assert.equal(job.action, 'skip');
  tmux.tmux(['new-window', '-d', '-t', '=workbox:']);
  assert.equal((await inspect()).code, 'HARE_MIGRATION_LAYOUT');
});

test('Claude migration checks captured activity against the current process', async t => {
  const tmux = createIsolatedTmux();
  if (!tmux) return t.skip('tmux unavailable');
  t.after(() => tmux.kill());
  tmux.useInProcess();
  const id = '12345678-1234-4567-8912-123456789abc';
  const root = path.join(tmux.root, '.claude');
  const project = path.join(root, 'projects', 'workbox');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, id + '.jsonl'), JSON.stringify({
    sessionId: id, timestamp: '2025-01-01T00:00:00Z', type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn' },
  }) + '\n');
  // Replay the anonymized capture in a real pane under the original --resume launch shape.
  const replay = path.join(tmux.root, 'claude.js');
  fs.writeFileSync(replay, [
    "process.stdout.write(require('node:fs').readFileSync(process.argv[2]));",
    "process.stdout.write(process.argv[3]);",
    "process.stdin.resume();",
  ].join('\n'));
  const ledger = bindings.createBindingLedger({ file: path.join(tmux.root, 'bindings.json') });
  fs.mkdirSync(path.join(root, 'sessions'));
  for (const sample of [
    { name: 'workspace-trust', footer: 'Esc to cancel', cursor: '', reason: /workspace trust/i },
    { name: 'compacting', footer: 'esc to interrupt', cursor: '\x1b[4;3H', reason: /interruptible/i },
    { name: 'suggestion-bypass', footer: '← 1 agent', cursor: '\x1b[2;3H', reason: null },
  ]) {
    await t.test(sample.name, async () => {
      const screen = path.join(import.meta.dirname, 'fixtures/migration/claude-' + sample.name + '.ansi');
      const created = tmux.tmux(['new-session', '-d', '-s', sample.name, '-x', '180', '-y', '44',
        '-e', 'CLAUDE_CONFIG_DIR=' + root, process.execPath, replay, screen, sample.cursor, '--resume', id]);
      assert.equal(created.status, 0, created.stderr);
      const pane = tmux.paneOf(sample.name);
      await until(() => tmux.capture(pane).includes(sample.footer), sample.name + ' was drawn');
      const inspect = () => inspectTmuxSession(sample.name, { ledger, hookInfo: () => null });
      const plan = await inspect();
      assert.deepEqual([plan.action, plan.code, plan.conversationId],
        ['skip', sample.reason ? 'HARE_MIGRATION_BUSY' : 'HARE_MIGRATION_ACTIVITY_UNKNOWN', id]);
      if (sample.reason) {
        assert.match(plan.reason!, sample.reason);
        const pid = plan.source!.foregroundPid;
        fs.writeFileSync(path.join(root, 'sessions', pid + '.json'), JSON.stringify({ pid, sessionId: id, status: 'idle' }));
        const registered = await inspect();
        assert.deepEqual([registered.action, registered.code], ['skip', 'HARE_MIGRATION_BUSY']);
        assert.match(registered.reason!, sample.reason);
      }
      assert.equal(tmux.paneOf(sample.name), pane);
    });
  }
});
