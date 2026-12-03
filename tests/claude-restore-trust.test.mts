import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { workspaceTrustDialog } from '../lib/terminal/claude-workspace-trust.mts';
import { CLI, createDaemonRig, until } from './helpers/daemon-rig.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';

const capture = path.join(import.meta.dirname, 'fixtures', 'migration', 'claude-workspace-trust.ansi');

test('workspace trust requires the visible Claude selection and footer', () => {
  const screen = fs.readFileSync(capture, 'utf8');
  assert.deepEqual(workspaceTrustDialog(screen), { directory: '/Users/alice' });
  assert.equal(workspaceTrustDialog(screen + '\n❯ A quoted transcript above\n'), undefined);
  assert.equal(workspaceTrustDialog(screen.replace('❯', ' ')), undefined);
});

test('Claude workspace trust remains pending during manual and boot recovery in zmx', { skip: zmxSkipReason() }, async t => {
  const zmx = createIsolatedZmx('hzt-')!;
  const cliName = 'laptop-a', bootName = 'gpubox1';
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'trust-', zmx, owned: [cliName, bootName] });
  t.after(async () => { try { await rig.close(); } finally { zmx.kill(); } });

  // Replay the recorded screen from a foreground Node process with the npm launcher's layout.
  const client = path.join(rig.data, '@anthropic-ai', 'claude-code', 'cli.js');
  fs.mkdirSync(path.dirname(client), { recursive: true });
  fs.writeFileSync(client, `const fs = require('node:fs');
    process.stdout.write(fs.readFileSync(${JSON.stringify(capture)}, 'utf8').replace('/Users/alice', process.cwd()));
    process.stdin.resume();`);
  rig.writeConfig({ agentRestore: { commands: { claude: `"${process.execPath}" "${client}" --resume {id}` } } });
  const cliId = randomUUID(), bootId = randomUUID();
  const project = path.join(rig.home, '.claude', 'projects', 'workbox');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, bootId + '.jsonl'), JSON.stringify({ sessionId: bootId, cwd: rig.home }) + '\n');
  const binding = (name: string, id: string, cwd: string) =>
    ({ agent: 'claude', conversationId: id, cwd, tmuxPane: 'zmx:' + name, seenAt: Date.now() });
  fs.writeFileSync(path.join(rig.hareHome, 'agent-bindings.json'), JSON.stringify({ version: 3, sessions: {
    [cliName]: binding(cliName, cliId, rig.home), [bootName]: binding(bootName, bootId, rig.data),
  } }));
  zmx.start(cliName, ['/bin/sh', '-i'], { cwd: rig.home, env: rig.env() });
  await until(() => zmx.screen(cliName).trim(), 'private shell is ready');
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = spawnSync(process.execPath, [CLI, 'agents', 'restore', '--session', cliName, '--json'],
      { env: rig.env(), stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', timeout: 40_000 });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const [item] = JSON.parse(result.stdout).plan;
    assert.equal(item.code, 'HARE_CLAUDE_TRUST_REQUIRED');
    assert.equal(item.action, 'pending');
    assert.equal(item.pane, 'zmx:' + cliName);
    assert.deepEqual(workspaceTrustDialog(zmx.screen(cliName)), { directory: rig.home });
  }

  let receipt = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const mark = rig.logMark();
    await rig.startDaemon();
    await until(() => /\[HARE_CLAUDE_TRUST_REQUIRED\].*gpubox1/.test(rig.logSince(mark)), 'daemon reports the pending trust prompt');
    assert.doesNotMatch(rig.logSince(mark), /已建回 gpubox1/);
    assert.deepEqual(workspaceTrustDialog(zmx.screen(bootName)), { directory: rig.home });
    assert.equal(rig.bindings()[bootName]?.cwd, rig.home);
    const labels = zmx.zmx(['get', bootName]).stdout;
    assert.ok(labels.includes('hare.recovery=' + bootId), labels);
    if (attempt) assert.equal(labels, receipt, 'the second daemon kept the original session');
    receipt = labels;
    await rig.stopDaemon();
  }
});
