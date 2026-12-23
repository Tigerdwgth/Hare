// tests/agents-cli.test.mts
// `hare agents migrate` / `restore` 写错选项时必须在动手之前拒绝：
// 迁移不发任何请求；restore 跑真命令行，不碰恢复锁（真去恢复时第一步就是建这个锁文件）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import test from 'node:test';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';

const require = createRequire(import.meta.url);
type Send = (method: string, params: Record<string, unknown>) => Promise<unknown>;
const migration = require('../lib/migration/cli') as {
  run(sub: string, argv: string[], io: { stdout: Sink; stderr: Sink; request: Send }): Promise<number>;
};
const CLI = path.resolve(import.meta.dirname, '..', 'bin', 'cli.js');

class Sink {
  text = '';
  write(s: string) { this.text += s; }
}

async function migrate(argv: string[], sub = 'migrate') {
  const calls: Record<string, unknown>[] = [];
  const stdout = new Sink();
  const stderr = new Sink();
  const request: Send = async (_method, params) => {
    calls.push(params);
    const state = params.action === 'plan' ? 'planned' : params.action === 'cancel' ? 'canceled' : 'done';
    return { migration: { id: 'mg-1', state, source: {}, target: {}, plan: {} } };
  };
  const code = await migration.run(sub, argv, { stdout, stderr, request });
  return { code, calls, out: stdout.text, err: stderr.text };
}

test('agents migrate rejects unknown options and extra arguments before sending anything', async () => {
  for (const argv of [
    ['sess', '--dryrun'], ['sess', '--machine', 'workbox'], ['sess', '-n'], ['sess', '--to='], ['sess', '--to', ''],
    ['sess', '--dry-run=false'], ['sess', 'workbox'], ['sess', '--dry_run'], ['status', 'mg-1', 'mg-2'],
    ['retry', 'mg-1', '--dry-run'], ['cancel', 'mg-1', '--to', 'workbox'],
  ]) {
    const r = await migrate(argv);
    assert.equal(r.code, 1, argv.join(' '));
    assert.deepEqual(r.calls, [], argv.join(' '));
    assert.match(r.err, /bad_request/, argv.join(' '));
  }
  const json = await migrate(['sess', '--dryrun', '--json']);
  assert.equal(JSON.parse(json.out).error.code, 'bad_request');
  assert.match((await migrate(['mg-1', '--dry-run'], 'unarchive')).err, /--dry-run/);
});

test('agents migrate -h only prints the usage; the documented options still work', async () => {
  for (const argv of [['sess', '-h'], ['sess', '--help'], ['-h']]) {
    const r = await migrate(argv);
    assert.equal(r.code, 0);
    assert.deepEqual(r.calls, []);
    assert.match(r.out, /用法: hare agents migrate/);
  }
  const dry = await migrate(['sess', '--to', 'workbox', '--dry-run']);
  assert.equal(dry.code, 0);
  assert.deepEqual(dry.calls.map(c => c.action), ['plan', 'cancel']);
  assert.equal(dry.calls[0]?.to, 'workbox');
  assert.deepEqual((await migrate(['sess', '--to=workbox'])).calls.map(c => c.action), ['plan', 'confirm']);
});

test('agents restore rejects unknown options without starting a restore', t => {
  const zmx = createIsolatedZmx('hare-agcli-');
  if (!zmx) return t.skip('zmx unavailable');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-agents-cli-')));
  t.after(() => { zmx.kill(); fs.rmSync(home, { recursive: true, force: true }); });
  const hareHome = path.join(home, 'hare');
  fs.mkdirSync(hareHome);
  const lock = path.join(hareHome, 'agent-restore.sqlite');
  const restore = (...argv: string[]) => spawnSync(process.execPath, [CLI, 'agents', 'restore', ...argv],
    { encoding: 'utf8', env: zmx.env({ HOME: home, HARE_HOME: hareHome }) });

  for (const argv of [['--dryrun'], ['-n'], ['--sesion', 'x'], ['--session='], ['--session', ''], ['mysess'], ['--dry-run=no'], ['--session']]) {
    const r = restore(...argv);
    assert.equal(r.status, 2, argv.join(' '));
    assert.match(r.stderr, /用法: hare agents restore/, argv.join(' '));
    assert.ok(!fs.existsSync(lock), argv.join(' '));
  }
  const help = restore('-h');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法: hare agents restore/);
  assert.ok(!fs.existsSync(lock));

  assert.equal(restore('--dry-run', '--session', 'x', '--wait', '1', '--json').status, 0);
  assert.ok(!fs.existsSync(lock));
  assert.equal(restore('--json').status, 0);
  assert.ok(fs.existsSync(lock), 'a real restore takes the lock, so its absence above means nothing started');
});
