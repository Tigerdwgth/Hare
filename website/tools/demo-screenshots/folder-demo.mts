// Isolated folder demo: production relay, three machine protocol peers, real browser UI.
// No terminal programs, user configuration or running services are touched.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import harness from '../../../packages/server/tests/helpers/task-relay.js';
import * as folders from '../../../packages/server/session-folders.mts';
const require = createRequire(import.meta.url);
const { createServer } = require('../../../packages/server/frontend/node_modules/vite');
const { startTaskRelay, S, waitFor } = harness;
const CAPS = ['messaging/1', 'migrate/1'];
const CONVERSATION = '11111111-2222-3333-4444-555555555555';
async function main() {
  const h = await startTaskRelay({ users: [['alice', 'demo-pass', 'admin'], ['bob', 'demo-pass']], machines: ['workbox', 'laptop-a', 'gpubox1'] });
  folders.init(h.dataDir);
  const project = folders.createFolder('alice', 'Project', null)!;
  const child = folders.createFolder('alice', 'Training', project.id)!;
  const deep = folders.createFolder('alice', 'Results', child.id)!;
  const other = folders.createFolder('alice', 'Notes', null)!;
  const opens: { machineId: string; sessionId: string }[] = [];
  const peers = new Map<string, Awaited<ReturnType<typeof h.machine>>>();
  const lists = new Map<string, ReturnType<typeof S>[]>();
  for (const mid of ['workbox', 'laptop-a', 'gpubox1']) {
    const list = [S('main', { cwd: `/home/alice/${mid}/project`, conversationId: mid === 'workbox' ? CONVERSATION : undefined }), S('notes', { cwd: `/home/alice/${mid}/notes` })];
    if (mid === 'workbox') list.push(S('shared', { cwd: '/home/bob/project' }), S('unowned', { cwd: '/tmp/demo' }));
    lists.set(mid, list.map(s => ({ ...s, mtime: Date.now() })));
    h.owners.setOwner(mid, 'main', 'alice'); h.owners.setOwner(mid, 'notes', 'alice');
    h.machineTokens.setDefaultOwner(mid, 'alice');
    folders.assignSession('alice', mid, 'main', project.id);
  }
  h.owners.setOwner('workbox', 'shared', 'bob'); h.owners.addShare('workbox', 'shared', 'alice');
  async function connect(mid: string) {
    const peer = await h.machine(mid, lists.get(mid)!, { capabilities: CAPS });
    peer.send(JSON.stringify({ type: 'register', defaultWorkDir: '/home/alice', capabilities: CAPS }));
    const report = () => peer.send(JSON.stringify({ type: 'active_sessions', sessions: lists.get(mid) }));
    peer.on('message', raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'scan_active') report();
      if (msg.type === 'pty_open') opens.push({ machineId: mid, sessionId: msg.sessionId });
      if (msg.type === 'pty_open' && !lists.get(mid)!.some(s => s.sessionId === msg.sessionId)) {
        lists.get(mid)!.push(S(msg.sessionId, { cwd: msg.cwd, mtime: Date.now(), tool: msg.command[0] })); report();
      }
      if (msg.type === 'list_dir') peer.send(JSON.stringify({ type: 'dir_entries', requestId: msg.requestId, path: msg.path, entries: [] }));
      if (msg.type !== 'migrate_step') return;
      let result: object;
      switch (msg.step) {
        case 'prepare': result = { cwd: '/home/alice/workbox/project', files: [], totalBytes: 0, agentVersion: '2.1.0', launchArgs: [], tmuxName: 'migrated-main', repo: { root: '/home/alice/workbox/project', relCwd: '.', origin: 'https://relay.example.com/demo.git', branch: 'main', head: 'demo-head', unpushed: 0, dirty: 0, untracked: 0, skipped: [] }, warnings: [], blockers: [] }; break;
        case 'probe': result = { blockers: [], warnings: [], targetCwd: '/home/alice/gpubox1/project', agentVersion: '2.1.0', git: { mode: 'worktree', targetRepo: '/home/alice/gpubox1/project', branch: 'main', worktree: '/home/alice/gpubox1/project' } }; break;
        case 'freeze': result = { mode: 'shell' }; break;
        case 'pack': result = { manifest: [], totalBytes: 0 }; break;
        case 'receive': result = { bytes: 0 }; break;
        case 'apply': result = { targetCwd: '/home/alice/gpubox1/project', warnings: [] }; break;
        case 'start':
          lists.get(mid)!.push(S('migrated-main', { cwd: '/home/alice/gpubox1/project', conversationId: CONVERSATION, mtime: Date.now() })); report();
          result = { sessionId: 'migrated-main', targetCwd: '/home/alice/gpubox1/project', command: '/bin/sh' }; break;
        case 'finish': lists.set(mid, lists.get(mid)!.filter(s => s.sessionId !== 'main')); report(); result = { pending: [] }; break;
        default: throw new Error(`Unexpected demo migration step ${msg.step}`);
      }
      peer.send(JSON.stringify({ type: 'migrate_result', migrationId: msg.migrationId, step: msg.step, ok: true, result }));
    });
    peers.set(mid, peer);
  }
  for (const mid of lists.keys()) await connect(mid);
  const pins = require('../../../packages/server/session-pins.js');
  await pins.init(); pins.pin('alice', 'workbox', 'notes');
  const control = await h.browser('alice');
  const vite = await createServer({
    root: fs.realpathSync(process.argv[2] || path.resolve('packages/server/frontend')),
    plugins: [{ name: 'folder-demo-pages', configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url === '/m') req.url = '/mobile.html';
        if (!req.url.startsWith('/demo/')) return next();
        try {
          if (req.url === '/demo/offline') { peers.get('gpubox1')!.close(); await waitFor(() => !h.relay.machines.has('gpubox1'), 'offline'); }
          else if (req.url === '/demo/online') await connect('gpubox1');
          else if (req.url === '/demo/migrate') {
            const planned = await control.req('migrate_plan', { machineId: 'workbox', sessionId: 'main', to: 'gpubox1' }, ['migration', 'migration_error']);
            if (planned.type === 'migration_error') throw new Error(JSON.stringify(planned));
            const id = planned.migration.id;
            await waitFor(() => ['planned', 'blocked'].includes(h.relay._migrations.records.get(id).state), 'planned');
            await control.req('migrate_confirm', { migrationId: id }, ['migration', 'migration_error']);
            await waitFor(() => h.relay._migrations.records.get(id).state === 'done', 'done');
          }
          res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ opens, folders: folders.listFolders('alice'), sessions: h.relay.getAllSessions().map(s => ({ ...s, folderId: folders.folderOf('alice', s.machineId, s.sessionId), folderOrder: typeof folders.orderOf === 'function' ? folders.orderOf('alice', s.machineId, s.sessionId) : null })) }));
        } catch (error) { res.statusCode = 500; res.end(String(error)); }
      });
    } }],
    server: { host: '127.0.0.1', port: 0, proxy: { '/api': `http://127.0.0.1:${h.port}`, '/ws': { target: `ws://127.0.0.1:${h.port}`, ws: true } } },
  });
  await vite.listen();
  fs.writeFileSync('/tmp/hare-folder-demo.json', JSON.stringify({ pid: process.pid, port: vite.httpServer.address().port, token: h.jwts.alice, project, child, deep, other, dataDir: h.dataDir }), { mode: 0o600 });
  console.log('Folder demo ready');
  process.on('SIGTERM', async () => { await vite.close(); await h.stop(); process.exit(0); });
}
main().catch(error => { console.error(error); process.exit(1); });
