// A fresh process per build keeps the production relay's on-disk stores independent.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import harness from '../../../packages/server/tests/helpers/task-relay.js';
import * as folders from '../../../packages/server/session-folders.mts';
import cdp from '../demo-screenshots/cdp.js';

const require = createRequire(import.meta.url);
const machines = ['workbox', 'laptop-a', 'gpubox1', 'workbox-b', 'laptop-b', 'gpubox2'];
const username = 'alice';
type Relay = Awaited<ReturnType<typeof harness.startTaskRelay>>;
type Peer = Awaited<ReturnType<Relay['machine']>>;

function makeSessions() {
  return Array.from({ length: 300 }, (_, i) => {
    const machineId = machines[i % machines.length];
    const sessionId = 'demo-' + String(i + 1).padStart(3, '0');
    const tool = ['claude', 'codex', 'opencode'][i % 3];
    return {
      machineId, sessionId, tmuxName: sessionId, cwd: '/home/alice/projects/' + sessionId,
      agent: tool, tool, phase: i < 40 ? 'running' : 'idle', isRunning: i < 40,
      mtime: 1_800_000_000_000 - i * 1000,
    };
  });
}

async function createPeers(h: Relay) {
  folders.init(h.dataDir);
  await require('../../../packages/server/session-pins.js').init();
  await require('../../../packages/server/notify-store.js').init();
  const sessions = makeSessions();
  const active = sessions.slice(0, 40);
  const history = Array.from({ length: 2000 }, (_, i) => ({
    machineId: machines[i % machines.length], sessionId: 'history-' + i, tool: 'claude',
    cwd: '/home/alice/projects/demo', timestamp: new Date(1_800_000_000_000 - i * 60_000).toISOString(),
    summary: 'Demo conversation ' + (i + 1),
  }));
  h.owners.setOwners([...sessions, ...history].map(s => ({ machineId: s.machineId, id: s.sessionId, owner: username })));
  const ids: string[] = [];
  for (let i = 0; i < 80; i++) {
    const folder = folders.createFolder(username, 'Project ' + (i + 1), i < 20 ? null : ids[i % 20]);
    assert(folder);
    ids.push(folder.id);
  }
  for (let i = active.length; i < sessions.length; i++) {
    const s = sessions[i];
    folders.assignSession(username, s.machineId, s.sessionId, ids[i % ids.length]);
  }
  const peers = new Map<string, Peer>();
  const lists = machines.map(id => sessions.filter(s => s.machineId === id));
  function snapshot(machineIndex: number) {
    const peer = peers.get(machines[machineIndex])!;
    peer.send(JSON.stringify({ type: 'active_sessions', sessions: lists[machineIndex] }));
  }
  for (const [i, machineId] of machines.entries()) {
    const peer = await h.machine(machineId, lists[i]);
    peers.set(machineId, peer);
    const archive = history.filter(s => s.machineId === machineId);
    peer.on('message', bytes => {
      const msg = JSON.parse(String(bytes));
      switch (msg.type) {
        case 'scan_active':
          snapshot(i);
          break;
        case 'scan_history':
          peer.send(JSON.stringify({ type: 'session_history', sessions: archive }));
          break;
        case 'pty_open':
          peer.send(JSON.stringify({ type: 'pty_data', sessionId: msg.sessionId, browserId: msg.browserId,
            data: Buffer.from('ready ' + msg.sessionId + '\r\n').toString('base64') }));
          break;
        case 'pty_input':
          peer.send(JSON.stringify({ type: 'pty_data', sessionId: msg.sessionId, data: msg.data }));
          break;
        case 'msg_deliver':
          peer.receipt('msg_delivered', msg.messageId, { via: 'tmux' });
          break;
      }
    });
  }
  async function call(i: number, type: string, body: object) {
    const s = sessions[i];
    const reply = await peers.get(s.machineId)!.call(s.sessionId, type, body);
    assert(!reply.error, JSON.stringify(reply.error));
    return reply.result;
  }
  function message(to = 0, from = 1) {
    const { sessionId, machineId } = sessions[to];
    return call(from, 'agent_send', { to: [{ sessionId, machineId }], text: 'Demo progress update' });
  }
  for (let i = 0; i < 30; i++) {
    await call(i + 40, 'agent_task_create', { title: 'Demo task ' + (i + 1) });
    await message(i + 70, i + 40);
  }
  let tick = 0;
  function stream(ticks = 1) {
    for (let i = 0; i < ticks; i++) {
      tick++;
      for (const s of active) {
        const line = s.sessionId + '  processing sample  tick-' + tick + '\r\n';
        peers.get(s.machineId)!.send(JSON.stringify({ type: 'pty_data', sessionId: s.sessionId, data: Buffer.from(line).toString('base64') }));
      }
    }
    return 'tick-' + tick;
  }
  return {
    sessions, active, snapshot, stream, message: () => message(),
    async unchangedSnapshot() {
      // The relay can suppress identical snapshots. Both TCP connections have to
      // drain before the probe inspects the browser's next committed frame.
      const peer = peers.get(machines[0])!;
      const received = once(peer, 'pong');
      snapshot(0);
      peer.ping();
      await received;
      for (const browser of h.relay.browsers.values()) {
        const delivered = once(browser.ws, 'pong');
        browser.ws.ping();
        await delivered;
      }
    },
    setRunning(running: boolean) {
      sessions[0].isRunning = running;
      sessions[0].phase = running ? 'running' : 'idle';
      snapshot(0);
    },
    async ask() {
      const { question } = await call(0, 'agent_ask', { question: 'Continue demo?', options: ['Continue', 'Pause'] });
      return question.id as string;
    },
    untilWatching(count: number) {
      return harness.waitFor(() => [...h.relay.browsers.values()].some(b => b.watching.size === count), count + ' open terminals', 30_000);
    },
  };
}

export async function createRuntimeEnv(dist: string) {
  const root = path.resolve(dist);
  fs.accessSync(path.join(root, 'index.html'));
  const h = await harness.startTaskRelay({ users: [[username, randomUUID(), 'admin']], machines });
  const cleanups: (() => Promise<void>)[] = [() => h.stop()];
  const close = async () => { for (const dispose of cleanups.reverse()) await dispose(); };
  try {
    const peers = await createPeers(h);
    // Mount the selected production build ahead of the production API. Attach the *same*
    // relay to this origin, so the dashboard and its WebSocket need no proxy or test URL.
    const express = require('../../../packages/server/node_modules/express');
    const app = express();
    app.use(require('../../../packages/server/static-assets.js').createStaticHandler(root));
    app.use(require('../../../packages/server/index.js').app);
    const server = http.createServer(app);
    h.relay.attachToHttpServer(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    cleanups.push(() => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve())));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const browser = await cdp.launch();
    cleanups.push(() => browser.close());
    async function openPage(initScript?: string) {
      const page = await browser.newPage({ width: 1440, height: 900, scale: 1, isolated: true });
      const bootstrap = await page.s('Page.addScriptToEvaluateOnNewDocument', {
        source: 'localStorage.setItem("token",' + JSON.stringify(h.jwts[username]) + ');' +
          'localStorage.setItem("hare:locale","zh-CN"); localStorage.setItem("theme","dark")',
      });
      if (initScript) await page.s('Page.addScriptToEvaluateOnNewDocument', { source: initScript });
      await page.goto(base, 0);
      await page.s('Page.removeScriptToEvaluateOnNewDocument', { identifier: bootstrap.identifier });
      await page.evaluate(`new Promise((resolve, reject) => {
        const deadline = performance.now() + 30000;
        function ready() {
          if (document.querySelectorAll('.sess-item').length === 300 && document.querySelectorAll('.folder-row').length === 80
              && document.querySelector('.tab-btn[aria-label$=" 2000"]')) resolve(true);
          else if (performance.now() >= deadline) reject(new Error('Heavy dashboard did not load: ' + document.body.innerText.slice(0, 350)));
          else requestAnimationFrame(ready);
        }
        ready();
      })`);
      return page;
    }
    return { ...peers, openPage, close };
  } catch (error) {
    await close();
    throw error;
  }
}
