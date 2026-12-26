// tests/slow-children-e2e.test.mts
// 机器忙的时候 ps / lsof / zmx 这些平时 20 毫秒的子进程要好几秒（2026-12-26 一台 38 个会话的机器一天被 relay 判 13 次心跳超时）。
// 等它们的时候 daemon 照常回 relay 的心跳、转按键和输出，断线重连后马上注册。
//
// 真 relay、真 daemon、真 zmx。慢的是 daemon 的 PATH 最前面的几个包装脚本：先睡几秒，再运行真命令。
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { WebSocket } from 'ws';
import { createDaemonRig, sleep, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { listRecords, parseListLine } from '../lib/terminal/zmx-backend.mts';
import { processRows } from '../lib/terminal/proc.mts';

const MACHINE = 'workbox';
const SLOW_SECONDS = 3;
/** 正常时一两毫秒；测试机自己忙时留出余量，但比任何一个慢下来的子进程都短。 */
const SOON_MS = 1500;
const SESSIONS = ['notes', 'build', 'docs'];

const skip = zmxSkipReason();
const iso = skip ? null : createIsolatedZmx('hsc-');
let rig: DaemonRig;

/** zmx 是 `zmx list` 之前等的秒数；rename 是 `zmx set` 写好以后、进程退出之前等的。 */
const slowFor = (command: 'ps' | 'lsof' | 'zmx' | 'rename', seconds: number): void => fs.writeFileSync(path.join(rig.data, 'bin', `${command}.seconds`), `${seconds}\n`);

/** zmx 平时只有 list / history 慢：慢的是反复要跑的查询，不是新建和改名。 */
function slowCommands(): string {
  const bin = path.join(rig.data, 'bin');
  fs.mkdirSync(bin);
  slowFor('rename', 0);
  for (const name of ['ps', 'lsof', 'zmx'] as const) {
    const real = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
    if (!real) continue;   // Linux 上用不到 lsof
    slowFor(name, SLOW_SECONDS);
    const sleep = `sleep "$(cat '${bin}/${name}.seconds')"`;
    const wait = name !== 'zmx' ? sleep : `case "$1" in
  list|history) ${sleep};;
  set) "${real}" "$@"; code=$?; sleep "$(cat '${bin}/rename.seconds')"; exit $code;;
esac`;
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${wait}\nexec "${real}" "$@"\n`, { mode: 0o755 });
  }
  return bin;
}

const daemonSocket = (): WebSocket => (rig.relay.relay.machines.get(MACHINE) as { ws: WebSocket }).ws;

interface FromDaemon { type: string; sessionId?: string; exists?: boolean; reason?: string; error?: string; oldSessionId?: string }

/** daemon 从此刻起对 relay 说的话。 */
function listen(): FromDaemon[] {
  const heard: FromDaemon[] = [];
  daemonSocket().on('message', (data: Buffer) => { heard.push(JSON.parse(data.toString())); });
  return heard;
}
/** 以 relay 的身份对 daemon 说一句话。 */
const tell = (msg: Record<string, unknown>): void => daemonSocket().send(JSON.stringify(msg));

/** relay 每 100 毫秒 ping 一次，持续 ms 毫秒；返回最慢的一次应答。 */
async function slowestPong(ms: number): Promise<number> {
  const ws = daemonSocket();
  const waits: number[] = [];
  const onPong = (data: Buffer): void => {
    const [, at] = /^t(\d+)$/.exec(data.toString()) ?? [];   // relay 自己的心跳也有 pong，不带数据
    if (at) waits.push(Date.now() - Number(at));
  };
  ws.on('pong', onPong);
  let sent = 0;
  for (const end = Date.now() + ms; Date.now() < end; sent += 1) {
    ws.ping(`t${Date.now()}`);
    await sleep(100);
  }
  await until(() => waits.length >= sent, 'daemon 应答所有 ping', 60_000);
  ws.off('pong', onPong);
  return Math.max(...waits);
}

/** 从浏览器敲一行，返回会话把它打出来用了多久。 */
async function echo(sessionId: string, word: string): Promise<number> {
  const from = rig.browser.msgs.length;
  const at = performance.now();
  rig.toRelay({ type: 'terminal_input', sessionId, data: Buffer.from(`${word}\r`).toString('base64') });
  while (!rig.ptyText(sessionId, from).includes(word)) {
    if (performance.now() - at > 60_000) assert.fail(`${sessionId} 没有回显 ${word}\n${rig.logSince()}`);
    await sleep(5);
  }
  return performance.now() - at;
}

before(async () => {
  if (!iso) return;
  rig = await createDaemonRig({ machine: MACHINE, prefix: 'hare-slow-', zmx: iso, owned: [...SESSIONS, 'late'] });
  for (const name of SESSIONS) iso.start(name, ['/bin/cat'], { cwd: rig.home, env: rig.env() });
  rig.writeConfig();
  // startDaemon 等第一份清单只等 20 秒，这里可以更久
  await rig.startDaemon({ PATH: `${slowCommands()}:${process.env.PATH}` }).catch(() => {});
  await until(() => rig.sessionOf('notes'), '第一份清单', 120_000, rig.logSince);
  rig.toRelay({ type: 'open_terminal', sessionId: 'notes', cols: 100, rows: 30 });
  await echo('notes', 'opened');
});

after(async () => {
  try { await rig?.close(); } finally { iso?.kill(); }
});

test('子进程要几秒时，daemon 照常回心跳、转按键和输出', { skip }, async () => {
  // 让它忙起来：一份完整清单，和一个状态变化（hook 事件、状态轮询）
  rig.toRelay({ type: 'scan_active' });
  const beats = slowestPong(SLOW_SECONDS * 4 * 1000);
  const echoes: number[] = [];
  for (let i = 0; i < 20; i++) {
    echoes.push(await echo('notes', `word-${i}`));
    await sleep(300);
  }
  const slowest = await beats;
  assert.ok(slowest < SOON_MS, `最慢的 pong ${slowest}ms`);
  assert.ok(Math.max(...echoes) < SOON_MS, `最慢的回显 ${Math.round(Math.max(...echoes))}ms`);
});

test('断线后马上重新注册，不等查会话的子进程；清单随后到', { skip }, async () => {
  const { relay } = rig.relay;
  const mark = rig.logMark();
  rig.toRelay({ type: 'scan_active' });
  await sleep(300);   // 扫描正在等子进程
  daemonSocket().terminate();
  await until(() => !relay.machines.has(MACHINE), 'relay 上的连接断开');
  await until(() => /WebSocket 连接成功/.test(rig.logSince(mark)), 'daemon 连回', 60_000, rig.logSince);
  const connected = Date.now();
  await until(() => relay.machines.has(MACHINE), 'daemon 注册', 60_000, rig.logSince);
  assert.ok(Date.now() - connected < SOON_MS, `连上以后 ${Date.now() - connected}ms 才注册`);
  assert.ok(await slowestPong(SLOW_SECONDS * 2 * 1000) < SOON_MS, '注册后的第一次扫描也不耽误心跳');
  await until(() => SESSIONS.every(name => rig.sessionOf(name)), '完整清单', 60_000, rig.logSince);
});

test('扫描途中改名：先到的是改名，后面的清单里只有新名字', { skip }, async () => {
  const from = rig.browser.msgs.length;
  rig.toRelay({ type: 'scan_active' });
  await sleep(SLOW_SECONDS * 500);
  rig.toRelay({ type: 'rename_session', sessionId: 'docs', newName: 'manual' });
  await until(() => rig.sessionOf('manual'), '清单里有新名字', 60_000, rig.logSince);
  await sleep(SLOW_SECONDS * 2 * 1000);   // 改名之前开始的扫描这时也早完了
  const seen = rig.browser.msgs.slice(from);
  const renamed = seen.findIndex(m => m.type === 'session_renamed');
  assert.ok(renamed >= 0);
  const names = (m: { type: string }): string[] => (m.type === 'active_sessions'
    ? (m as unknown as { sessions: { sessionId: string }[] }).sessions.map(s => s.sessionId) : []);
  assert.ok(!seen.slice(0, renamed).some(m => names(m).includes('manual')), '改名的消息排在新名字的清单前面');
  assert.ok(!seen.slice(renamed).some(m => names(m).includes('docs')), '旧名字没有回来');
});

test('ps 和 lsof 慢到超时：会话照样上报，当前目录用上次的，新会话的先空着，之后补上', { skip }, async () => {
  const cwd = rig.sessionOf('notes')!.cwd;
  assert.equal(cwd, fs.realpathSync(rig.home));
  for (const command of ['ps', 'lsof'] as const) slowFor(command, 15);
  iso!.start('late', ['/bin/cat'], { cwd: rig.home, env: rig.env() });
  await until(() => rig.sessionOf('late'), '新会话', 60_000, rig.logSince);
  assert.equal(rig.sessionOf('notes')!.cwd, cwd);
  assert.match(rig.logSince(), /last known directories: (ps|lsof) failed/);
  for (const command of ['ps', 'lsof'] as const) slowFor(command, 0);
  rig.toRelay({ type: 'scan_active' });
  await until(() => rig.sessionOf('late')?.cwd === cwd, '新会话的当前目录', 60_000, rig.logSince);
});

test('改名改到一半：排着队的消息不丢，relay 问起会话时不说它不在', { skip }, async () => {
  for (const command of ['zmx', 'ps', 'lsof'] as const) slowFor(command, 0);
  slowFor('rename', 8);
  const heard = listen();
  tell({ type: 'msg_deliver', messageId: 'm_kept', sessionId: 'build', text: 'x', from: { machineId: MACHINE, sessionId: 'notes' } });
  await until(() => heard.some(m => m.type === 'msg_deferred'), '消息排上队', 60_000, rig.logSince);
  tell({ type: 'rename_session', sessionId: 'build', newName: 'compile' });
  await until(() => iso!.zmx(['get', 'build']).stdout.includes('hare.name=compile'), 'zmx 里已经是新名字', 60_000, rig.logSince);
  tell({ type: 'inspect_worker', sessionId: 'build' });
  await until(() => heard.some(m => m.type === 'worker_presence'), 'relay 问的有了回答', 60_000, rig.logSince);
  await sleep(4000);   // 改完名以后再查两轮
  slowFor('rename', 0);
  const said = heard.map(m => m.type);
  assert.ok(said.indexOf('session_renamed') >= 0 && said.indexOf('session_renamed') < said.indexOf('worker_presence'), said.join(' '));
  assert.deepEqual(heard.filter(m => m.type === 'msg_undeliverable'), []);
});

test('worker 所在的 zmx 一时不应答：relay 问它还在不在，答不知道，不答不在', { skip }, async () => {
  const launchId = crypto.randomUUID();
  iso!.start('cc-w1', ['sleep', '600'], { cwd: rig.home, labels: [`hare.worker=${launchId}`] });
  const { pid } = listRecords(iso!.zmx(['list']).stdout).map(parseListLine).find(entry => entry?.real === 'cc-w1')!;
  const server = (await processRows()).find(row => row.pid === pid)!.ppid;   // 这个会话自己的 zmx 进程，测试起的
  const heard = listen();
  process.kill(server, 'SIGSTOP');
  try {
    tell({ type: 'inspect_worker', sessionId: 'w1', launchId });
    const answer = await until(() => heard.find(m => m.sessionId === 'w1' && ['worker_presence', 'pty_error'].includes(m.type)), '回答', 60_000, rig.logSince);
    assert.equal(answer.type, 'pty_error', JSON.stringify(answer));
  } finally {
    process.kill(server, 'SIGCONT');
  }
  heard.length = 0;
  tell({ type: 'inspect_worker', sessionId: 'w1', launchId });
  assert.equal((await until(() => heard.find(m => m.type === 'worker_presence'), '又应答了', 60_000, rig.logSince)).exists, true);
});

test('daemon 刚重启、还在恢复会话的时候打开新终端：恢复什么时候完都打得开', { skip }, async () => {
  await rig.stopDaemon();
  fs.writeFileSync(path.join(rig.hareHome, 'agent-bindings.json'), JSON.stringify({ version: 3, sessions: {
    notes: { agent: 'codex', conversationId: crypto.randomUUID(), cwd: rig.home, tmuxPane: 'zmx:notes', seenAt: Date.now() },
  } }));
  slowFor('zmx', 2);
  const mark = rig.logMark();
  const starting = rig.startDaemon({ PATH: `${path.join(rig.data, 'bin')}:${process.env.PATH}` }).catch(() => {});   // 只等 20 秒
  await until(() => rig.relay.relay.machines.has(MACHINE), 'daemon 注册', 60_000, rig.logSince);
  const names = Array.from({ length: 8 }, (_, i) => `fresh-${i}`);
  for (const sessionId of names) {
    tell({ type: 'pty_open', sessionId, cols: 100, rows: 30, create: true, browserId: 1, command: ['/bin/cat'], cwd: rig.home });
    await sleep(400);
  }
  await starting;
  await until(() => names.every(name => iso!.names().includes(`cc-${name}`)) || /pty_open failed/.test(rig.logSince(mark)), '都打开了', 60_000, rig.logSince);
  assert.doesNotMatch(rig.logSince(mark), /pty_open failed/);
});
