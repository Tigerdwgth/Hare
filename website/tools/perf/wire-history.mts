// Compare production desktop and /m in two real Chrome tabs. WIRE_ROOT selects
// the built checkout. Each machine's hook_event fences its preceding history.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const target = createRequire(path.resolve(process.env.WIRE_ROOT || '.', 'package.json'));
if (!process.argv.includes('--trial')) {
  const compare = process.argv.indexOf('--compare');
  const run = (root: string) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--trial'], {
    env: { ...process.env, WIRE_ROOT: root }, stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8',
  }));
  const current = [], baseline = [];
  for (let i = 0; i < 3; i++) {
    if (compare !== -1) baseline.push(run(process.argv[compare + 1]));
    current.push(run(process.env.WIRE_ROOT || '.'));
  }
  const median = (runs, device) => runs.map(r => r[device].wireBytes).sort((a, b) => a - b)[1];
  console.log(JSON.stringify({ baseline, current }, null, 2));
  if (process.argv.includes('--check')) {
    for (const result of current) {
      assert.equal(result.hiddenDesktop.historyRows, 0);
      assert.equal(result.mobile.historyRows, 0);
    }
    assert.ok(median(current, 'hiddenDesktop') <= 155.25, 'hidden desktop bytes');
    assert.ok(median(current, 'mobile') <= 116.15, 'mobile bytes');
  }
  process.exit(0);
}
console.log = console.error;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-history-'));
process.env.HOME = home;
const { startTaskRelay, waitFor, S } = target('./packages/server/tests/helpers/task-relay.js');
const { launch } = require('../demo-screenshots/cdp.js');
const machines = ['workbox', 'laptop-a', 'gpubox1', 'workbox-2', 'laptop-a-2', 'gpubox2'];
const h = await startTaskRelay({ users: [['alice', randomUUID(), 'admin']], machines });
try {
  const peers = [];
  let revision = 0;
  function history(i: number) {
    return Array.from({ length: i < 2 ? 334 : 333 }, (_, j) => ({
      sessionId: `item-${j}`, cwd: '/work/demo', timestamp: new Date(1700000000000 + j).toISOString(),
      summary: `Review entry ${j}, revision ${revision}`, filePath: `/work/demo/${j}.jsonl`, gitBranch: 'main',
    }));
  }
  for (const [i, mid] of machines.entries()) {
    const peer = await h.machine(mid, Array.from({length: 50}, (_, j) => S(`work-${j}`)));
    peers.push(peer);
    peer.on('message', (data: Buffer) => {
      if (JSON.parse(data.toString()).type === 'scan_history') {
        peer.send(JSON.stringify({ type: 'session_history', sessions: history(i) }));
      }
    });
  }
  const chrome = await launch();
  try {
    async function open(mobile: boolean) {
      const page = await chrome.newPage({ mobile, width: mobile ? 420 : 1440 });
      const frames: any[] = [];
      page.onEvent((method: string, params: any) => {
        if (method === 'Network.webSocketFrameReceived' && params.response.opcode === 1) {
          frames.push(JSON.parse(params.response.payloadData));
        }
      });
      await page.s('Page.addScriptToEvaluateOnNewDocument', {source: `localStorage.setItem('token',${JSON.stringify(h.jwts.alice)})`});
      await page.goto(`http://127.0.0.1:${h.port}/${mobile ? 'm' : ''}`);
      await waitFor(() => frames.some(m => m.type === 'whoami'), 'authenticated Chrome tab');
      return { page, frames };
    }
    const desktop = await open(false);
    await waitFor(() => desktop.frames.filter(m => m.type === 'session_history').length >= 6, 'initial desktop history');
    const mobile = await open(true);
    await mobile.page.s('Page.bringToFront');
    assert.equal(await desktop.page.evaluate('document.visibilityState'), 'hidden');
    const browsers = [...h.relay.browsers.values()];
    const offsets = [desktop.frames.length, mobile.frames.length];
    const before = browsers.map(b => b.ws._socket.bytesWritten);
    revision++;
    for (const [i, peer] of peers.entries()) {
      peer.send(JSON.stringify({type: 'session_history', sessions: history(i)}));
      peer.send(JSON.stringify({type: 'hook_event', sessionId: 'work-0', hookEvent: 'Stop', marker: 'history-fence'}));
    }
    const results = [];
    for (const [i, tab] of [desktop, mobile].entries()) {
      await waitFor(() => tab.frames.slice(offsets[i]).filter(m => m.marker === 'history-fence').length === 6, 'six hook events');
      const historyFrames = tab.frames.slice(offsets[i]).filter(m => m.type === 'session_history');
      results.push({wireBytes: browsers[i].ws._socket.bytesWritten - before[i], historyFrames: historyFrames.length,
        historyRows: historyFrames.reduce((n, m) => n + m.sessions.length, 0)});
    }
    await desktop.page.s('Page.bringToFront');
    const latest = new Map<string, number>();
    await waitFor(() => {
      for (const frame of desktop.frames.slice(offsets[0])) {
        if (frame.type === 'session_history' && frame.sessions[0].summary.endsWith('revision 1')) {
          latest.set(frame.machineId, frame.sessions.length);
        }
      }
      return latest.size === machines.length;
    }, 'visible page catches up');
    assert.equal(await desktop.page.evaluate('document.visibilityState'), 'visible');
    const visibleHistoryRows = [...latest.values()].reduce((n, count) => n + count, 0);
    assert.equal(visibleHistoryRows, 2000);
    process.stdout.write(JSON.stringify({hiddenDesktop: results[0], mobile: results[1], visibleHistoryRows}) + '\n');
  } finally {
    await chrome.close();
  }
} finally {
  await h.stop();
  fs.rmSync(home, {recursive: true, force: true});
}
