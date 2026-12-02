import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { migrationSkip, setupClaudeMigration, waitFor } from './helpers/local-claude-migration.mts';

async function holdModelRequest(t: TestContext) {
  let requests = 0;
  const api = http.createServer(req => {
    if (req.url?.startsWith('/v1/messages')) requests++;
    req.resume();
  });
  await new Promise<void>(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => { api.closeAllConnections(); api.close(); });
  const address = api.address();
  assert.ok(address && typeof address === 'object');
  return { apiBase: 'http://127.0.0.1:' + address.port, requests: () => requests };
}

test('real Claude without hooks detects in-flight turns in the plan and again at cutover', { skip: migrationSkip }, async t => {
  const { apiBase, requests } = await holdModelRequest(t);
  const { machine, tmux, zmx, session, migrate, sourceScreen } = await setupClaudeMigration(t, { sourceHooks: false, apiBase });
  const registrations = path.join(machine.home, '.claude', 'sessions');
  const [file] = fs.readdirSync(registrations).filter(name => /^\d+\.json$/.test(name));
  const registration = path.join(registrations, file);
  const status = () => JSON.parse(fs.readFileSync(registration, 'utf8')).status;
  const inspectWithoutNativeStatus = async (code: string) => {
    const original = fs.readFileSync(registration, 'utf8');
    const older = JSON.parse(original);
    delete older.status;
    fs.writeFileSync(registration, JSON.stringify(older));
    try {
      const result = await migrate('--dry-run');
      assert.deepEqual([result.status, result.code], ['skipped', code], JSON.stringify(result));
    } finally { fs.writeFileSync(registration, original); }
  };
  assert.equal((await migrate('--dry-run')).status, 'planned');
  await inspectWithoutNativeStatus('HARE_MIGRATION_ACTIVITY_UNKNOWN');
  machine.type(session, 'Reply briefly.');
  await waitFor(() => requests() > 0, sourceScreen);
  for (const args of [['--dry-run'], []]) {
    const result = await migrate(...args);
    assert.deepEqual([result.status, result.code], ['skipped', 'HARE_MIGRATION_BUSY'], JSON.stringify(result));
    assert.ok(machine.sessions().includes(session));
    assert.deepEqual(zmx.names(), []);
  }
  assert.equal(status(), 'busy');
  await inspectWithoutNativeStatus('HARE_MIGRATION_BUSY');
  tmux('send-keys', '-t', '=' + session + ':', 'Escape');
  await waitFor(() => status() === 'idle', sourceScreen);
  // Claude restores an interrupted request to the composer for editing.
  const hasRestoredPrompt = () => /^❯\s+Reply briefly\.\s*$/mu.test(sourceScreen());
  await waitFor(hasRestoredPrompt, sourceScreen);
  const draft = await migrate('--dry-run');
  assert.deepEqual([draft.status, draft.code], ['skipped', 'HARE_MIGRATION_DRAFT'], JSON.stringify(draft));
  tmux('send-keys', '-t', '=' + session + ':', 'C-u');
  await waitFor(() => !hasRestoredPrompt(), sourceScreen);
  const ready = await migrate('--dry-run');
  assert.equal(ready.status, 'planned', JSON.stringify(ready));
  // Hold the target launcher until another real turn has started in the source.
  const previousRequests = requests();
  const entry = path.join(machine.agbin, 'claude');
  const binary = fs.readlinkSync(entry);
  fs.unlinkSync(entry);
  const marker = path.join(machine.home, 'target-started');
  fs.writeFileSync(entry, [
    '#!/bin/sh',
    'set -e',
    'touch "$HOME/target-started"',
    'env -u TMUX tmux -S "$HARE_TMUX_SOCKET" -f /dev/null wait-for target-may-resume',
    'exec ' + JSON.stringify(binary) + ' "$@"',
  ].join('\n'), { mode: 0o755 });
  const migration = migrate();
  try {
    await waitFor(() => fs.existsSync(marker), () => machine.daemonLog());
    machine.type(session, 'Reply briefly.');
    await waitFor(() => requests() > previousRequests, sourceScreen);
  } finally {
    tmux('wait-for', '-S', 'target-may-resume');
  }
  const result = await migration;
  assert.deepEqual([result.status, result.code], ['skipped', 'HARE_MIGRATION_BUSY'], JSON.stringify(result));
  assert.deepEqual(zmx.names(), []);
  assert.ok(machine.sessions().includes(session));
});
