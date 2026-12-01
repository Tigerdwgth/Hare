import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const machineIds = ['workbox', 'laptop-a', 'gpubox1', 'workbox-2', 'laptop-a-2', 'gpubox1-2'];
export const activeCount = (machine: number) => machine < 4 ? 7 : 6;
export const sessionName = (machine: number, row: number) => `demo-${String(machine * 50 + row).padStart(3, '0')}`;
export const historyName = (machine: number, row: number) => `history-${machine}-${row}`;
export const historyCount = (machine: number) => machine < 2 ? 334 : 333;
export function sessions(machine: number) {
  return Array.from({ length: 50 }, (_, i) => ({
    sessionId: sessionName(machine, i), cwd: `/home/alice/demo/${sessionName(machine, i)}`,
    tool: 'claude', agent: 'claude', phase: 'idle', isRunning: false,
    mtime: 1800000000000 - machine * 50 - i, tmuxSession: sessionName(machine, i),
  }));
}

// Keep relay resource counters separate from the browser driver, demo peers and CDP.
async function serve() {
  const fromRoot = createRequire(resolve(process.env.WIRE_ROOT!, 'package.json'));
  const { startTaskRelay } = fromRoot('./packages/server/tests/helpers/task-relay.js');
  const h = await startTaskRelay({ users: [['alice', randomUUID(), 'admin']], machines: machineIds });
  if (process.env.WIRE_NO_COMPRESSION === '1') {
    h.server.prependListener('upgrade', req => { delete req.headers['sec-websocket-extensions']; });
  }
  const folders = fromRoot('./packages/server/session-folders.mts');
  folders.init(h.dataDir);
  for (let i = 0; i < 80; i++) folders.createFolder('alice', `Demo ${i + 1}`, null);
  h.owners.setOwners(machineIds.flatMap((machineId, m) => [
    ...sessions(m).map(s => s.sessionId),
    ...Array.from({ length: historyCount(m) }, (_, i) => historyName(m, i)),
  ].map(id => ({ machineId, id, owner: 'alice' }))));

  process.on('message', async (request: string) => {
    const browsers = [...h.relay.browsers.values()];
    if (request === 'disconnect') browsers[0].ws.terminate();
    if (request === 'sample') {
      const machines = [...h.relay.machines.values()];
      const sum = (sockets, key: string) => sockets.reduce((total, peer) => total + peer.ws._socket[key], 0);
      const cpu = process.cpuUsage();
      process.send!({
        browser: sum(browsers, 'bytesWritten'), machine: sum(machines, 'bytesWritten'),
        upstream: sum(machines, 'bytesRead'), cpuUs: cpu.user + cpu.system, rss: process.memoryUsage.rss(),
        browserExtensions: browsers.map(b => b.ws.extensions), machineExtensions: machines.map(m => m.ws.extensions),
        rows: h.relay.getAllSessions().length,
      });
    }
    if (request === 'stop') {
      await h.stop();
      process.disconnect();
    }
  });
  process.send!({ port: h.port, token: h.jwts.alice, tokens: h.tokens });
}
if (process.argv.includes('--serve')) serve().catch(e => { console.error(e); process.exit(1); });
