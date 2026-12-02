import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import restore from '../lib/agent-restore.js';
import source from '../lib/migration/prepare.js';
import journal from '../lib/migration/journal.js';
import { agentMetadataQuery } from '../lib/terminal/conversation-file-use.mts';
import { stopChild } from './helpers/stop-child.mts';

test('only standalone version and help invocations can be excluded as agent metadata probes', () => {
  for (const flag of ['--version', '-V', '--help', '-h']) {
    assert.equal(agentMetadataQuery(['/bin/opencode', flag]), true);
    assert.equal(agentMetadataQuery(['/bin/node', '/bin/codex.js', flag]), true);
  }
  assert.equal(agentMetadataQuery(['codex', 'resume', '--help']), false);
  assert.equal(agentMetadataQuery(['claude', 'explain --version']), false);
  assert.equal(agentMetadataQuery(['sh', '-c', 'opencode --version']), false);
  assert.equal(agentMetadataQuery(['node', '/bin/check.js', '--help']), false);
  assert.equal(agentMetadataQuery([]), false);
});

test('recovery finds the files held by a separately launched writer without a conversation ID in argv', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-writer-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const files = [
    path.join(home, '.codex', 'sessions', '2026', '01', '01', `rollout-2026-01-01T00-00-00-${ids[0]}.jsonl`),
    path.join(home, '.codex', 'thread-writer-locks', `${ids[1]}.lock`),
    path.join(home, '.claude', 'projects', 'workbox', `${ids[2]}.jsonl`),
  ];
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  // The Python launcher passes the writer its files over stdin. Neither process
  // advertises the IDs, and closing the descriptors leaves all three files on disk.
  const source = 'import subprocess, sys\nsubprocess.run(sys.argv[1:], check=True)';
  const child = spawn('python3', ['-c', source, process.execPath, '-e', `
    const fs = require('node:fs');
    const lines = require('node:readline').createInterface({ input: process.stdin });
    let handles;
    lines.on('line', line => {
      if (line === 'close') { handles.forEach(fd => fs.closeSync(fd)); lines.close(); process.stdin.destroy(); }
      else { handles = JSON.parse(line).map(file => fs.openSync(file, 'a')); console.log(process.pid); }
    });
  `], { env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(async () => { child.stdin.end(); await stopChild(child); });
  const ready = once(child.stdout, 'data');
  child.stdin.write(JSON.stringify(files) + '\n');
  const [message] = await ready;
  const writer = Number(String(message).trim());
  const inspect = () => restore.liveConversations(new Set(ids), { home });
  const busy = await inspect();
  for (const id of ids) {
    const use = busy.get(id);
    assert.equal(use?.confirmed, false);
    assert.match(use.reason, new RegExp(`进程 ${writer} `));
  }
  const exited = once(child, 'close');
  child.stdin.end('close\n');
  await exited;
  assert.deepEqual([...(await inspect())], []);
});

test('an OpenCode process using a shared session database blocks only IDs in that database', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-opencode-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
  const priorDatabase = process.env.OPENCODE_DB;
  const priorHare = process.env.HARE_HOME;
  process.env.OPENCODE_DB = file;
  process.env.HARE_HOME = path.join(home, 'hare');
  t.after(() => {
    if (priorDatabase === undefined) delete process.env.OPENCODE_DB;
    else process.env.OPENCODE_DB = priorDatabase;
    if (priorHare === undefined) delete process.env.HARE_HOME;
    else process.env.HARE_HOME = priorHare;
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const id = 'ses_' + randomUUID();
  const absent = 'ses_' + randomUUID();
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE session(id TEXT PRIMARY KEY)');
  db.prepare('INSERT INTO session VALUES (?)').run(id);
  db.close();
  const inspect = () => restore.liveConversations(new Set([id, absent]), { home });
  const entry = path.join(home, 'opencode');
  fs.writeFileSync(entry, `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[2]);
    db.prepare('SELECT count(*) FROM session').get();
    console.log('ready');
    process.stdin.resume();
  `);
  const reader = path.join(home, 'reader.js');
  fs.copyFileSync(entry, reader);
  for (const script of [reader, entry]) {
    const child = spawn(process.execPath, [script, file], { env: { ...process.env, HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
    try {
      await once(child.stdout, 'data');
      const busy = await inspect();
      if (script === reader) assert.deepEqual([...busy], []);
      else {
        assert.match(busy.get(id)?.reason || '', /无法排除.*OpenCode/);
        assert.equal(busy.has(absent), false);
        const migrationId = 'mg-' + randomUUID().replaceAll('-', '');
        try {
          journal.update(migrationId, { role: 'source', freezeMode: 'agent', conversationId: id });
          await assert.rejects(source.relaunch({ migrationId }), /无法排除.*OpenCode/);
        } finally { fs.rmSync(journal.dirOf(migrationId), { recursive: true, force: true }); }
      }
    } finally { child.stdin.end(); await stopChild(child); }
  }
});

test('a protected unrelated Linux process leaves recovery available', { skip: process.platform !== 'linux' || process.getuid!() === 0 }, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-restricted-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const id = randomUUID();
  const code = 'import ctypes, sys\nassert ctypes.CDLL(None).prctl(4, 0) == 0\nprint("ready", flush=True)\nsys.stdin.read()';
  const child = spawn('python3', ['-c', code], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    await once(child.stdout, 'data');
    assert.throws(() => fs.readdirSync(`/proc/${child.pid}/fd`), { code: 'EACCES' });
    const live = await restore.liveConversations(new Set([id]), { home });
    assert.equal(live.has(id), false);
  } finally { child.stdin.end(); await stopChild(child); }
});
