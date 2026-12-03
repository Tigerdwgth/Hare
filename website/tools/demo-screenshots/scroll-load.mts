// One fixture per benchmark process. The real relay serves the requested build
// and a foreground daemon scans and attaches to a private tmux server.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import harness from '../../../packages/server/tests/helpers/task-relay.js';
import * as folders from '../../../packages/server/session-folders.mts';
import { FixtureCleanup } from '../../../tests/helpers/fixture-cleanup.mts';
import { stopChild } from '../../../tests/helpers/stop-child.mts';
import { createIsolatedZmx } from '../../../tests/helpers/isolated-zmx.mts';
import { delayedLink } from './scroll-link.mts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const names = Array.from({ length: 72 }, (_, i) => 'demo-' + String(i + 1).padStart(2, '0'));
const sessionName = names[0];
const projectName = 'Project notes';
const documentTitle = 'review.md';

function mountBuild(h: Awaited<ReturnType<typeof harness.startTaskRelay>>, dist: string) {
  const express = createRequire(path.join(root, 'packages/server/package.json'))('express');
  const app = express();
  app.get(['/m', '/m/*'], (_req: unknown, res: any) => res.sendFile(path.join(dist, 'mobile.html')));
  app.use(require('../../../packages/server/static-assets.js').createStaticHandler(dist));
  app.use(h.server.listeners('request')[0]);
  h.server.removeAllListeners('request');
  h.server.on('request', app);
}

function machineEnv(dir: string) {
  const bin = path.join(dir, 'bin'), home = path.join(dir, 'alice');
  for (const sub of [bin, home, path.join(home, '.hare'), path.join(home, 'project'), path.join(dir, 'ipc'), path.join(dir, 'z')])
    fs.mkdirSync(sub);
  // The demo machine sees a small real toolchain, with no host agents or GPU tools.
  for (const cmd of ['env', 'sh', 'bash', 'sleep', 'git', 'df', 'ps', 'pgrep', 'readlink', 'uname', 'stty', 'tty', 'id', 'groups']) {
    const real = execFileSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', cmd], { env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8' }).trim();
    fs.symlinkSync(real, path.join(bin, cmd));
  }
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const realTmux = execFileSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\nexec env -u TMUX "$SCROLL_TMUX_BIN" -S "$HARE_TMUX_SOCKET" -f /dev/null "$@"\n', { mode: 0o700 });
  return {
    HOME: home, HARE_HOME: path.join(home, '.hare'), TMPDIR: dir, PATH: bin,
    SCROLL_TMUX_BIN: realTmux, USER: 'alice', LOGNAME: 'alice', SHELL: '/bin/bash', LANG: 'C.UTF-8', TERM: 'xterm-256color',
    HARE_TMUX_SOCKET: path.join(dir, 't.sock'), HARE_TMUX_CONF: '/dev/null', HARE_TMUX_GUARD: '1',
    ZMX_DIR: path.join(dir, 'z'), HARE_ZMX_DIR: path.join(dir, 'z'), HARE_ZMX_GUARD: '1',
    CLAUDE_HOOKS_FEISHU_IPC_DIR: path.join(dir, 'ipc'),
  };
}

type LinkTimes = { browserRtt: number; machineRtt: number };
async function setup(cleanup: FixtureCleanup, dist: string, targetBackend: 'tmux' | 'zmx', links: LinkTimes) {
  fs.accessSync(path.join(dist, 'index.html'));
  const dir = fs.mkdtempSync('/tmp/hare-scroll-');
  cleanup.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = machineEnv(dir);
  const zmx = targetBackend === 'zmx' ? createIsolatedZmx('hzscroll-') : null;
  if (targetBackend === 'zmx') {
    assert(zmx, 'zmx must be installed for the local xterm scrollback benchmark');
    cleanup.defer(() => zmx.kill());
    env.ZMX_DIR = env.HARE_ZMX_DIR = zmx.dir;
    fs.symlinkSync(zmx.real, path.join(env.PATH, 'zmx'));
  }
  const project = path.join(env.HOME, 'project');
  const h = await harness.startTaskRelay({ users: [['alice', randomUUID(), 'admin']], machines: ['workbox'] });
  cleanup.defer(() => h.stop());
  mountBuild(h, dist);
  const browserPort = await delayedLink(h.port, links.browserRtt, cleanup);
  const machinePort = await delayedLink(h.port, links.machineRtt, cleanup);
  folders.init(h.dataDir);
  h.relay.localDocs.store.init(h.dataDir);
  const pins = require('../../../packages/server/session-pins.js');
  await pins.init();
  const parents = Array.from({ length: 4 }, (_, i) => folders.createFolder('alice', i === 0 ? projectName : 'Project ' + (i + 1))!);
  const leaves = parents.flatMap(parent => ['Review', 'Reports'].map(name => {
    const middle = folders.createFolder('alice', name, parent.id)!;
    return folders.createFolder('alice', 'Results', middle.id)!;
  }));
  folders.pinFolder('alice', parents[0].id, true);
  h.owners.setOwners(names.map(id => ({ machineId: 'workbox', id, owner: 'alice' })));
  names.forEach((name, i) => folders.assignSession('alice', 'workbox', name, leaves[i % leaves.length].id));
  for (const name of names.slice(0, 4)) pins.pin('alice', 'workbox', name);
  const docPath = path.join(project, documentTitle);
  fs.writeFileSync(docPath, Array.from({ length: 180 }, (_, i) =>
    `## Review ${i + 1}\n\nCheck the current batch against the recorded baseline.\n\n| Step | Result |\n| --- | --- |\n| ${i + 1} | 已完成 |\n`).join('\n'));
  for (let i = 0; i < 48; i++) folders.updatePanel('alice', parents[0].id, { collection: 'todos', action: 'add', text: 'Verify report ' + (i + 1) });
  folders.updatePanel('alice', parents[0].id, { collection: 'documents', action: 'add', kind: 'local', machineId: 'workbox', name: documentTitle, path: docPath });
  folders.updatePanel('alice', parents[0].id, { collection: 'documents', action: 'add', name: 'Cloud notes', url: 'https://workbox.feishu.cn/docx/ABC' });
  const tmux = (...args: string[]) => execFileSync(path.join(env.PATH, 'tmux'), args, { env, cwd: project, encoding: 'utf8' }).trim();
  const target = '=' + sessionName + ':';
  for (const [i, name] of names.entries()) {
    const program = i < 3 ? [process.execPath, fileURLToPath(new URL('./scroll-output.mts', import.meta.url)), dir, name, path.join(root, 'hooks/status.js')] : ['/bin/sleep', 'infinity'];
    if (i === 0 && zmx) {
      zmx.start(name, program, { env, cwd: project, cols: 120, rows: 36, labels: ['hare.tool=claude'] });
      continue;
    }
    tmux('new-session', '-d', '-s', name, '-x', '120', '-y', '36', '-c', project, ...program);
    if (i === (zmx ? 1 : 0)) {
      cleanup.defer(() => { tmux('kill-server'); });
      tmux('set-option', '-g', 'status', 'off');
      tmux('set-option', '-g', 'mouse', 'on');
    }
  }
  fs.writeFileSync(path.join(env.HARE_HOME, 'config.json'), JSON.stringify({ machineId: 'workbox',
    centralServer: { enabled: true, url: `ws://127.0.0.1:${machinePort}/ws`, machineToken: h.tokens.workbox, machineId: 'workbox' },
    terminal: { backend: targetBackend }, defaultWorkDir: project }));
  const fd = fs.openSync(path.join(dir, 'daemon.log'), 'a');
  const daemon = spawn(process.execPath, [path.join(root, 'bin/cli.js'), '--daemon', 'start', '--foreground'], { env, cwd: project, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  await once(daemon, 'spawn');
  cleanup.defer(() => stopChild(daemon));
  await harness.waitFor(() => {
    if (daemon.exitCode !== null) throw new Error('Demo daemon exited ' + daemon.exitCode);
    return h.relay.machines.get('workbox')?.sessions.length === names.length;
  }, '72 real sessions', 30000);
  const counts = { stateMessages: 0, ptyMessages: 0, ptyBytes: 0 };
  h.relay.machines.get('workbox')!.ws.on('message', (data: Buffer) => {
    const msg = JSON.parse(data.toString());
    if (msg.type === 'active_sessions' || msg.type === 'active_sessions_delta') counts.stateMessages++;
    if (msg.type === 'pty_data') { counts.ptyMessages++; counts.ptyBytes += Buffer.byteLength(msg.data, 'base64'); }
  });
  await harness.waitFor(() => names.slice(0, 3).every(id => fs.existsSync(path.join(dir, id + '.ready'))), 'writers ready', 15000);
  // A second viewer keeps both background agent streams attached throughout.
  const WebSocket = require('ws');
  const watcher = new WebSocket(`ws://127.0.0.1:${h.port}/ws?token=${h.jwts.alice}`);
  cleanup.defer(() => watcher.terminate());
  await once(watcher, 'open');
  for (const name of names.slice(1, 3)) watcher.send(JSON.stringify({ type: 'open_terminal', sessionId: name, machineId: 'workbox', cols: 120, rows: 36, command: ['/bin/sh'] }));
  await harness.waitFor(() => counts.stateMessages >= 3 && counts.ptyMessages >= 3, 'live status deltas and PTY data', 15000);

  const history = () => {
    const [size, limit, position, inMode, cursor, height] = tmux('display-message', '-p', '-t', target,
      '#{history_size} #{history_limit} #{?scroll_position,#{scroll_position},0} #{pane_in_mode} #{cursor_y} #{pane_height}').split(' ').map(Number);
    return { size, limit, position, inMode, cursor, height };
  };
  let live = false;
  async function requestControl(message: object) {
    const socket = net.createConnection(path.join(dir, sessionName + '.sock'));
    await once(socket, 'connect');
    const ack = once(socket, 'data');
    socket.write(JSON.stringify(message) + '\n');
    const reply = String((await ack)[0]);
    socket.end();
    return reply;
  }
  async function control(message: object) {
    assert.equal(await requestControl(message), 'ok\n');
  }
  async function setOutput(enabled: boolean) {
    await control({ running: enabled });
    live = enabled;
  }
  async function fillScrollback() {
    const wasLive = live;
    await setOutput(false);
    const before = history();
    if (before.size !== before.limit) {
      await control({ fill: before.limit - before.size + before.height - 1 - before.cursor });
      await harness.waitFor(() => history().size === before.limit, 'default history limit reached', 3000);
    }
    if (wasLive) await setOutput(true);
    return before.limit;
  }
  if (!zmx) await fillScrollback();
  function watchTerminalRoute() {
    const records: {event:string; atMs:number}[] = [];
    const taps = [
      ...[...h.relay.browsers.values()].map(b => [b.ws,'terminal_input'] as const),
      [h.relay.machines.get('workbox')!.ws, 'pty_data'] as const,
    ];
    const off = taps.map(([socket, type]) => {
      const onMessage = (data:Buffer) => {
        const atMs = Number(process.hrtime.bigint()) / 1e6;
        const m = JSON.parse(data.toString());
        if (m.type === type && m.sessionId === sessionName) records.push({event:type, atMs});
      };
      socket.on('message', onMessage);
      return () => socket.off('message', onMessage);
    });
    return {records, stop: () => off.forEach(remove => remove())};
  }
  return { url: 'http://127.0.0.1:' + browserPort, token: h.jwts.alice, sessionName, projectName, documentTitle, setOutput, fillScrollback,
    watchTerminalRoute, browserPort, machinePort,
    historyPosition: () => history().position,
    writeTerminal: (text: string) => control({ text }),
    async startInteractiveShell() {
      assert(zmx);
      const verified = path.join(dir, 'shell-verified'), exited = path.join(dir, 'shell-exited');
      const ready = path.join(dir, 'shell-ready');
      fs.rmSync(ready, {force:true});
      fs.rmSync(verified, {force:true});
      fs.rmSync(exited, {force:true});
      await control({shell:true});
      await harness.waitFor(() => fs.existsSync(ready), 'bash startup');
      zmx.type(sessionName, 'printf "%s" "$BASH_VERSION" > "$TMPDIR/shell-verified"');
      await harness.waitFor(() => fs.existsSync(verified) && fs.statSync(verified).size > 0, 'bash command receipt');
      return {
        version:fs.readFileSync(verified,'utf8'),
        startPager(mouse = true) {
          const file = path.join(dir, 'review.txt');
          fs.writeFileSync(file, Array.from({length:2500}, (_, i) => 'Row ' + (i + 1) + ' | sample | passed').join('\n'));
          const options = mouse ? '--mouse --wheel-lines=5' : '';
          zmx.type(sessionName, '/usr/bin/less ' + options + ' +1200g "$TMPDIR/review.txt"');
        },
        stop:async () => {
          zmx.type(sessionName, 'exit');
          await harness.waitFor(() => fs.existsSync(exited), 'bash exit');
        },
      };
    },
    paneSize: async () => JSON.parse(await requestControl({size:true})) as [number, number],
    resetHistory() { if (history().inMode) tmux('send-keys', '-t', target, '-X', 'cancel'); },
    stats: () => ({ ...counts, sessions: names.length, folders: leaves.length * 2 + parents.length, pinnedSessions: 4, streamingPanes: 3,
      targetRows: Number(fs.readFileSync(path.join(dir, 'target-rows')).readBigUInt64LE()), history: zmx ? null : history() }),
    stop: () => cleanup.close(),
  };
}

export async function startScrollLoad(dist = path.join(root, 'packages/server/frontend/dist'), targetBackend: 'tmux' | 'zmx' = 'tmux',
  links: LinkTimes = {browserRtt: 0, machineRtt: 0}) {
  const cleanup = new FixtureCleanup();
  try { return await setup(cleanup, path.resolve(dist), targetBackend, links); }
  catch (err) { await cleanup.close(); throw err; }
}
