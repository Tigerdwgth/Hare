// Production HTTP + WebSocket relay and the same machine protocol peers used by the
// screenshot demos. Each variant has a separate module cache, database and HOME.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type * as Harness from '../../../packages/server/tests/helpers/task-relay.js';

const username = 'alice';
const probe = { sessionId: 'load-probe', sessionName: 'load-probe', machineId: 'workbox' };
const machineIds = ['workbox', 'laptop-a', 'gpubox1', 'workbox-2', 'laptop-b', 'gpubox2'];
const sessionCount = 300;
const historyCount = 2_000;
const folderCount = 80;
const outputCount = 40;
type Options = { repoRoot: string; distDir: string };
type Phase = 'idle' | 'running';
type Action = { type: 'phase'; phase: Phase } | { type: 'question'; open: boolean } | { type: 'close' };

function serverDirectory({ repoRoot, distDir }: Options, home: string) {
  const original = path.join(repoRoot, 'packages/server');
  const defaultDist = path.join(original, 'frontend/dist');
  if (fs.existsSync(defaultDist) && fs.realpathSync(distDir) === fs.realpathSync(defaultDist)) return original;

  // index.js resolves its dist relative to __dirname. Stage that revision's server
  // alongside the requested build so even /m and SPA fallbacks use the real routes.
  const staged = path.join(home, 'packages/server');
  fs.cpSync(original, staged, { recursive: true, filter: file =>
    file !== path.join(original, 'frontend') && file !== path.join(original, 'node_modules') });
  fs.mkdirSync(path.join(staged, 'frontend'));
  fs.symlinkSync(distDir, path.join(staged, 'frontend/dist'), 'dir');
  fs.symlinkSync(path.join(original, 'node_modules'), path.join(staged, 'node_modules'), 'dir');
  fs.symlinkSync(path.join(repoRoot, 'lib'), path.join(home, 'lib'), 'dir');
  return staged;
}

function sessionId(i: number) {
  return i === 0 ? probe.sessionId : `session-${String(i).padStart(3, '0')}`;
}

function makeHistory(machineIndex: number, now: number) {
  const history = [];
  for (let i = machineIndex; i < historyCount; i += machineIds.length) {
    const id = `history-${String(i).padStart(4, '0')}`;
    history.push({ sessionId: id, cwd: `/home/alice/project-${i % folderCount}`,
      timestamp: new Date(now - (i + 1) * 60_000).toISOString(), tool: 'claude',
      gitBranch: 'main', summary: `Review project changes, run ${i}`, filePath: `/home/alice/history/${id}.jsonl` });
  }
  return history;
}

async function runRelay(options: Options, home: string) {
  const load = createRequire(path.join(serverDirectory(options, home), 'package.json'));
  const { startTaskRelay, S, waitFor }: typeof Harness = load('./tests/helpers/task-relay.js');
  const h = await startTaskRelay({ users: [[username, randomUUID(), 'admin']], machines: machineIds });
  await load('./auth.js').updateProfile(username, { language: 'zh-CN' });
  const folders: typeof import('../../../packages/server/session-folders.mts') = load('./session-folders.mts');
  folders.init(h.dataDir);
  const folderIds = Array.from({ length: folderCount }, (_, i) => {
    const folder = folders.createFolder(username, `Project ${String(i + 1).padStart(2, '0')}`);
    assert.ok(folder);
    return folder.id;
  });
  const pins = load('./session-pins.js');
  await pins.init();
  pins.pin(username, probe.machineId, probe.sessionId);
  const now = Date.now();
  const peers = await Promise.all(machineIds.map(async (id, machineIndex) => {
    const history = makeHistory(machineIndex, now);
    const sessions = Array.from({ length: sessionCount / machineIds.length }, (_, j) => {
      const i = j * machineIds.length + machineIndex;
      const sid = sessionId(i);
      const isRunning = i > 0 && i <= outputCount;
      if (i > 0) assert.ok(folders.assignSession(username, id, sid, folderIds[i % folderCount]));
      return S(sid, { cwd: `/home/alice/project-${i % folderCount}`, mtime: now - i * 1000,
        tool: i % 2 === 0 ? 'claude' : 'codex', agent: i % 2 === 0 ? 'claude' : 'codex',
        isRunning, phase: isRunning ? 'running' : 'idle' }) as ReturnType<typeof S> & { isRunning: boolean };
    });
    h.owners.setOwners([...sessions, ...history].map(s => ({ machineId: id, id: s.sessionId, owner: username })));
    const ws = await h.machine(id, sessions, { capabilities: ['messaging/1', 'msg-push/1', 'tasks/1', 'stats/1'] });
    ws.on('message', raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'scan_active') ws.send(JSON.stringify({ type: 'active_sessions', sessions }));
      if (msg.type === 'scan_history') ws.send(JSON.stringify({ type: 'session_history', sessions: history }));
      if (msg.type === 'pty_open') ws.send(JSON.stringify({ type: 'pty_data', sessionId: msg.sessionId,
        data: Buffer.from(`Hare demo: ${msg.sessionId}\r\n`).toString('base64') }));
      if (msg.type === 'msg_deliver') ws.receipt('msg_delivered', msg.messageId, { sessionId: msg.sessionId, via: 'tmux' });
    });
    return { ws, sessions, outputs: sessions.filter(s => s.isRunning) };
  }));

  // A session-list page does not subscribe to terminal streams. The relay still
  // processes every frame, and sends output when a browser opens one of these tabs.
  let tick = 0;
  const outputs = peers.flatMap(p => p.outputs.map(s => ({ ws: p.ws, id: s.sessionId })));
  assert.equal(outputs.length, outputCount);
  const stream = setInterval(() => {
    const data = Buffer.from(`Build step ${++tick} complete\r\n`).toString('base64');
    for (const { ws, id } of outputs) ws.send(JSON.stringify({ type: 'pty_data', sessionId: id, data }));
  }, 250);

  const control = await h.browser(username);
  const { ws, sessions } = peers[0];
  let questionId = '';
  const events = parentPort!;
  events.postMessage({ origin: `http://127.0.0.1:${h.port}`, token: h.jwts[username] });
  events.on('message', async (action: Action) => {
    if (action.type === 'close') {
      clearInterval(stream);
      h.relay.closeAll();
      await h.stop();
      events.postMessage(null);
      events.close();
      return;
    }
    let sentAt: number;
    if (action.type === 'phase') {
      const running = action.phase === 'running';
      sessions[0].isRunning = running;
      sessions[0].phase = action.phase;
      const frame = JSON.stringify({ type: 'hook_event', sessionId: probe.sessionId, tmuxSession: probe.sessionId,
        hookEvent: running ? 'UserPromptSubmit' : 'Stop', hookState: running ? 'running' : 'done' });
      sentAt = performance.timeOrigin + performance.now();
      ws.send(frame);
    } else if (action.open) {
      const requestId = randomUUID();
      const frame = JSON.stringify({ type: 'agent_ask', requestId, fromSessionId: probe.sessionId, question: 'Continue?' });
      sentAt = performance.timeOrigin + performance.now();
      ws.send(frame);
      const result = await waitFor(() => ws.msgs.find(m => m.type === 'agent_result' && m.requestId === requestId), 'agent_ask');
      assert.equal(result.error, undefined);
      questionId = result.result.question.id;
    } else {
      assert.ok(questionId, 'probe must have an open question');
      const requestId = randomUUID();
      const frame = JSON.stringify({ type: 'answer_session_question', requestId, machineId: probe.machineId,
        sessionId: probe.sessionId, questionId, text: 'Continue' });
      sentAt = performance.timeOrigin + performance.now();
      control.send(frame);
      const result = await waitFor(() => control.msgs.find(m => m.type === 'session_question_result' && m.requestId === requestId), 'answer');
      assert.equal(result.error, undefined);
      questionId = '';
    }
    control.msgs.length = 0;
    events.postMessage(sentAt);
  });
}

if (!isMainThread) await runRelay(workerData.options, workerData.home);

export async function startLoadFixture(options: Options) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-load-'));
  const worker = new Worker(new URL(import.meta.url), { workerData: { home, options }, stdout: true, execArgv: [],
    env: { HOME: home, HARE_HOME: path.join(home, '.hare'), TMPDIR: home, PATH: process.env.PATH! } });
  worker.stdout.resume(); // Reserve the benchmark's stdout for JSON.
  let failure: Error | undefined;
  worker.on('error', error => { failure = error; });
  const dispose = async () => {
    await worker.terminate();
    fs.rmSync(home, { recursive: true, force: true });
  };
  let pending: Promise<number | void> = Promise.resolve();
  const command = (action: Action) => {
    const next = pending.then(async () => {
      if (failure) throw failure;
      const reply = once(worker, 'message');
      worker.postMessage(action);
      const [value] = await reply;
      return value as number;
    });
    pending = next;
    return next;
  };
  try {
    const [{ origin, token }] = await once(worker, 'message');
    return { origin: origin as string, token: token as string, username, probe,
      setPhase: (phase: Phase) => command({ type: 'phase', phase }),
      setQuestion: (open: boolean) => command({ type: 'question', open }),
      close: async () => { try { await command({ type: 'close' }); } finally { await dispose(); } },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
