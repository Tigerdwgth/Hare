import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { migrationEnv } from './helpers/legacy.mts';
import { migrationSkip, setupClaudeMigration, waitFor } from './helpers/local-claude-migration.mts';

test('real Claude restore leaves its workspace prompt open and reports the pending decision', { skip: migrationSkip }, async t => {
  const { machine, zmx, cwd, id, tmux } = await setupClaudeMigration(t);
  const { CLI, run } = migrationEnv();
  await machine.stopDaemon();
  // Both saved dialogues belong to the private home. The zmx row still has a stale directory.
  const projects = path.join(machine.home, '.claude', 'projects');
  const projectKey = (dir: string) => dir.replace(/[^a-zA-Z0-9]/g, '-');
  const original = fs.readFileSync(path.join(projects, projectKey(cwd), id + '.jsonl'), 'utf8');
  const homeProject = path.join(projects, projectKey(machine.home));
  fs.mkdirSync(homeProject, { recursive: true });
  function savedDialogue() {
    const conversationId = randomUUID();
    fs.writeFileSync(path.join(homeProject, conversationId + '.jsonl'),
      original.replaceAll(id, conversationId).replaceAll(cwd, machine.home));
    return conversationId;
  }
  const name = 'laptop-a', real = 'gpubox1';
  const pane = machine.session(name, { cwd: machine.home, command: 'exec /bin/bash --noprofile --norc -i' });
  const cliId = savedDialogue(), bootId = savedDialogue();
  const ledger = path.join(machine.hare, 'agent-bindings.json');
  fs.writeFileSync(ledger, JSON.stringify({
    version: 2,
    sessions: { [name]: { agent: 'claude', conversationId: cliId, cwd: machine.home, tmuxPane: pane,
      serverPid: Number(tmux('display-message', '-p', '-t', pane, '#{pid}')), seenAt: Date.now() } },
    zmxSessions: { [real]: { agent: 'claude', conversationId: bootId, cwd, tmuxPane: 'zmx:' + real } },
  }));

  await t.test('agents restore returns the code for the original tmux pane', async () => {
    const screen = () => tmux('capture-pane', '-p', '-t', pane);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await run(process.execPath, [CLI, 'agents', 'restore', '--session', name, '--json'], { env: machine.env() });
      const [item] = JSON.parse(result.stdout).plan;
      await waitFor(() => screen().includes('Yes, I trust this folder'), screen);
      assert.equal(item.code, 'HARE_CLAUDE_TRUST_REQUIRED', result.stdout);
      assert.equal(item.pane, pane);
      assert.equal(item.action, 'pending');
      assert.equal(result.status, 1);
    }
  });
  await t.test('daemon restart reports the pending decision in the recreated zmx session', async () => {
    const file = path.join(machine.hare, 'daemon.log');
    const before = fs.statSync(file).size;
    await machine.startDaemon();
    const log = () => fs.readFileSync(file).subarray(before).toString();
    await waitFor(() => zmx.names().includes(real) && zmx.screen(real).includes('Yes, I trust this folder'),
      () => log() + (zmx.names().includes(real) ? zmx.screen(real) : ''));
    await waitFor(() => log().includes('Web Dashboard ws-client started'), log);
    assert.match(log(), /\[HARE_CLAUDE_TRUST_REQUIRED\].*gpubox1/);
    assert.doesNotMatch(log(), /已建回 gpubox1/);
  });
  await t.test('daemon adopts an interrupted tmux recovery and reports the still-open zmx prompt', async () => {
    await machine.stopDaemon();
    const labels = () => zmx.zmx(['get', real]).stdout;
    const receipt = labels();
    assert.ok(receipt.includes('hare.recovery=' + bootId), receipt);
    // Reproduce interruption between creating the target and moving the old binding to zmx.
    const saved = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    saved.sessions[real] = { ...saved.zmxSessions[real], tmuxPane: '%99', serverPid: 0 };
    delete saved.zmxSessions[real];
    fs.writeFileSync(ledger, JSON.stringify(saved));
    const file = path.join(machine.hare, 'daemon.log');
    const before = fs.statSync(file).size;
    await machine.startDaemon();
    const log = () => fs.readFileSync(file).subarray(before).toString();
    await waitFor(() => log().includes('Web Dashboard ws-client started'), log);
    assert.match(log(), /\[HARE_CLAUDE_TRUST_REQUIRED\].*gpubox1/);
    assert.equal(labels(), receipt);
    assert.ok(zmx.screen(real).includes('Yes, I trust this folder'));
    const adopted = JSON.parse(fs.readFileSync(ledger, 'utf8'));
    assert.equal(adopted.zmxSessions[real].conversationId, bootId);
    assert.equal(adopted.sessions[real], undefined);
  });
});
