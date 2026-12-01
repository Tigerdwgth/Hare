// Shared by the relay integration test and the Chrome demonstration.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import relayHelper from '../../packages/server/tests/helpers/task-relay.js';
import isolated from './isolated-tmux.js';
import { FixtureCleanup } from './fixture-cleanup.mts';
import { stopChild } from './stop-child.mts';
import * as folders from '../../packages/server/session-folders.mts';

const root = fileURLToPath(new URL('../../', import.meta.url));
export async function startAnnotationDemo() {
  const cleanup = new FixtureCleanup();
  try {
    return await start(cleanup);
  } catch (error) {
    await cleanup.close();
    throw error;
  }
}

async function start(cleanup: FixtureCleanup) {
  const h = await relayHelper.startTaskRelay({
    users: [
      ['alice', 'demo-password'],
      ['bob', 'demo-password'],
    ],
    machines: ['workbox'],
  });
  cleanup.defer(() => h.stop());
  const dir = fs.mkdtempSync(path.join(os.platform() === 'win32' ? os.tmpdir() : '/tmp', 'hare-docs-'));
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const iso = isolated.createIsolatedTmux('hare-review-');
  if (!iso) throw new Error('The annotation demo needs tmux');
  cleanup.defer(() => iso.kill());
  const home = path.join(dir, 'alice'),
    hare = path.join(home, '.hare'),
    ipc = path.join(dir, 'ipc'),
    zmx = path.join(dir, 'z');
  const project = path.join(dir, 'project');
  for (const d of [hare, ipc, zmx, project]) fs.mkdirSync(d, { recursive: true });
  const env = {
    HOME: home,
    HARE_HOME: hare,
    CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc,
    PATH: process.env.PATH,
    SHELL: '/bin/sh',
    USER: 'alice',
    LOGNAME: 'alice',
    TERM: 'xterm-256color',
    LANG: 'en_US.UTF-8',
    HARE_TMUX_SOCKET: iso.sock,
    HARE_TMUX_CONF: '/dev/null',
    HARE_TMUX_GUARD: '1',
    HARE_ZMX_DIR: zmx,
    ZMX_DIR: zmx,
    HARE_ZMX_GUARD: '1',
    LINE_AGENT_AS: 'codex',
    LINE_AGENT_LOG: path.join(dir, 'prompts'),
  };
  fs.writeFileSync(
    path.join(hare, 'config.json'),
    JSON.stringify({
      machineId: 'workbox',
      centralServer: {
        enabled: true,
        url: `ws://127.0.0.1:${h.port}/ws`,
        machineToken: h.tokens.workbox,
        machineId: 'workbox',
      },
      terminal: { backend: 'tmux' },
    }),
  );
  const md = path.join(project, 'review.md'),
    html = path.join(project, 'status.html');
  fs.writeFileSync(
    md,
    '# Release notes\n\nThe team reviews the release checklist before Friday.\n\n## Verification\n\nReview the dashboard with a second account.\n',
  );
  fs.writeFileSync(
    html,
    '<!doctype html><meta charset="utf-8"><style>body{margin:24px;font:17px system-ui;color:#223047;background:#f6f9fc}h1{font-size:28px}section{border-left:4px solid #29816b;padding:8px 16px;background:white}</style><h1>Release readiness</h1><section><b>Verification</b><p>Review the mobile layout before publication.</p></section>',
  );
  const cli = path.join(root, 'bin/cli.js');
  h.owners.setOwner('workbox', 'review', 'alice');
  folders.init(h.dataDir);
  cleanup.defer(() => folders._resetForTest());
  h.relay.localDocs.store.init(h.dataDir);
  const folder = folders.createFolder('alice', 'Release notes')!;
  folders.assignSession('alice', 'workbox', 'review', folder.id);
  const made = iso.tmux(
    [
      'new-session',
      '-d',
      '-s',
      'cc-review',
      '-c',
      project,
      process.execPath,
      path.join(root, 'tests/fixtures/line-agent.js'),
    ],
    { env },
  );
  if (made.status !== 0) throw new Error(made.stderr);
  const log = fs.openSync(path.join(dir, 'daemon.log'), 'a');
  const daemon = spawn(process.execPath, [cli, '--daemon', 'start', '--foreground'], {
    env,
    stdio: ['ignore', log, log],
  });
  fs.closeSync(log);
  await once(daemon, 'spawn');
  cleanup.defer(() => stopChild(daemon));
  try {
    await h.browser('alice');
    await relayHelper.waitFor(
      () => h.relay.machines.get('workbox')?.sessions.some((s: any) => s.sessionId === 'review' && s.agent === 'codex'),
      'demo session',
      45000,
    );
    const add = (file: string, user = 'alice') =>
      h.request('POST', `/api/project-folders/${folder.id}/items`, {
        token: h.jwts[user],
        body: {
          collection: 'documents',
          action: 'add',
          kind: 'local',
          name: path.basename(file),
          machineId: 'workbox',
          path: file,
        },
      });
    for (const file of [md, html]) {
      const result = await add(file);
      if (result.status !== 200) throw new Error(JSON.stringify(result.body));
    }
    const pane = iso.paneOf('cc-review');
    function launch(args: string[]) {
      const child = spawn(process.execPath, [cli, 'annotations', ...args, '--json'], {
        env: { ...env, TMUX_PANE: pane },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const result = new Promise<any>((resolve, reject) => {
        let out = '',
          err = '';
        child.stdout.on('data', (b) => (out += b));
        child.stderr.on('data', (b) => (err += b));
        child.on('error', reject);
        child.on('close', (code) => {
          if (code !== 0) reject(new Error(out + err));
          else resolve(JSON.parse(out));
        });
      });
      cleanup.defer(() => stopChild(child));
      return { child, result };
    }
    const call = (args: string[]) => launch(args).result;
    return { h, folder, md, html, project, dir, add, call, launch, close: () => cleanup.close() };
  } catch (e) {
    console.error(
      'Reported demo sessions:',
      h.relay.machines.get('workbox')?.sessions.map((s: any) => [s.sessionId, s.agent, s.phase]),
    );
    const detail = fs
      .readFileSync(path.join(dir, 'daemon.log'), 'utf8')
      .split('\n')
      .slice(-8)
      .join('\n')
      .replaceAll(h.tokens.workbox, '[redacted]');
    throw new Error(String(e) + '\n' + detail);
  }
}
