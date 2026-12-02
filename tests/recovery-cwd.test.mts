import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { recoveryCwd } from '../lib/terminal/conversation-record.mts';

test('recovery uses the last main Claude cwd for this ID, even in a different project directory', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-cwd-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, '.claude', 'projects', 'workbox');
  fs.mkdirSync(project, { recursive: true });
  const file = path.join(project, 'work.jsonl');
  const rows = [
    { sessionId: 'work', cwd: project },
    { sessionId: 'work', cwd: home },
    { sessionId: 'work', isSidechain: true, cwd: project },
    { sessionId: 'other', cwd: project },
  ];
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.equal(await recoveryCwd('claude', 'work', { HOME: home }), home);
  fs.appendFileSync(file, JSON.stringify({ sessionId: 'work', cwd: path.join(home, 'gone') }) + '\n');
  await assert.rejects(recoveryCwd('claude', 'work', { HOME: home }), /gone/);
  const duplicate = path.join(project, '..', 'laptop-a');
  fs.mkdirSync(duplicate);
  fs.copyFileSync(file, path.join(duplicate, 'work.jsonl'));
  await assert.rejects(recoveryCwd('claude', 'work', { HOME: home }), /unique/);
});

test('Codex recovery verifies the rollout ID and uses the latest turn context in a packed rollout', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-cwd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'sessions', '2026', '01', '01');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rollout-2026-01-01-work.jsonl.zst');
  const write = (rows: unknown[]) => fs.writeFileSync(file, zstdCompressSync(rows.map(row => JSON.stringify(row)).join('\n')));
  const header = { type: 'session_meta', payload: { id: 'work', cwd: dir } };
  const turn = { type: 'turn_context', payload: { cwd: root } };
  write([header]);
  assert.equal(await recoveryCwd('codex', 'work', { CODEX_HOME: root }), dir);
  write([header, turn, { type: 'event_msg', payload: { cwd: dir } }]);
  assert.equal(await recoveryCwd('codex', 'work', { CODEX_HOME: root }), root);
  write([{ ...header, payload: { id: 'other', cwd: dir } }, turn]);
  await assert.rejects(recoveryCwd('codex', 'work', { CODEX_HOME: root }), /ID/);
});

test('OpenCode recovery reads the bound session directory from its SQLite row', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-cwd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const database = path.join(root, 'opencode.db');
  const db = new DatabaseSync(database);
  try {
    db.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT)');
    db.prepare('INSERT INTO session VALUES (?, ?)').run('ses_work', root);
    db.prepare('INSERT INTO session VALUES (?, ?)').run('ses_other', '/other');
  } finally { db.close(); }
  assert.equal(await recoveryCwd('opencode', 'ses_work', { OPENCODE_DB: database }), root);
  await assert.rejects(recoveryCwd('opencode', 'ses_missing', { OPENCODE_DB: database }), /directory/);
});
