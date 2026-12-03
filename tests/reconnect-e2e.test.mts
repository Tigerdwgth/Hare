// tests/reconnect-e2e.test.mts
// daemon 断线重连的节奏（lib/reconnect-backoff.mts）在真链路上：真 relay（本进程，tests/helpers/real-relay.js）+ 真 daemon 子进程
// （bin/cli.js --daemon start --foreground，helpers/daemon-rig.mts）+ 私有 zmx 目录里的真会话。
//   1. relay「重启」：以 1012 关掉开发机连接、停止监听 1.5 秒再恢复 —— daemon 在预期时间窗内连回，停机期间不狂刷重连，
//      会话还在、经新连接照样能附着和输入；
//   2. 令牌被撤销（relay 以 4003 关闭）：daemon 不再按网络故障快速重试，日志说明原因与修法。
// 一个测试进程只能起一个 relay，所以单独成文件。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import { createDaemonRig, sleep, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';

const MACHINE = 'workbox';
const DOWN_MS = 1500;
const iso = createIsolatedZmx('hrc-') as IsolatedZmx;
const skip = iso ? false : '本机没有 zmx';
let rig: DaemonRig;

const count = (text: string, needle: string): number => text.split(needle).length - 1;

/** 往会话里敲一行，等输出里出现 pattern，返回第一个分组。 */
async function ask(sessionId: string, line: string, pattern: RegExp): Promise<string> {
  const from = rig.browser.msgs.length;
  rig.toRelay({ type: 'terminal_input', sessionId, data: Buffer.from(`${line}\r`).toString('base64') });
  const m = await until(() => pattern.exec(rig.ptyText(sessionId, from)), `会话 ${sessionId} 回显 ${pattern}`);
  return m[1] as string;
}

before(async () => {
  if (skip) return;
  rig = await createDaemonRig({ machine: MACHINE, prefix: 'hrc-data-', zmx: iso, owned: [] });
  rig.writeConfig();
  await rig.startDaemon();
});

after(async () => {
  if (skip) return;
  try { await rig?.close(); } finally { iso.kill(); }
});

test('relay 重启（1012 + 停机 1.5 秒）：daemon 在时间窗内连回、停机期间不狂刷；会话照常', { skip }, async () => {
  rig.toRelay({ type: 'open_terminal', create: true, sessionId: 'keep', cols: 100, rows: 30, command: ['/bin/sh'], cwd: rig.data });
  await until(() => rig.sessionOf('keep'), '新会话进列表');
  assert.equal(await ask('keep', 'echo "a[$((6*7))]"', /a\[(\d+)\]/), '42');

  const { relay, server, port } = rig.relay;
  const mark = rig.logMark();
  for (const m of (relay as unknown as { machines: Map<string, { ws: { close(code: number, reason: string): void } }> }).machines.values()) {
    m.ws.close(1012, 'service restart');
  }
  server.close();   // 不再接受新连接（已有的浏览器连接不受影响）
  await until(() => !relay.machines.has(MACHINE), 'relay 上的开发机连接断开');
  await sleep(DOWN_MS);
  await new Promise<void>((resolve) => { server.listen(port, '127.0.0.1', resolve); });
  const upAt = Date.now();
  await until(() => relay.machines.get(MACHINE)?.sessions?.some((s) => s.sessionId === 'keep'), 'daemon 连回并报出会话', 15000, () => rig.logSince(mark));
  const back = Date.now() - upAt;
  const log = rig.logSince(mark);
  assert.match(log, /relay 在重启，\d+\.\d 秒后重连（连续第 1 次）/, '按「服务重启」处理');
  // 停机 1.5 秒内的尝试：第一次 ≤ 1 秒、第二次再等 1–2 秒、第三次再等 2–4 秒 —— 连回最晚在恢复后约 4 秒
  assert.ok(back < 5000, `恢复后 ${back}ms 才连回`);
  const attempts = count(log, '尝试连接到');
  assert.ok(attempts >= 1 && attempts <= 4, `停机期间尝试了 ${attempts} 次（固定间隔或不退避会更多）\n${log}`);

  // 会话还在：重新附着（浏览器重连后也是这样做的），照样能输入
  assert.equal(iso.zmx(['get', 'cc-keep']).status, 0, 'zmx 会话还在');
  rig.toRelay({ type: 'open_terminal', sessionId: 'keep', cols: 100, rows: 30 });
  assert.equal(await ask('keep', 'echo "b[$((40+2))]"', /b\[(\d+)\]/), '42');
});

test('an offline viewer reattaches if the terminal exits between the first report and attach, then returns', { skip }, async () => {
  await rig.stopDaemon();
  const id = 'notes';
  const real = 'cc-' + id;
  iso.start(real, ['/bin/sh'], { env: rig.env() });
  rig.toRelay({ type: 'open_terminal', create: false, sessionId: id, cols: 80, rows: 24 });
  const relay = rig.relay.relay as unknown as {
    _viewerCount(machineId: string, sessionId: string): number;
    machines: Map<string, { ws: import('ws').WebSocket }>;
  };
  await until(() => relay._viewerCount(MACHINE, id) === 1, 'offline viewer registered');
  let killed: number | null | undefined;
  rig.relay.server.once('upgrade', () => {
    const { ws } = relay.machines.get(MACHINE)!;
    // The real inventory is already on the wire. Remove its target before relay can send the attach.
    const interrupt = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'active_sessions' && msg.sessions.some((s: { sessionId: string }) => s.sessionId === id)) {
        ws.off('message', interrupt);
        killed = iso.zmx(['kill', real]).status;
      }
    };
    ws.prependListener('message', interrupt);
  });
  await rig.startDaemon();
  await until(() => killed !== undefined, 'original report in flight');
  assert.equal(killed, 0);
  await until(() => !rig.sessionOf(id), 'daemon reported the terminal absent');
  iso.start(real, ['/bin/sh'], { env: rig.env() });
  await until(() => rig.sessionOf(id), 'returned terminal listed');
  assert.equal(await ask(id, 'echo "resumed[$((7*6))]"', /resumed\[(\d+)\]/), '42');
});

test('令牌被撤销（4003）：不按网络故障快速重试，日志说明原因与修法', { skip }, async () => {
  const mark = rig.logMark();
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  const del = await rig.relay.request('DELETE', `/api/machines/${MACHINE}`, { token: login.body.token });
  assert.equal(del.status, 200);
  await until(() => !rig.relay.relay.machines.has(MACHINE), 'relay 踢掉这台机器');
  const line = await until(() => /relay 拒绝了这台机器的令牌[^\n]*，(\d+\.\d) 秒后重连/.exec(rig.logSince(mark)), '日志说明被拒');
  assert.ok(Number(line[1]) >= 30, `被拒后 ${line[1]} 秒就重连`);
  assert.match(line[0], /hare invite --machine-id/);
  await sleep(2500);
  assert.equal(count(rig.logSince(mark), '尝试连接到'), 0, '2.5 秒内没有再试');
});
