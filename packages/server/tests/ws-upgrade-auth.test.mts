// packages/server/tests/ws-upgrade-auth.test.mts
// relay 的 WebSocket 在升级前鉴权、单帧有上限（relay.js 的 attachToHttpServer）：真 relay（helpers/task-relay.js）、真 ws 客户端。
//   - 没凭据 / 登录票不对 / 机器 token 不对：HTTP 401，不回 101、relay 里也不出现这条连接；
//   - 机器 token 不对但带着有效登录票：照旧按浏览器接入（与以前的顺序一致）；正常的开发机、浏览器不受影响；
//   - 已鉴权的连接发超过 32 MiB 的帧（含压缩后很小、解压后超限的）：以 1009 关闭；27 MiB 级别的帧（20 MB 文件上传）照常收。
//   - 改密码 / 撤销机器 token：对端不理会关闭帧、继续发消息，也当场失效，两秒后断开。
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import WebSocket from 'ws';
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor } = taskRelay;

let h: Awaited<ReturnType<typeof startTaskRelay>>;
before(async () => { h = await startTaskRelay({ users: [['alice', 'alice-pass']], machines: ['workbox'] }); });
after(() => h.stop());

const url = (query = '') => `ws://127.0.0.1:${h.port}/ws${query}`;

/** 连一次：'open'，或握手被拒时的 HTTP 状态码。 */
function attempt(target: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; outcome: 'open' | number }> {
  const ws = Object.assign(new WebSocket(target, { headers }), { msgs: [] as unknown[] });
  h.sockets.push(ws);
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ ws, outcome: 'open' }));
    ws.once('unexpected-response', (req, res) => {
      req.destroy();
      resolve({ ws, outcome: res.statusCode ?? 0 });
    });
    ws.once('error', reject);
  });
}

test('没凭据、登录票不对、机器 token 不对：升级前回 401，relay 里不多出连接', async () => {
  const browsers = h.relay.browsers.size;
  const machines = h.relay.machines.size;
  for (const [target, headers] of [
    [url(), {}],
    [url('?token=not-a-jwt'), {}],
    [url('?token='), {}],
    [url(), { 'x-machine-token': 'forged-token', 'x-machine-id': 'workbox' }],
  ] as const) {
    assert.equal((await attempt(target, headers)).outcome, 401, `${target} ${JSON.stringify(headers)}`);
  }
  assert.equal(h.relay.browsers.size, browsers);
  assert.equal(h.relay.machines.size, machines);
});

test('机器 token 不对但带着有效登录票：按浏览器接入；正常的开发机照常登记', async () => {
  const { ws, outcome } = await attempt(url(`?token=${encodeURIComponent(h.jwts.alice)}`), { 'x-machine-token': 'forged-token' });
  assert.equal(outcome, 'open');
  const msgs: { type: string; username?: string }[] = [];
  ws.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString())));
  const whoami = await waitFor(() => msgs.find(m => m.type === 'whoami'), 'whoami');
  assert.equal(whoami.username, 'alice');

  const machine = await attempt(url(), { 'x-machine-token': h.tokens.workbox!, 'x-machine-id': 'workbox' });
  assert.equal(machine.outcome, 'open');
  machine.ws.send(JSON.stringify({ type: 'register', machineId: 'workbox', capabilities: [] }));
  await waitFor(() => h.relay.machines.get('workbox'), 'workbox 登记');
});

test('已鉴权的连接：超过 32 MiB 的帧以 1009 关闭（压缩后很小也一样）；27 MiB 的帧照常收', async () => {
  const open = async () => {
    const { ws, outcome } = await attempt(url(`?token=${encodeURIComponent(h.jwts.alice)}`));
    assert.equal(outcome, 'open');
    const msgs: { type: string; requestId?: string; code?: string }[] = [];
    ws.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString())));
    ws.on('error', () => {});
    return { ws, msgs };
  };

  const ok = await open();
  ok.ws.send(JSON.stringify({ type: 'no_such_type', data: 'a'.repeat(27 * 1024 * 1024) }));
  ok.ws.send(JSON.stringify({ type: 'direct_ticket', machineId: 'gpubox1', sessionId: 'build', requestId: 'after-big' }));
  const reply = await waitFor(() => ok.msgs.find(m => m.requestId === 'after-big'), '大帧之后的请求照常有回执', 10_000);
  assert.equal(reply.type, 'direct_ticket');
  assert.equal(ok.ws.readyState, WebSocket.OPEN);

  const big = await open();
  // 限时等：上限没生效时这一帧会被收下、连接一直开着，别让测试挂住
  const closed = new Promise<number | string>(resolve => {
    big.ws.once('close', code => resolve(code));
    setTimeout(() => resolve('still open after 10s'), 10_000).unref();
  });
  big.ws.send('a'.repeat(33 * 1024 * 1024));
  assert.equal(await closed, 1009);
});

/** 收到关闭帧不回应、照样当连接还开着的客户端。 */
function ignoreClose(ws: WebSocket): Promise<unknown> {
  (ws as unknown as { _receiver: import('node:events').EventEmitter })._receiver.removeAllListeners('conclude');
  return new Promise(resolve => ws.once('close', resolve));
}
const within = (done: Promise<unknown>, ms: number) => Promise.race([done.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), ms))]);

test('改密码后，不理会关闭帧的旧连接再发的终端输入不转给开发机，两秒后断开', async () => {
  h.owners.setOwner('workbox', 'main', 'alice');
  const machine = await h.machine('workbox', [{ sessionId: 'main' }]);
  const thief = await h.browser('alice');
  const input = (data: string) => thief.send(JSON.stringify({ type: 'terminal_input', machineId: 'workbox', sessionId: 'main', data }));
  input('YQ==');
  await waitFor(() => machine.msgs.find(m => m.type === 'pty_input'), '改密码前照常转发');
  const closed = ignoreClose(thief);
  h.relay.disconnectUser('alice');
  input('Yg==');
  const { ws: probe } = await attempt(url(`?token=${encodeURIComponent(h.jwts.alice!)}`));
  probe.send(JSON.stringify({ type: 'terminal_input', machineId: 'workbox', sessionId: 'main', data: 'Yw==' }));
  await waitFor(() => machine.msgs.find(m => m.type === 'pty_input' && m.data === 'Yw=='), '新连接照常');
  assert.deepEqual(machine.msgs.filter(m => m.type === 'pty_input').map(m => m.data), ['YQ==', 'Yw==']);
  assert.equal(await within(closed, 4_000), true, '旧连接断开');
});

test('撤销机器 token 后，不理会关闭帧的旧连接当场注销，之后报的会话不认，两秒后断开', async () => {
  const machine = await h.machine('workbox', [{ sessionId: 'main' }]);
  const closed = ignoreClose(machine);
  h.relay.disconnectMachine('workbox');
  assert.equal(h.relay.machines.has('workbox'), false);
  machine.send(JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'forged' }] }));
  assert.equal(await within(closed, 4_000), true, '旧连接断开');
  assert.deepEqual(h.relay.getAllSessions(), []);
});
