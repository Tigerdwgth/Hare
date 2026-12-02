import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { createIsolatedTmux, migrationEnv, startRealRelay } from './legacy.mts';
import { createIsolatedZmx, zmxSkipReason } from './isolated-zmx.mts';

const claude = process.env.HARE_TEST_CLAUDE_BIN || spawnSync('/bin/sh', ['-c', 'command -v claude'], {
  encoding: 'utf8', env: { PATH: process.env.PATH },
}).stdout.trim();
const probe = createIsolatedTmux('hcm-');
probe?.kill();
export const migrationSkip = !claude ? 'Claude Code is not installed' : !probe ? 'tmux is not installed' : zmxSkipReason();

export async function waitFor(check: () => boolean, description: () => string) {
  const end = Date.now() + 30_000;
  while (!check()) {
    if (Date.now() >= end) throw new Error(description());
    await delay(100);
  }
}

export async function setupClaudeMigration(t: TestContext, { sourceHooks = true, apiBase }: { sourceHooks?: boolean; apiBase?: string } = {}) {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hcm-')));
  const session = 'workbox';
  const relay = await startRealRelay({ dataDir: data, machineId: session });
  const zmx = createIsolatedZmx('hcz-')!;
  const { createMachine, CLI, run } = migrationEnv();
  const bin = path.join(data, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(zmx.real, path.join(bin, 'zmx'));
  // Neither the daemon nor either real Claude process inherits provider credentials or agent config.
  const clear = Object.fromEntries(Object.keys(process.env)
    .filter(k => /^(ANTHROPIC|CLAUDE|CODEX|XDG|AWS|GOOGLE|AZURE|MCP)_/.test(k)).map(k => [k, undefined]));
  const machine = createMachine({ name: session, root: path.join(data, 'machine'), relay: { url: relay.wsUrl },
    token: relay.machineToken, extraPath: [bin], extraEnv: {
      ...clear, HARE_HOME: path.join(data, 'machine/hare'), CLAUDE_HOOKS_FEISHU_IPC_DIR: path.join(data, 'machine/ipc'),
      HARE_ZMX_DIR: zmx.dir, HARE_ZMX_GUARD: '1', ZMX_DIR: zmx.dir, ZMX_SESSION: undefined,
      ZMX_SESSION_PREFIX: undefined, SHELL: '/bin/bash', BASH_ENV: undefined, ENV: undefined, LANG: 'C.UTF-8',
      ANTHROPIC_BASE_URL: apiBase ?? relay.httpBase, ANTHROPIC_API_KEY: 'local-test',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    },
  })!;
  t.after(async () => {
    await machine.cleanup();
    zmx.kill();
    await relay.close();
    fs.rmSync(data, { recursive: true, force: true });
  });
  fs.unlinkSync(path.join(machine.agbin, 'claude'));
  fs.symlinkSync(claude, path.join(machine.agbin, 'claude'));
  if (process.env.HARE_TEST_SOURCE_NODE) fs.symlinkSync(process.env.HARE_TEST_SOURCE_NODE, path.join(machine.agbin, 'node'));
  const cwd = machine.work;
  fs.writeFileSync(path.join(machine.home, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true, theme: 'dark', projects: { [cwd]: { hasTrustDialogAccepted: true } },
    customApiKeyResponses: { approved: ['local-test'], rejected: [] },
  }));
  const projects = path.join(machine.home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(projects, { recursive: true });
  const id = randomUUID(), user = randomUUID(), assistant = randomUUID();
  const question = 'Which word did we save?', answer = 'The saved word is ' + randomUUID();
  const common = { cwd, sessionId: id, isSidechain: false, userType: 'external', timestamp: new Date().toISOString(), version: '2.1.331' };
  fs.writeFileSync(path.join(projects, id + '.jsonl'), [
    { ...common, type: 'user', uuid: user, parentUuid: null, message: { role: 'user', content: question } },
    { ...common, type: 'assistant', uuid: assistant, parentUuid: user, message: { type: 'message', role: 'assistant',
      id: 'msg_local', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: answer }], stop_reason: 'end_turn' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  await machine.startTmux();
  await machine.startDaemon();
  await waitFor(() => relay.relay.machines.has(session), () => machine.daemonLog());
  machine.session(session, { cwd, command: 'exec /bin/bash --noprofile --norc -i' });
  // Older panes inherited PATH before zmx was installed. The daemon can still create the target.
  const sourcePath = [machine.agbin, machine.tmux.shimDir, '/usr/bin', '/bin'].join(':');
  machine.type(session, 'PATH=' + JSON.stringify(sourcePath) + ' claude '
    + (sourceHooks ? '' : '--settings \'{"disableAllHooks":true}\' ') + '--resume ' + id);
  const tmux = (...args: string[]) => {
    const r = machine.tmux.tmux(args, { env: machine.env() });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const sourceScreen = () => tmux('capture-pane', '-p', '-t', '=' + session + ':');
  await waitFor(() => sourceScreen().includes(answer), sourceScreen);
  const migrate = async (...args: string[]) => {
    const r = await run(process.execPath, [CLI, 'sessions', 'migrate-to-zmx', '--session', session, ...args], { env: machine.env() });
    assert.ok(r.stdout, r.stderr);
    const [row] = JSON.parse(r.stdout).sessions;
    assert.equal(r.status, row.status === 'failed' ? 1 : 0, r.stderr);
    return row as { status: string; code?: string; reason?: string; conversationId?: string };
  };
  return { machine, zmx, cwd, id, session, migrate, tmux, sourceScreen, question, answer };
}
