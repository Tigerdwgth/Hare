import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { WebSocket } from 'ws';
import { createDaemonRig, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { parseListLine } from '../lib/terminal/zmx-backend.mts';
import type { RelaySession } from './helpers/legacy.mts';

const skip = zmxSkipReason();
const iso = skip ? null : createIsolatedZmx('hzr-');
const machine = 'workbox';
let rig: DaemonRig;
let daemon: WebSocket;
let daemonPid: number;
let reports: string[];
let scans = 0;   // the folders of a requested scan always follow its list

/** A scan that started after this call. The first round may be answered by one that was already running. */
async function scan() {
  for (let round = 0; round < 2; round++) {
    const before = scans, mark = rig.logMark();
    daemon.send(JSON.stringify({ type: 'scan_active' }));
    await until(() => scans > before || rig.logSince(mark).includes('Cannot report active sessions'), 'scan completed', 30000, rig.logSince);
  }
}

function serverPidOf(real: string): number {
  const entry = iso!.zmx(['list']).stdout.split('\n').map(parseListLine).find(e => e?.real === real)!;
  const inspect = (pid: number, field: string) => execFileSync('ps', ['-p', String(pid), '-o', field + '='], { encoding: 'utf8' }).trim();
  const pid = Number(inspect(entry.pid, 'ppid'));
  assert.equal(path.basename(inspect(pid, 'comm')), 'zmx');
  return pid;
}

function browserRow() {
  const list = rig.browser.msgs.findLast(m => m.type === 'active_sessions' && m.machineId === machine);
  return list?.sessions?.find(s => s.sessionId === 'review') as (RelaySession & {completionId: string; completionUnread: boolean}) | undefined;
}

before(async () => {
  if (!iso) return;
  rig = await createDaemonRig({ machine, prefix: 'hare-session-reports-', zmx: iso, owned: ['review', 'second'] });
  iso.start('physical', ['/bin/sleep', '600'], { cwd: rig.home, env: rig.env(), labels: ['hare.name=cc-review'] });
  rig.writeConfig();
  daemonPid = (await rig.startDaemon()).pid!;
  await until(() => rig.sessionOf('review'), 'initial report');
  daemon = (rig.relay.relay.machines.get(machine) as { ws: WebSocket }).ws;
  reports = [];
  daemon.on('message', bytes => {
    const { type } = JSON.parse(bytes.toString());
    if (type === 'folders') scans += 1;
    if (type === 'active_sessions' || type === 'active_sessions_delta') reports.push(type);
  });
  rig.hookFrom({ ZMX_SESSION: 'physical', ZMX_DIR: iso.dir, HARE_AGENT: 'claude' }, { hook_event_name: 'Stop', session_id: 'turn' });
  const completionId = await until(() => browserRow()?.completionId, 'completion from real hook', 15000, rig.logSince);
  rig.toRelay({ type: 'read_session_completion', sessionId: 'review', completionId });
  await until(() => browserRow()?.completionUnread === false, 'read receipt');
});

after(async () => {
  try { await rig?.close(); } finally { iso?.kill(); }
});

test('failed zmx list logs the command error and sends no replacement inventory', { skip }, async () => {
  const row = browserRow();
  await scan();
  const count = reports.length;
  const mark = rig.logMark();
  const saved = iso!.dir + '.saved';
  fs.renameSync(iso!.dir, saved);
  try {
    fs.writeFileSync(iso!.dir, '');
    assert.notEqual(iso!.zmx(['list']).status, 0);
    await scan();
    assert.equal(reports.length, count, 'no session report for a failed list');
    assert.match(rig.logSince(mark), /zmx.*NotDir/i);
    assert.deepEqual(browserRow(), row);
  } finally {
    fs.rmSync(iso!.dir, { force: true });
    fs.renameSync(saved, iso!.dir);
    await scan();
  }
  assert.equal(browserRow()?.completionId, row?.completionId);
  assert.equal(browserRow()?.completionUnread, false);
});

test('an unreachable zmx session keeps its last row and read receipt while other sessions update, until it really exits', { skip }, async () => {
  await scan();
  const row = browserRow();
  assert.ok(row?.completionId);
  const serverPid = serverPidOf('physical');
  const mark = rig.logMark();
  process.kill(serverPid, 'SIGSTOP');
  try {
    assert.match(iso!.zmx(['list']).stdout, /name=physical\terr=Timeout\tstatus=unreachable/);
    iso!.start('cc-second', ['/bin/sleep', '600'], { cwd: rig.home, env: rig.env() });
    await scan();
    assert.ok(rig.sessionOf('second'));
    assert.deepEqual(browserRow(), row, 'last reported row, including display name and read receipt');
    assert.match(rig.logSince(mark), /physical.*Timeout/);
  } finally {
    process.kill(serverPid, 'SIGCONT');
  }
  await scan();
  assert.equal(browserRow()?.completionId, row.completionId);
  assert.equal(browserRow()?.completionUnread, false);
  assert.equal(iso!.zmx(['kill', 'physical']).status, 0);
  await until(() => !fs.existsSync(path.join(iso!.dir, 'physical')), 'socket removed');
  await scan();
  assert.equal(browserRow(), undefined);
  assert.ok(rig.sessionOf('second'));
});

test('a new unprobed socket does not hide independently confirmed changes', { skip }, async () => {
  let newServer: number | undefined;
  // Prevent the periodic scan from observing the new session before its first probe fails.
  process.kill(daemonPid, 'SIGSTOP');
  try {
    iso!.start('unseen', ['/bin/sleep', '600'], { cwd: rig.home, env: rig.env() });
    newServer = serverPidOf('unseen');
    process.kill(newServer, 'SIGSTOP');
  } finally {
    process.kill(daemonPid, 'SIGCONT');
  }
  try {
    iso!.start('cc-confirmed', ['/bin/sleep', '600'], { cwd: rig.home, env: rig.env() });
    await scan();
    assert.ok(rig.sessionOf('confirmed'), 'healthy changes reach relay despite an unknown socket');
    assert.equal(rig.sessionOf('unseen'), undefined);
  } finally {
    process.kill(newServer, 'SIGCONT');
  }
  await scan();
  assert.ok(rig.sessionOf('unseen'));
});
