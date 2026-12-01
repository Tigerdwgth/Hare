// Run after building the frontend, with CHROME_PATH pointing to headless Chrome.
// WIRE_ROOT selects a checkout (including its dist). With WIRE_COMPARE_ROOT,
// compare that checkout against WIRE_ROOT with compression negotiated on both.
// --check fails when the compressed stream exceeds its measured byte ratio budget.
// The producer timestamps each marker at write(), and a DOM observer reads it
// from the production xterm renderer. Both clocks are on the same host.
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const self = fileURLToPath(import.meta.url);
const root = process.env.WIRE_ROOT || path.resolve(path.dirname(self), '../../..');
const target = createRequire(path.join(root, 'package.json'));
const samples = 96;
const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.ceil(values.length * q) - 1];

async function produce() {
  const input = readline.createInterface({ input: process.stdin });
  process.stdout.write('WIRE_READY\n');
  await once(input, 'line');
  for (let n = 0; n < samples; n++) {
    // A burst of colored test results, followed by an idle interactive echo.
    // The alternating bursts exercise both the batching window and its leading edge.
    if (n % 2 === 0) {
      for (let block = 0; block < 6; block++) {
        for (let row = 0; row < 4; row++) {
          process.stdout.write(`\x1b[32mpass\x1b[0m case ${n}/${block}/${row}  expected 42, received 42\n`);
        }
        await sleep(1);
      }
    }
    process.stdout.write(`WIRE@${n}@${Date.now()}!\n`);
    await sleep(85);
  }
}

async function daemon() {
  const { PtyManager } = target('./lib/pty-manager.js');
  const { WsClient } = target('./lib/ws-client.js');
  const pty = new PtyManager();
  const client = new WsClient({
    url: process.env.WIRE_URL, machineToken: process.env.WIRE_TOKEN,
    machineId: 'workbox', defaultWorkDir: os.homedir(), ptyManager: pty,
  });
  process.on('disconnect', () => {
    client.disconnect();
    pty.destroyAll();
  });
  client.connect();
}

async function trial(compressed: boolean) {
  const { startTaskRelay } = target('./packages/server/tests/helpers/task-relay.js');
  const { createIsolatedTmux } = target('./tests/helpers/isolated-tmux.js');
  const { launch } = require('../demo-screenshots/cdp.js');
  const iso = createIsolatedTmux('hare-wire-tmux-');
  assert(iso, 'tmux is required');
  const tmux = (args: string[]) => {
    const res = iso.tmux(args);
    assert.equal(res.status, 0, res.stderr);
  };
  try {
    tmux(['new-session', '-d', '-s', 'notes', '-c', os.homedir(), process.execPath, self, '--pane']);
    tmux(['set-option', '-g', 'status', 'off']);
    const h = await startTaskRelay({ users: [['alice', randomUUID(), 'admin']], machines: ['workbox'] });
    try {
      // An intermediary can omit the optional extension offer. This exercises
      // both handshakes without adding a benchmark switch to the relay.
      if (!compressed) h.server.prependListener('upgrade', (req: import('node:http').IncomingMessage) => {
        delete req.headers['sec-websocket-extensions'];
      });
      const env = iso.env({
        WIRE_URL: `ws://127.0.0.1:${h.port}/ws`, WIRE_TOKEN: h.tokens.workbox,
        HARE_ZMX_DIR: process.env.ZMX_DIR, HARE_ZMX_GUARD: '1',
      });
      const child = fork(self, ['--daemon'], { env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
      const exited = once(child, 'exit');
      try {
        const chrome = await launch();
        try {
          const page = await chrome.newPage({ width: 1280, height: 800, scale: 1 });
          await page.goto(`http://127.0.0.1:${h.port}/favicon.svg`, 0);
          await page.evaluate(`localStorage.setItem('token', ${JSON.stringify(h.jwts.alice)})`);
          await page.goto(`http://127.0.0.1:${h.port}/#open=workbox%3A%3Anotes`, 0);
          const ready = 'document.querySelector(".xterm-rows")?.textContent.includes("WIRE_READY")';
          const deadline = Date.now() + 20_000;
          while (!await page.evaluate(ready)) {
            if (Date.now() > deadline) throw new Error('Timed out waiting for WIRE_READY in xterm');
            await sleep(20);
          }
          await page.evaluate(`{
            const rows = document.querySelector('.xterm-rows');
            const seen = new Map();
            window.wireDone = new Promise((resolve, reject) => {
              const timeout = setTimeout(() => reject(Error('Timed out with visible markers: ' + [...seen.keys()])), 30000);
              const observer = new MutationObserver(() => {
                const now = Date.now();
                for (const row of rows.children) {
                  for (const match of row.textContent.matchAll(/WIRE@(\\d+)@(\\d+)!/g)) {
                    const seq = Number(match[1]);
                    if (!seen.has(seq)) seen.set(seq, now - Number(match[2]));
                  }
                }
                if (seen.size === ${samples}) {
                  observer.disconnect(); clearTimeout(timeout);
                  resolve(Array.from({length:${samples}}, (_, i) => seen.get(i)));
                }
              });
              observer.observe(rows, {subtree:true,childList:true,characterData:true});
            });
            true;
          }`);
          const machine = h.relay.machines.get('workbox').ws;
          const browser = [...h.relay.browsers.values()][0].ws;
          assert.equal(machine.extensions.includes('permessage-deflate'), compressed);
          assert.equal(browser.extensions.includes('permessage-deflate'), compressed);
          const delivered = () => {
            const byType = h.relay.traffic.recent(1).current.users.alice.m2b;
            return { bytes: Object.values<{bytes:number}>(byType).reduce((sum, {bytes}) => sum + bytes, 0),
              frames: byType.pty_data.frames };
          };
          const start = delivered();
          const cpu = process.cpuUsage();
          const machineStart = machine._socket.bytesRead;
          const browserStart = browser._socket.bytesWritten;
          tmux(['send-keys', '-t', '=notes:', 'run', 'Enter']);
          const latency: number[] = await page.evaluate('window.wireDone');
          const usage = process.cpuUsage(cpu);
          const end = delivered();
          assert(latency.every(ms => Number.isFinite(ms) && ms >= 0));
          const bulk = latency.filter((_, i) => i % 2 === 0);
          const idle = latency.filter((_, i) => i % 2 === 1);
          const browserDownBytes = browser._socket.bytesWritten - browserStart;
          return {
            ptyFrames: end.frames - start.frames, machineUpBytes: machine._socket.bytesRead - machineStart,
            browserDownBytes, browserWireRatio: browserDownBytes / (end.bytes - start.bytes),
            relayCpuMs: (usage.user + usage.system) / 1000, relayRssMiB: process.memoryUsage.rss() / 1048576,
            burstP50Ms: quantile(bulk, .5), burstP95Ms: quantile(bulk, .95),
            idleP50Ms: quantile(idle, .5), idleP95Ms: quantile(idle, .95),
          };
        } finally { await chrome.close(); }
      } finally {
        if (child.connected) child.disconnect();
        await exited;
      }
    } finally { await h.stop(); }
  } finally { iso.kill(); }
}

function main() {
  // Separate relay processes for RSS, fresh deflate contexts, SQL stores and HOME.
  const comparison = process.env.WIRE_COMPARE_ROOT;
  const modes = comparison ? ['before', 'after'] : ['on', 'off'];
  const runs: Record<string, Record<string, number>[]> = Object.fromEntries(modes.map(mode => [mode, []]));
  for (let pair = 0; pair < 3; pair++) {
    for (const mode of pair % 2 ? modes.toReversed() : modes) {
      const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-wire-pty-'));
      try {
        const zdir = path.join(sandbox, 'z');
        fs.mkdirSync(zdir);
        const output = path.join(sandbox, 'result.json');
        const result = spawnSync(process.execPath, [self, '--trial', mode === 'off' ? 'off' : 'on', output], {
          env: { PATH: process.env.PATH, CHROME_PATH: process.env.CHROME_PATH,
            WIRE_ROOT: mode === 'after' ? comparison : root,
            HOME: sandbox, HARE_HOME: path.join(sandbox, '.hare'), ZMX_DIR: zdir,
            TERM: 'xterm-256color', SHELL: '/bin/sh', LANG: 'C.UTF-8' },
          stdio: ['ignore','ignore','inherit'],
        });
        if (result.status !== 0) throw result.error || new Error(`PTY trial ${mode} failed (${result.status})`);
        runs[mode].push(JSON.parse(fs.readFileSync(output, 'utf8')));
      } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
    }
  }
  const medians = Object.fromEntries(Object.entries(runs).map(([mode, values]) => [
    mode, Object.fromEntries(Object.keys(values[0]).map(key => [key, quantile(values.map(row => row[key]), .5)])),
  ]));
  const browserWireRatioBudget = 0.07755068251223371 * 1.15;
  console.log(JSON.stringify({ samplesPerTrial: samples, runs, medians, browserWireRatioBudget }, null, 2));
  if (process.argv.includes('--check')) {
    const actual = medians[comparison ? 'after' : 'on'].browserWireRatio;
    assert.ok(actual <= browserWireRatioBudget, `Compressed browser wire ratio ${actual} exceeds ${browserWireRatioBudget}`);
  }
}

switch (process.argv[2]) {
  case '--pane': await produce(); break;
  case '--daemon': await daemon(); break;
  case '--trial': fs.writeFileSync(process.argv[4], JSON.stringify(await trial(process.argv[3] === 'on'))); break;
  default: main();
}
