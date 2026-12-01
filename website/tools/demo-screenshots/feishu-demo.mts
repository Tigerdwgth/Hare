// Minimal documentation screenshot environment: real relay, WsClient, private
// tmux, actual project files. No agent executable or external account is used.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { startTaskRelay, waitFor } from '../../../packages/server/tests/helpers/task-relay.js';
const require = createRequire(import.meta.url);
const demo = fs.mkdtempSync('/tmp/hare-feishu-demo-');
const project = path.join(demo, 'workbox', 'alice', 'project');
const home = path.join(demo, 'workbox', 'alice'), hareHome = path.join(home, '.hare'), socket = path.join(demo, 'tmux.sock');
fs.mkdirSync(path.join(project, 'docs'), { recursive: true }); fs.mkdirSync(hareHome);
process.env.HOME = home; process.env.HARE_HOME = hareHome;
process.env.HARE_TMUX_SOCKET = socket; process.env.HARE_TMUX_CONF = '/dev/null'; process.env.HARE_TMUX_GUARD = '1';
process.env.HARE_ZMX_DIR = path.join(demo, 'zmx'); process.env.HARE_ZMX_GUARD = '1';
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(demo, 'ipc');
fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({ machineId: 'workbox', terminal: { backend: 'tmux' }, defaultWorkDir: project }));
fs.writeFileSync(path.join(project, 'README.md'), '# Project notes\n\nMarkdown and Feishu document sync.\n');
fs.writeFileSync(path.join(project, 'docs', 'checkout-idempotency.md'), '# Checkout idempotency\n\nKeep request keys for 24 hours.\n\n- Retry once\n- Record the result\n');
const tmux = (args: string[]) => {
  const result = spawnSync('env', ['-u', 'TMUX', 'tmux', '-S', socket, '-f', '/dev/null', ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || 'Private tmux failed');
};
const h = await startTaskRelay({ users: [['alice', 'demo-password']], machines: ['workbox'] });
const { installFeishuFixtures } = await import('./feishu-fixtures.mts');
await installFeishuFixtures(h.relay, project);
h.owners.setOwner('workbox', 'notes', 'alice');
tmux(['new-session', '-d', '-s', 'notes', '-c', project, '/bin/cat']);
tmux(['set-option', '-g', 'status', 'off']);
const { PtyManager } = require('../../../lib/pty-manager.js');
const { WsClient } = require('../../../lib/ws-client.js');
const pty = new PtyManager();
const daemon = new WsClient({ url: `ws://127.0.0.1:${h.port}/ws`, machineToken: h.tokens.workbox, machineId: 'workbox', ptyManager: pty });
// Registering a real daemon refreshes sync state; install the screenshot scenarios
// once registration is complete, before any browser joins.
daemon.connect();
await waitFor(() => h.relay.machines.get('workbox')?.sessionsKnown, 'real daemon registered');
h.relay.feishu!.close(); await installFeishuFixtures(h.relay, project);
fs.writeFileSync(path.join(demo, 'state.json'), JSON.stringify({ port: h.port, token: h.jwts.alice, project }), { mode: 0o600 });
console.log(`READY ${demo}`);
let stopping = false;
async function shutdown() {
  if (stopping) return; stopping = true;
  daemon.disconnect(); pty.destroyAll(); tmux(['kill-server']); await h.stop(); fs.rmSync(demo, { recursive: true, force: true });
}
process.on('SIGTERM', () => { void shutdown().then(() => process.exit(0)); });
process.on('SIGINT', () => { void shutdown().then(() => process.exit(0)); });
