// CHROME_PATH=<chrome> npm run perf:wire [-- --compare <built baseline checkout>]
// Both checkouts must have npm run build output in packages/server/frontend/dist.
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { machineIds, sessions, activeCount, historyName, historyCount } from './wire-fixture.mts';

const require = createRequire(import.meta.url);
const WS = require('ws');
const { launch } = require('../demo-screenshots/cdp.js');
const root = process.env.WIRE_ROOT || path.resolve(import.meta.dirname, '../../..');
const ticks = 120;
const interval = 100;
const percentile = (xs: number[], p: number) => xs.toSorted((a, b) => a - b)[Math.ceil(xs.length * p) - 1];
const epoch = () => performance.timeOrigin + performance.now();
const round = (n: number) => Math.round(n * 100) / 100;
async function until(predicate, description: string) {
  const deadline = performance.now() + 15000;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  throw Error(`Did not observe ${description}`);
}

async function machine(url: string, token: string, m: number) {
  const id = machineIds[m];
  const rows = sessions(m);
  const ws = new WS(url, { headers: { 'x-machine-token': token, 'x-machine-id': id } });
  const send = (msg) => ws.send(JSON.stringify(msg));
  // The baseline checkout predates the production encoder and advertises no delta capability.
  const encoderPath = path.join(root, 'lib/session-delta.mts');
  const encoder = fs.existsSync(encoderPath) ? new (require(encoderPath).SessionListSender)() : null;
  let canDelta = false;
  const report = (force: boolean) => {
    const msg = encoder ? encoder.update(rows, canDelta, force) : { type: 'active_sessions', sessions: rows };
    if (msg) send(msg);
  };
  const history = Array.from({ length: historyCount(m) }, (_, i) => ({
    sessionId: historyName(m, i), cwd: `/home/alice/demo/${i % 50}`,
    mtime: 1800000000000 - i * 10000, summary: `Demo run ${i + 1} on ${id}`, tool: 'claude',
  }));
  let historyScan: ReturnType<typeof setTimeout> | undefined;
  let opened = false;
  ws.on('message', raw => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'relay_hello') canDelta = msg.capabilities.includes('session-delta/1');
    if (msg.type === 'scan_active') report(true);
    // The production daemon coalesces simultaneous history requests for 200 ms.
    if (msg.type === 'scan_history' && !historyScan) {
      historyScan = setTimeout(() => {
        historyScan = undefined;
        send({ type: 'session_history', sessions: history });
      }, 200);
    }
    if (msg.type === 'pty_open') opened = true;
    if (msg.type === 'msg_deliver') send({ type: 'msg_delivered', messageId: msg.messageId });
  });
  await once(ws, 'open');
  send({ type: 'register', machineId: id, capabilities: ['messaging/1', 'tasks/1', ...(encoder ? ['session-delta/1'] : [])], defaultWorkDir: '/home/alice' });
  report(true);
  return {
    rows, send, ws, opened: () => opened,
    update(index: number) {
      rows[index].mtime += 1000;
      report(false);
    },
  };
}

// Install observers on rendered nodes. The producer timestamps use the same OS epoch
// as Chrome's performance.timeOrigin. CDP polling never supplies a latency endpoint.
const observeOutput = `(() => {
  const rows = document.querySelector('.xterm-rows');
  window.wireOutput = {};
  new MutationObserver(() => {
    const now = performance.timeOrigin + performance.now();
    for (const match of rows.textContent.matchAll(/step=(\\d+) end/g)) {
      if (!(match[1] in wireOutput)) wireOutput[match[1]] = now;
    }
  }).observe(rows, { subtree: true, childList: true, characterData: true });
})()`;
async function waitChange(page, selector: string, emit) {
  await page.evaluate(`(() => {
    const row = document.querySelector('.sess-name[title="demo-000"]').closest('.sess-item');
    const selector = ${JSON.stringify(selector)};
    if (row.querySelector(selector)) throw Error('stale indicator: ' + selector);
    window.wireChanged = new Promise(resolve => {
      const observer = new MutationObserver(() => {
        if (row.querySelector(selector)) { observer.disconnect(); resolve(performance.timeOrigin + performance.now()); }
      });
      observer.observe(row, { subtree: true, childList: true, attributes: true, characterData: true });
    });
  })()`);
  const start = epoch();
  emit();
  return (await page.evaluate(`Promise.race([wireChanged, new Promise((_, reject) => setTimeout(() => reject(Error('indicator did not arrive')), 12000))])`)) - start;
}

async function run() {
  assert.ok(fs.existsSync(path.join(root, 'packages/server/frontend/dist/index.html')), 'build the production frontend first');
  const fixture = fork(path.join(import.meta.dirname, 'wire-fixture.mts'), ['--serve'], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, WIRE_ROOT: root },
  });
  const exited = once(fixture, 'exit');
  const ready = once(fixture, 'message').then(([state]) => state);
  const peers = [];
  let chrome;
  try {
    const { port, token, tokens } = await Promise.race([ready, exited.then(() => { throw Error('relay exited before startup'); })]);
    const base = `http://127.0.0.1:${port}`;
    for (const [i, id] of machineIds.entries()) peers.push(await machine(`ws://127.0.0.1:${port}/ws`, tokens[id], i));
    const sample = async () => {
      const reply = once(fixture, 'message');
      fixture.send('sample');
      return (await reply)[0];
    };
    await until(async () => (await sample()).rows === 300, '300 sessions at relay');
    chrome = await launch();
    const page = await chrome.newPage({ width: 1440, height: 900, scale: 1 });
    await page.s('Performance.enable');
    let handshake = 0, historySync = 0, requestId = '', frames = 0;
    const history = new Set<string>();
    const trace = { count: 0, layouts: 0 };
    page.onEvent((method, event) => {
      if (method === 'Tracing.dataCollected') {
        trace.count += event.value.length;
        trace.layouts += event.value.filter(item => item.name === 'Layout').length;
      }
      if (method === 'Network.webSocketCreated' && new URL(event.url).pathname === '/ws') {
        requestId = event.requestId; history.clear(); historySync = 0;
      }
      if (event.requestId !== requestId) return;
      if (method === 'Network.webSocketWillSendHandshakeRequest') handshake = event.timestamp;
      if (method !== 'Network.webSocketFrameReceived' || event.response.opcode !== 1) return;
      frames++;
      const msg = JSON.parse(event.response.payloadData);
      if (msg.type === 'session_history' || msg.type === 'session_history_current') {
        history.add(msg.machineId);
        if (!historySync && history.size === machineIds.length) historySync = event.timestamp;
      }
    });
    await page.goto(base + '/favicon-32.png', 0);
    await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(token)}); localStorage.setItem('hare:locale','en'); localStorage.setItem('theme','dark')`);
    await page.goto(base + '/?open=workbox::demo-000', 0);
    const readyDOM = () => page.evaluate(`document.querySelectorAll('.sess-item').length === 300 && !!document.querySelector('[aria-label="History 2000"]') && !!document.querySelector('.xterm-rows') && document.querySelectorAll('.folder-row').length === 80`);
    await until(async () => historySync && peers[0].opened() && await readyDOM(), 'desktop with 300 sessions, 80 folders, 2000 history and a terminal');
    await page.evaluate('document.fonts.ready.then(() => true)');
    await page.evaluate(observeOutput);
    const light: number[] = [], unread: number[] = [];
    const indicators = async (i: number) => {
      const working = i % 2 === 0;
      light.push(await waitChange(page, working ? '[title="working"]' : '[title="done · waiting for you"]', () => {
        peers[0].rows[0].isRunning = working;
        peers[0].send({ type: 'hook_event', hookEvent: working ? 'PreToolUse' : 'Stop', hookState: working ? 'running' : 'done', sessionId: 'demo-000', tmuxSession: 'demo-000' });
      }));
      unread.push(await waitChange(page, `[aria-label="${i + 1} unread message${i === 0 ? '' : 's'}"]`, () => {
        peers[0].send({ type: 'agent_send', requestId: `demo-${i}`, fromSessionId: 'demo-001',
          to: [{ machineId: 'workbox', sessionId: 'demo-000' }], text: `Demo check ${i + 1}`, expectReply: false });
      }));
    };
    await page.s('Tracing.start', { categories: 'devtools.timeline', transferMode: 'ReportEvents' });
    const before = await sample(), started = performance.now(), starts: number[] = [];
    for (let tick = 0; tick < ticks; tick++) {
      await sleep(Math.max(0, started + tick * interval - performance.now()));
      for (const [m, peer] of peers.entries()) {
        if (tick % 25 === 0) peer.update(1 + tick / 25);
        for (let row = 0; row < activeCount(m); row++) {
          if (m === 0 && row === 0) starts.push(epoch());
          const sessionId = peer.rows[row].sessionId;
          const data = Buffer.from(`\x1b[32mPASS\x1b[0m ${sessionId} step=${tick} end\r\n`).toString('base64');
          peer.send({ type: 'pty_data', sessionId, data });
        }
      }
      // Exercise both the state indicator and unread message counter during output.
      if (tick % 20 === 10) await indicators((tick - 10) / 20);
    }
    await until(() => page.evaluate(`Object.keys(wireOutput).length === ${ticks}`), 'all terminal markers painted');
    const after = await sample();
    const elapsed = performance.now() - started;
    const painted = await page.evaluate('wireOutput');
    const pty = starts.map((sent, i) => painted[i] - sent);
    await page.s('Tracing.end');
    await until(() => trace.count > 0, 'Chrome trace');
    const dom = await page.s('Memory.getDOMCounters');
    const browserMetrics = await page.s('Performance.getMetrics');
    if (process.env.WIRE_SHOT) {
      await page.evaluate(`document.querySelector('.sess-name[title="demo-000"]').scrollIntoView({ block: 'center' })`);
      await page.shot(path.resolve(process.env.WIRE_SHOT));
    }
    const oldRequest = requestId;
    fixture.send('disconnect');
    await until(() => requestId !== oldRequest && historySync > 0, 'real reconnect and all six history results');
    await until(readyDOM, 'synchronized dashboard');
    const reconnected = await sample();
    assert.equal(page.logs.filter(e => e.type === 'exception').length, 0);
    assert.equal(reconnected.browserExtensions.length, 1);
    const perMinute = (value: number) => Math.round(value * 60000 / elapsed);
    return {
      metrics: {
        browserBytesPerMinute: perMinute(after.browser - before.browser),
        machineBytesPerMinute: perMinute(after.machine - before.machine),
        machineUploadBytesPerMinute: perMinute(after.upstream - before.upstream),
        ptyP50Ms: round(percentile(pty, .5)), ptyP95Ms: round(percentile(pty, .95)),
        statusLightMs: round(percentile(light, .5)), unreadBadgeMs: round(percentile(unread, .5)),
        reconnectBytes: reconnected.browser, reconnectMs: round((historySync - handshake) * 1000),
        relayCpuPercent: round((after.cpuUs - before.cpuUs) / elapsed / 10),
        relayRssMiB: round(after.rss / 1048576),
      },
      evidence: {
        elapsedMs: round(elapsed), frames, ptySamples: pty.length, light, unread, trace, dom,
        chromeTaskSeconds: browserMetrics.metrics.find(m => m.name === 'TaskDuration').value,
        extensions: { browser: after.browserExtensions, machines: after.machineExtensions },
      },
    };
  } finally {
    for (const peer of peers) peer.ws.terminate();
    if (chrome) await chrome.close();
    if (fixture.connected) fixture.send('stop');
    await exited;
  }
}

async function main() {
  if (process.argv.includes('--trial')) {
    console.log(JSON.stringify(await run()));
    return;
  }
  const compare = process.argv.indexOf('--compare');
  const baseline = compare < 0 ? null : path.resolve(process.argv[compare + 1]);
  const results = { baseline: [], current: [] };
  const one = (target: string) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-wire-'));
    try {
      return JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--trial'], {
        env: { ...process.env, HOME: home, WIRE_ROOT: target },
        stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8',
      }));
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  };
  if (process.argv.includes('--single')) { console.log(JSON.stringify(one(root))); return; }
  // Budget verification uses the same seven independent runs as calibration.
  for (let i = 0; i < 7; i++) {
    // Counterbalance which checkout sees the first time slot on a shared host.
    if (baseline && i % 2 === 0) results.baseline.push(one(baseline));
    results.current.push(one(root));
    if (baseline && i % 2 === 1) results.baseline.push(one(baseline));
  }
  const medians = runs => Object.fromEntries(Object.keys(runs[0].metrics).map(key => [key, percentile(runs.map(r => r.metrics[key]), .5)]));
  const median = { ...(baseline ? { baseline: medians(results.baseline) } : {}), current: medians(results.current) };
  console.log(JSON.stringify({ median, runs: results }, null, 2));
  if (process.argv.includes('--check')) {
    const budgets = JSON.parse(fs.readFileSync(new URL('./wire-budget.json', import.meta.url), 'utf8'));
    for (const [metric, limit] of Object.entries(budgets)) assert.ok(median.current[metric] <= Number(limit), `${metric}: ${median.current[metric]} exceeds ${limit}`);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
