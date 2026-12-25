// tests/cli-help.test.mts
// `hare --help` prints the list of commands and does nothing else: it used to start the setup wizard, which rewrites config.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CLI_HELP } from '../lib/cli-help.mts';

const CLI = path.join(import.meta.dirname, '..', 'bin', 'cli.js');

test('hare --help, -h and help print the commands and leave the home directory alone', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-help-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const arg of ['--help', '-h', 'help']) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, arg], {
      env: { ...process.env, HOME: home, HARE_HOME: path.join(home, 'hare') }, encoding: 'utf8', input: '',
    });
    assert.deepEqual({ status, stdout, stderr }, { status: 0, stdout: CLI_HELP, stderr: '' });
  }
  assert.deepEqual(fs.readdirSync(home), []);
  const sub = spawnSync(process.execPath, [CLI, 'msg', '--help'], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.match(sub.stdout, /hare msg <子命令>/, 'a command still answers its own --help');
});

test('the help names every command of bin/cli.js', () => {
  const source = fs.readFileSync(CLI, 'utf8');
  const commands = [...source.matchAll(/args\[0\] === '([a-z]+)'/g)].map(m => m[1]!).filter(name => name !== 'sessions');
  const flags = [...source.matchAll(/else if \(args\.includes\('(--[a-z-]+)'\)(?: \|\| args\.includes\('(--[a-z-]+)'\))?/g)].flatMap(m => m.slice(1).filter(Boolean));
  assert.ok(commands.length > 10 && flags.length > 5, 'the patterns still match bin/cli.js');
  assert.deepEqual([...commands, ...flags].filter(name => !new RegExp(`hare .*${name}\\b`).test(CLI_HELP)), []);
});
