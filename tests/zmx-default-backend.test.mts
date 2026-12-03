import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CLI } from './helpers/daemon-rig.mts';

test('daemon, status and service preflight require zmx even with an obsolete backend setting', t => {
  const home = fs.mkdtempSync('/tmp/hzd-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.symlinkSync('/bin/sh', path.join(bin, 'sh'));
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ terminal: { backend: 'tmux' }, centralServer: { enabled: true, url: 'ws://relay.example.com/ws', machineToken: 'test' } }));
  const env = { HOME: home, HARE_HOME: home, HARE_ZMX_DIR: path.join(home, 'z'), PATH: bin };
  const invoke = (args: string[]) => spawnSync(process.execPath, args, { env, encoding: 'utf8', input: '' });
  const start = invoke([CLI, '--daemon', 'start', '--foreground']);
  assert.equal(start.status, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8')).terminal, {});
  assert.match(start.stderr, /找不到 zmx/);
  assert.equal(fs.existsSync(path.join(home, 'daemon.pid')), false);
  assert.match(invoke([CLI, '--daemon', 'status']).stdout, /找不到 zmx/);
  const service = path.resolve(import.meta.dirname, '../lib/service.js');
  const preflight = invoke(['-e', `require(${JSON.stringify(service)}).assertTerminalBackendReady()`]);
  assert.equal(preflight.status, 1);
  assert.match(preflight.stderr, /找不到 zmx/);
});
