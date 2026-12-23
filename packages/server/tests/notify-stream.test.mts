// packages/server/tests/notify-stream.test.mts
// 只收通知的连接（packages/server/notify-stream.mts，docs/notifications.md 第 7 节）：真 relay、真登录票、真 ws 客户端，
// 开发机一端是带机器 token 的真连接。「没发」的断言都跟着一件之后一定会发的事，不靠干等。
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import WebSocket from 'ws';
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor, S } = taskRelay;
const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken') as { sign(payload: object, secret: string): string };

type Machine = Awaited<ReturnType<typeof h.machine>>;
interface Item { machineId: string; sessionId: string; kind: string; at: number; title: string; body: string }
interface Message { type: string; items: Item[]; heartbeatMs: number; title: string; body: string }

let h: Awaited<ReturnType<typeof startTaskRelay>>;
const HEARTBEAT = { notifyPingMs: 240_000, notifyPongMs: 60_000 };
const heartbeat = () => (h.relay as unknown as { _heartbeat: typeof HEARTBEAT })._heartbeat;

before(async () => {
  process.env.MACHINE_TOKENS = 'shared-token';   // 旧全局 token：relay.js 载入时读一次
  h = await startTaskRelay({
    users: [['root', 'root-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']], machines: ['workbox', 'gpubox1', 'laptop-a'],
  });
});
after(() => h.stop());
afterEach(async () => {
  Object.assign(heartbeat(), HEARTBEAT);
  h.closeAll();
  // 离线机器上的会话会一直留在清单里：上报一份空名单，下一个用例从头开始
  for (const id of ['workbox', 'gpubox1']) (await h.machine(id, [])).close();
});

function open(username: string, { token = h.jwts[username]!, ...options }: { token?: string; autoPong?: boolean } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/api/notify/ws`, { headers: { authorization: `Bearer ${token}` }, ...options });
  const msgs: Message[] = [];
  ws.on('message', (d: Buffer) => msgs.push(JSON.parse(d.toString())));
  ws.on('error', () => {});
  h.sockets.push(ws as unknown as (typeof h.sockets)[number]);
  const snapshots = () => msgs.filter(m => m.type === 'notify_snapshot');
  const items = () => snapshots().at(-1)?.items;
  return {
    ws, msgs, snapshots, items,
    /** 等到清单正好是这些（会话名:种类，新的在前）。 */
    until: (expected: string[]) => waitFor(() => JSON.stringify(items()?.map(i => `${i.sessionId}:${i.kind}`)) === JSON.stringify(expected), `${username} 的清单`, 10_000)
      .catch(e => { throw new Error(`${e.message}应是 [${expected}]，现在是 ${JSON.stringify(items())?.slice(0, 500)}`); }),
    closed: once(ws, 'close').then(([code]) => code as number),
  };
}

/** 握手被拒时的 HTTP 状态码，或 'open'。 */
async function attempt(path: string, headers: Record<string, string> = {}): Promise<number | 'open'> {
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}${path}`, { headers });
  h.sockets.push(ws as unknown as (typeof h.sockets)[number]);
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve('open'));
    ws.once('unexpected-response', (req, res) => { req.destroy(); resolve(res.statusCode!); });
    ws.once('error', reject);
  });
}

/** 等前面那些改动排的合并定时器走完（与 relay 同一进程，后排的定时器后到）：不等的话，被测的那一步没触发重算也会被它们顺带算进去。 */
const settled = () => new Promise(resolve => setTimeout(resolve, 300));
const working = (id: string) => S(id, { phase: 'running', isRunning: true });
const waiting = (id: string) => S(id, { phase: 'waiting' });
const own = (username: string, machineId: string, ...ids: string[]) => { for (const id of ids) h.owners.setOwner(machineId, id, username); };
/** 让会话做完一轮。 */
async function finish(machine: Machine, ...ids: string[]) {
  await machine.sessions(ids.map(working));
  await machine.sessions(ids.map(id => S(id)));
}
const api = (method: string, path: string, username: string, body?: unknown) => h.request(method, path, { token: h.jwts[username], body });

test('登录票只认 Authorization 头：放在地址里、不对、没给、换成机器 token 都回 401', async () => {
  const ticket = h.jwts.alice!;
  const query = `?token=${encodeURIComponent(ticket)}`;
  for (const [path, headers] of [
    ['/api/notify/ws', {}],
    [`/api/notify/ws${query}`, {}],
    [`/proxy/3000/api/notify/ws${query}`, {}],
    ['/api/notify/ws', { authorization: 'Bearer not-a-ticket' }],
    ['/api/notify/ws', { authorization: ticket }],
    ['/api/notify/ws', { 'x-machine-token': h.tokens.workbox!, 'x-machine-id': 'workbox' }],
    // 别的 WebSocket 照旧不看这个头：旧 relay 对 App 的回应就是这样
    ['/ws', { authorization: `Bearer ${ticket}` }],
  ] as [string, Record<string, string>][]) {
    assert.equal(await attempt(path, headers), 401, `${path} ${Object.keys(headers)}`);
  }
  assert.equal(await attempt('/api/notify/ws', { authorization: `Bearer ${ticket}` }), 'open');
  assert.equal(h.relay.machines.size, 0);
});

test('不算浏览器：不进浏览器表、收不到会话列表、不让开发机重扫；whoami 里报了这个功能', async () => {
  own('alice', 'workbox', 'notes');
  const machine = await h.machine('workbox', [S('notes')]);
  const seen = machine.msgs.length;
  const app = open('alice');
  await app.until([]);
  assert.equal(app.snapshots()[0]!.heartbeatMs, 240_000);
  assert.equal(h.relay.browsers.size, 0);
  app.ws.send(JSON.stringify({ type: 'stop_terminal', machineId: 'workbox', sessionId: 'notes' }));
  await finish(machine, 'notes');
  await app.until(['notes:done']);
  assert.deepEqual([...new Set(app.msgs.map(m => m.type))], ['notify_snapshot']);
  assert.deepEqual(machine.msgs.slice(seen), [], '连上来、发消息都没有惊动开发机');
  const tab = await h.browser('alice');
  assert.ok(tab.msgs.find(m => m.type === 'whoami').features.includes('notify-stream/1'));
});

test('清单：三种状态的字段；同一会话只有一条；内容没变不重发；看过、回答后消失', async () => {
  own('alice', 'workbox', 'build', 'notes', 'docs', 'idle');
  const machine = await h.machine('workbox', [working('build'), S('notes'), S('docs'), S('idle')]);
  const app = open('alice');
  await app.until([]);

  await machine.sessions([S('build'), waiting('notes'), S('docs'), S('idle')]);
  const asked = await machine.call('docs', 'agent_ask', { question: 'Which plan?', options: ['A', 'B'] });
  await waitFor(() => app.items()?.length === 3, '三条');
  const byId = Object.fromEntries(app.items()!.map(i => [i.sessionId, i]));
  const at = byId.docs!.at;
  assert.ok(Math.abs(Date.now() - at) < 10_000);
  assert.deepEqual(byId.docs, { machineId: 'workbox', sessionId: 'docs', kind: 'ask', at, title: 'docs 等你回答', body: 'workbox · 点开回答' });
  assert.deepEqual({ ...byId.notes, at: 0 }, { machineId: 'workbox', sessionId: 'notes', kind: 'permission', at: 0, title: 'notes 等你确认', body: 'workbox · 点开查看' });
  assert.deepEqual({ ...byId.build, at: 0 }, { machineId: 'workbox', sessionId: 'build', kind: 'done', at: 0, title: 'build 已完成', body: 'workbox · 点开查看' });
  assert.deepEqual(app.items()!.map(i => i.at), app.items()!.map(i => i.at).sort((a, b) => b - a), '新的在前');

  // 同一份清单不重发：改一个与通知无关的字段，再做一件会变的事，中间没有多出来的
  const sent = app.snapshots().length;
  await machine.sessions([S('build', { mtime: 2 }), waiting('notes'), S('docs'), S('idle')]);
  const tab = await h.browser('alice');
  const row = tab.msgs.filter(m => m.type === 'active_sessions').at(-1).sessions.find((s: { sessionId: string }) => s.sessionId === 'build');
  await settled();
  tab.send(JSON.stringify({ type: 'read_session_completion', machineId: 'workbox', sessionId: 'build', completionId: row.completionId }));
  await app.until(['docs:ask', 'notes:permission']);
  assert.equal(app.snapshots().length, sent + 1);

  tab.send(JSON.stringify({ type: 'answer_session_question', machineId: 'workbox', sessionId: 'docs', questionId: asked.result.question.id, choice: 0 }));
  await app.until(['notes:permission']);
});

test('一串改动合并成一份清单', async () => {
  own('alice', 'workbox', 'a', 'b', 'c', 'd');
  const machine = await h.machine('workbox', ['a', 'b', 'c', 'd'].map(id => S(id)));
  const app = open('alice');
  await app.until([]);
  for (let n = 1; n <= 4; n++) machine.send(JSON.stringify({ type: 'active_sessions', sessions: ['a', 'b', 'c', 'd'].map((id, i) => (i < n ? waiting(id) : S(id))) }));
  await waitFor(() => app.items()?.length === 4, '四条都到');
  assert.ok(app.snapshots().length <= 3, `四次改动发了 ${app.snapshots().length - 1} 份`);
});

test('归别人的会话不出现：共享给我的、我是管理员都不行', async () => {
  own('alice', 'workbox', 'notes');
  own('bob', 'workbox', 'bobs');
  own('root', 'workbox', 'roots');
  assert.equal((await api('POST', '/api/session-shares', 'alice', { machineId: 'workbox', sessionId: 'notes', username: 'bob' })).status, 200);
  const machine = await h.machine('workbox', [S('notes'), S('bobs'), S('roots')]);
  const [alice, bob, root] = [open('alice'), open('bob'), open('root')];
  await Promise.all([alice.until([]), bob.until([]), root.until([])]);
  await machine.sessions([waiting('notes'), waiting('bobs'), waiting('roots')]);
  await Promise.all([alice.until(['notes:permission']), bob.until(['bobs:permission']), root.until(['roots:permission'])]);
  for (const [app, mine] of [[alice, 'notes'], [bob, 'bobs'], [root, 'roots']] as const) {
    assert.deepEqual([...new Set(app.snapshots().flatMap(s => s.items.map(i => i.sessionId)))], [mine]);
  }
});

test('没有主人的会话只给这台机器的默认主人；改默认主人立刻跟着变', async () => {
  const machine = await h.machine('gpubox1', [waiting('stray')]);
  const [alice, bob, root] = [open('alice'), open('bob'), open('root')];
  await Promise.all([alice.until([]), bob.until([]), root.until([])]);
  await api('PUT', '/api/machines/gpubox1/default-owner', 'root', { owner: 'alice' });
  await alice.until(['stray:permission']);
  await api('PUT', '/api/machines/gpubox1/default-owner', 'root', { owner: 'bob' });
  await Promise.all([alice.until([]), bob.until(['stray:permission'])]);
  assert.equal(root.snapshots().length, 1, '管理员始终没收到');
  await api('PUT', '/api/machines/gpubox1/default-owner', 'root', { owner: null });
  await bob.until([]);
  machine.close();
});

test('会话转交：原主人那边消失，新主人那边出现', async () => {
  own('alice', 'workbox', 'notes');
  await h.machine('workbox', [waiting('notes')]);
  const [alice, bob] = [open('alice'), open('bob')];
  await Promise.all([alice.until(['notes:permission']), bob.until([])]);
  assert.equal((await api('POST', '/api/session-owners', 'root', { machineId: 'workbox', sessionId: 'notes', owner: 'bob' })).status, 200);
  await Promise.all([alice.until([]), bob.until(['notes:permission'])]);
});

test('被共享的人看过了，主人那边还在；主人自己看过才消失', async () => {
  own('alice', 'workbox', 'notes');
  await api('POST', '/api/session-shares', 'alice', { machineId: 'workbox', sessionId: 'notes', username: 'bob' });
  const machine = await h.machine('workbox', [S('notes')]);
  await finish(machine, 'notes');
  const app = open('alice');
  await app.until(['notes:done']);
  const read = async (username: string) => {
    const tab = await h.browser(username);
    const row = () => tab.msgs.filter(m => m.type === 'active_sessions').at(-1)?.sessions[0];
    tab.send(JSON.stringify({ type: 'read_session_completion', machineId: 'workbox', sessionId: 'notes', completionId: row().completionId }));
    await waitFor(() => row().completionUnread === false, `${username} 已读`);
  };
  await read('bob');
  const later = open('alice');
  await later.until(['notes:done']);
  assert.equal(app.snapshots().length, 1);
  await read('alice');
  await app.until([]);
});

test('种类开关、「不上浮」、语言改了立刻反映；关掉提问时，没看过的「已完成」照样在', async () => {
  own('alice', 'workbox', 'notes');
  const machine = await h.machine('workbox', [S('notes')]);
  await finish(machine, 'notes');
  await machine.call('notes', 'agent_ask', { question: 'Go on?' });
  const app = open('alice');
  await app.until(['notes:ask']);
  const kinds = (body: object) => api('PUT', '/api/notify/kinds', 'alice', { kinds: body });
  await kinds({ ask: false });
  await app.until(['notes:done']);
  await kinds({ done: false });
  await app.until([]);
  await kinds({ ask: true, done: true });
  await app.until(['notes:ask']);
  await machine.sessions([waiting('notes')]);
  await app.until(['notes:permission']);
  await kinds({ permission: false });
  await app.until(['notes:ask']);
  await kinds({ permission: true });
  await app.until(['notes:permission']);
  await machine.sessions([S('notes')]);
  await app.until(['notes:ask']);

  const tab = await h.browser('alice');
  const hide = (hidden: boolean) => tab.send(JSON.stringify({ type: 'set_needs_you_hidden', machineId: 'workbox', sessionId: 'notes', hidden }));
  hide(true);
  await app.until([]);
  hide(false);
  await app.until(['notes:ask']);

  await api('PATCH', '/api/profile', 'alice', { language: 'en' });
  const english = await waitFor(() => app.items()?.find(i => i.title.includes('·')), '英文');
  assert.deepEqual([english.title, english.body], ['notes · Waiting for your answer', 'workbox · Tap to reply']);
  await api('PATCH', '/api/profile', 'alice', { language: null });
});

test('会话改名：换成新名字，时间不变', async () => {
  own('alice', 'workbox', 'draft');
  const machine = await h.machine('workbox', [waiting('draft')]);
  const app = open('alice');
  await app.until(['draft:permission']);
  const { at } = app.items()![0]!;
  await settled();
  machine.send(JSON.stringify({ type: 'session_renamed', oldSessionId: 'draft', newSessionId: 'final' }));
  await app.until(['final:permission']);
  assert.deepEqual([app.items()![0]!.title, app.items()![0]!.at], ['final 等你确认', at]);
});

test('自动开的 worker：标题用它的会话名，哪怕名字像自动起的', async () => {
  own('alice', 'workbox', 'site');
  const site = S('site', { cwd: '/w/site' });
  const machine = await h.machine('workbox', [site], { capabilities: ['messaging/1', 'tasks/1', 'stats/1', 'spawn/2'] });
  const tab = await h.browser('alice');
  const { task } = await tab.req('create_task', { title: 'new-claude-check', requirements: { machine: 'workbox', cwd: '/w/site' } });
  const spawned = tab.req('spawn_worker', { taskId: task.id });
  const { sessionId, launchId } = await waitFor(() => machine.msgs.find(m => m.type === 'launch_worker'), 'launch_worker');
  await machine.sessions([site, S(sessionId, { cwd: '/w/site', phase: 'waiting', workerLaunchId: launchId })]);
  await spawned;
  const app = open('alice');
  await app.until([`${sessionId}:permission`]);
  assert.equal(sessionId, 'new-claude-check');
  assert.equal(app.items()![0]!.title, 'new-claude-check 等你确认');
});

test('开发机离线时保留它的；从 relay 移除后就没有了', async () => {
  own('alice', 'laptop-a', 'notes');
  own('alice', 'workbox', 'build');
  const [laptop, workbox] = [await h.machine('laptop-a', [waiting('notes')]), await h.machine('workbox', [S('build')])];
  const app = open('alice');
  await app.until(['notes:permission']);
  laptop.close();
  await waitFor(() => !h.relay.machines.has('laptop-a'), 'laptop-a 离线');
  await workbox.sessions([waiting('build')]);
  await app.until(['build:permission', 'notes:permission']);
  const fresh = open('alice');
  await fresh.until(['build:permission', 'notes:permission']);
  assert.equal((await api('DELETE', '/api/machines/laptop-a', 'root')).status, 200);
  await app.until(['build:permission']);
});

test('仍在用旧全局 token 的机器：连着时算，离线就不算', async () => {
  own('alice', 'oldbox', 'notes');
  h.tokens.oldbox = 'shared-token';
  const machine = await h.machine('oldbox', [waiting('notes')]);
  const app = open('alice');
  await app.until(['notes:permission']);
  await settled();
  machine.close();
  await app.until([]);
});

test('状态事件先到、会话列表还没重发：清单马上跟着变', async () => {
  own('alice', 'workbox', 'review');
  const machine = await h.machine('workbox', [working('review')]);
  const app = open('alice');
  await app.until([]);
  await settled();
  const timestamp = Date.now();
  machine.send(JSON.stringify({ type: 'hook_event', hookEvent: 'PermissionRequest', hookState: 'done', sessionId: 'review', tmuxSession: 'review', timestamp }));
  await app.until(['review:permission']);
  assert.equal(app.items()![0]!.at, timestamp);
  // agent 自带的提问工具（不是 hare_ask）：没有登记过的问题，时间就是事件的时间
  machine.send(JSON.stringify({ type: 'hook_event', hookEvent: 'PreToolUse', notificationType: 'ask_user', hookState: 'done', sessionId: 'review', tmuxSession: 'review', timestamp: timestamp + 1 }));
  await app.until(['review:ask']);
  assert.equal(app.items()![0]!.at, timestamp + 1);
});

test('断线期间的变化不丢：重连后第一条就是现状；relay 重启同样', async () => {
  own('alice', 'workbox', 'a', 'b');
  const machine = await h.machine('workbox', [waiting('a'), S('b')]);
  const first = open('alice');
  await first.until(['a:permission']);
  const { at } = first.items()![0]!;
  first.ws.terminate();
  await first.closed;
  await machine.sessions([waiting('a'), waiting('b')]);
  const second = open('alice');
  await second.until(['b:permission', 'a:permission']);
  assert.equal(second.msgs.length, 1);
  await h.restart();
  const third = open('alice');
  await third.until(['b:permission', 'a:permission']);
  assert.equal(third.msgs.length, 1);
  assert.equal(third.items()![1]!.at, at, '时间不变，App 靠它认出已经提醒过');
});

test('hare_ask 盖着没看过的「已完成」：回答后、或 relay 重启丢了问题后露出来，时间是那一轮做完的时刻；自带提问工具的不丢', async () => {
  own('alice', 'workbox', 'docs', 'plan', 'review');
  const rows = (extra: object) => ['docs', 'plan', 'review'].map(id => S(id, extra));
  const machine = await h.machine('workbox', rows({ phase: 'running', isRunning: true }));
  // 真实的先后：在一轮里提问，随后这一轮结束
  const asked = await machine.call('docs', 'agent_ask', { question: 'Which plan?', options: ['A', 'B'] });
  await machine.call('plan', 'agent_ask', { question: 'Go on?' });
  await machine.sessions(rows({}));
  const timestamp = Date.now() + 1000;
  machine.send(JSON.stringify({ type: 'hook_event', hookEvent: 'PreToolUse', notificationType: 'ask_user', hookState: 'done', sessionId: 'review', tmuxSession: 'review', timestamp }));
  const app = open('alice');
  await app.until(['review:ask', 'plan:ask', 'docs:ask']);
  const at = (from: typeof app, id: string) => from.items()!.find(i => i.sessionId === id)!.at;
  const [docsAsked, planAsked] = [at(app, 'docs'), at(app, 'plan')];

  const tab = await h.browser('alice');
  await settled();
  const seen = app.snapshots().length;
  tab.send(JSON.stringify({ type: 'answer_session_question', machineId: 'workbox', sessionId: 'docs', questionId: asked.result.question.id, choice: 0 }));
  await waitFor(() => app.snapshots().length > seen, '回答后的清单');
  assert.deepEqual(app.items()!.map(i => `${i.sessionId}:${i.kind}`), ['review:ask', 'docs:done', 'plan:ask']);
  assert.ok(at(app, 'docs') >= docsAsked);

  await h.restart();
  const next = open('alice');
  await waitFor(() => next.items(), '重启后的清单');
  assert.deepEqual(Object.fromEntries(next.items()!.map(i => [i.sessionId, i.kind])), { review: 'ask', docs: 'done', plan: 'done' });
  assert.equal(at(next, 'review'), timestamp);
  assert.ok(at(next, 'plan') >= planAsked);
});

test('改密码：这个人的连接当场断开（4001），对端不理会也一样；别人的不受影响', async () => {
  own('alice', 'workbox', 'notes');
  own('bob', 'workbox', 'bobs');
  const machine = await h.machine('workbox', [S('notes'), S('bobs')]);
  const [alice, stubborn, bob] = [open('alice'), open('alice'), open('bob')];
  await Promise.all([alice.until([]), stubborn.until([]), bob.until([])]);
  stubborn.ws.pause();   // 收不到关闭帧、也就不会回应
  const old = h.jwts.alice!;
  const res = await api('POST', '/api/change-password', 'alice', { oldPassword: 'alice-pass', newPassword: 'alice-next' });
  h.jwts.alice = res.body.token;
  assert.equal(await alice.closed, 4001);
  assert.equal(h.relay.notifyStreams.count('alice'), 0, '不等对端回应就已经摘掉');
  await machine.sessions([waiting('notes'), waiting('bobs')]);
  await bob.until(['bobs:permission']);
  stubborn.ws.resume();
  assert.equal(await stubborn.closed, 4001);
  assert.deepEqual(stubborn.items(), []);
  assert.equal(await attempt('/api/notify/ws', { authorization: `Bearer ${old}` }), 401);
  await open('alice').until(['notes:permission']);
});

test('密码已经改了、断开通知还没来：下一份清单不会发给旧票，直接断开', async () => {
  own('bob', 'workbox', 'bobs');
  const machine = await h.machine('workbox', [S('bobs')]);
  const app = open('bob');
  await app.until([]);
  await require('../auth.js').updatePassword('bob', 'bob-pass', 'bob-next');   // 改密码的人在响应送达前断线时，relay 收不到「送完了」
  await machine.sessions([waiting('bobs')]);
  assert.equal(await app.closed, 4001);
  assert.deepEqual(app.items(), []);
  await h.login('bob', 'bob-next');
});

test('登录票到期：下一次心跳时断开', async () => {
  Object.assign(heartbeat(), { notifyPingMs: 200 });
  const { username, role, id, tv } = JSON.parse(Buffer.from(h.jwts.bob!.split('.')[1]!, 'base64url').toString());
  const token = jwt.sign({ username, role, id, tv, exp: Math.floor(Date.now() / 1000) + 3 }, process.env.JWT_SECRET!);
  const app = open('bob', { token });
  await app.until([]);
  assert.equal(await app.closed, 4001);
  assert.ok(app.msgs.some(m => m.type === 'notify_alive'), '到期之前是好的');
});

test('自己的心跳间隔：每次 ping 都跟一条 notify_alive；不回 pong 的断开，浏览器的心跳不受影响', async () => {
  const tab = await h.browser('alice');
  let pinged = 0;
  tab.on('ping', () => { pinged += 1; });
  Object.assign(heartbeat(), { notifyPingMs: 150, notifyPongMs: 600 });
  const app = open('alice');
  const silent = open('alice', { autoPong: false });
  assert.equal(await silent.closed, 1006);
  assert.equal(app.ws.readyState, WebSocket.OPEN);
  await waitFor(() => app.msgs.filter(m => m.type === 'notify_alive').length >= 3, '几次心跳');
  assert.equal(app.snapshots()[0]!.heartbeatMs, 150);
  assert.equal(app.snapshots().length, 1);
  assert.equal(pinged, 0);
});

test('每人最多 10 条：再连就关掉最早的（4000），不影响别人', async () => {
  const bob = open('bob');
  await bob.until([]);
  const apps = [];
  for (let i = 0; i < 11; i++) {
    const app = open('alice');
    await app.until([]);
    apps.push(app);
  }
  assert.equal(await apps[0]!.closed, 4000);
  assert.equal(h.relay.notifyStreams.count('alice'), 10);
  assert.ok(apps.slice(1).every(a => a.ws.readyState === WebSocket.OPEN));
  assert.equal(bob.ws.readyState, WebSocket.OPEN);
});

test('客户端发来的大帧：1009 断开', async () => {
  const app = open('alice');
  await app.until([]);
  app.ws.send('x'.repeat(2000));
  assert.equal(await app.closed, 1009);
});

test('不读数据的客户端：relay 里最多积一份清单；恢复读取后收到的是最新的', async () => {
  const ids = Array.from({ length: 3000 }, (_, i) => `s${i}-${'x'.repeat(200)}`);
  own('bob', 'workbox', 'x');
  h.owners.setOwners(ids.map(id => ({ machineId: 'workbox', id, owner: 'bob' })));
  const machine = await h.machine('workbox', ids.map(waiting));
  const app = open('bob');
  await waitFor(() => app.items()?.length === ids.length, '第一份');
  const size = Buffer.byteLength(JSON.stringify(app.snapshots()[0]));
  const [server] = [...(h.relay as unknown as { _pingTimers: Map<WebSocket, unknown> })._pingTimers.keys()].slice(-1);
  app.ws.pause();
  let most = 0;
  for (let round = 1; round <= 14; round++) {
    await machine.sessions(ids.slice(round).map(waiting));
    await new Promise(resolve => setTimeout(resolve, 300));
    most = Math.max(most, server!.bufferedAmount);
  }
  assert.ok(most > size / 2, `确实堵住了：${most}`);
  assert.ok(most < size * 1.1, `积了 ${most}，一份是 ${size}`);
  app.ws.resume();
  await waitFor(() => app.items()?.length === ids.length - 14, '最新的一份', 10_000);
  assert.ok(app.snapshots().length < 14, '中间过时的没有补发');
});

test('发一条试试：这个人连着的每条都收到，用他的语言；没有连着时回明确的错误', async () => {
  const send = (username: string) => api('POST', '/api/notify/test', username, { channel: 'app' });
  const bob = open('bob');
  await bob.until([]);
  const none = await send('alice');
  assert.deepEqual([none.status, none.body.code], [404, 'app_not_connected']);
  const apps = [open('alice'), open('alice')];
  await Promise.all(apps.map(a => a.until([])));
  await api('PATCH', '/api/profile', 'alice', { language: 'en' });
  const sent = await send('alice');
  await api('PATCH', '/api/profile', 'alice', { language: null });
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.body.results, [{ channel: 'app', ok: true, connections: 2 }]);
  for (const app of apps) {
    const got = await waitFor(() => app.msgs.find(m => m.type === 'notify_test'), '收到测试通知');
    assert.deepEqual(got, { type: 'notify_test', title: 'Hare notification test', body: 'You got this because notifications are working' });
  }
  await send('bob');
  await waitFor(() => bob.msgs.some(m => m.type === 'notify_test'), 'bob 自己发的');
  assert.equal(bob.msgs.filter(m => m.type === 'notify_test').length, 1, 'alice 发的那条没到 bob');
});

test('文档第 7 节里的消息样例和真发出来的一样：App 照着它写', async () => {
  const doc = fs.readFileSync(path.join(import.meta.dirname, '../../../docs/notifications.md'), 'utf8');
  const samples = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map(m => JSON.parse(m[1]!) as Message);
  const sample = (type: string) => samples.find(m => m.type === type)!;
  own('alice', 'workbox', 'docs', 'notes', 'build');
  const machine = await h.machine('workbox', ['docs', 'notes', 'build'].map(working));
  await machine.sessions([S('docs'), waiting('notes'), S('build')]);
  await machine.call('docs', 'agent_ask', { question: 'Which plan?' });
  Object.assign(heartbeat(), { notifyPingMs: 1000 });
  const app = open('alice');
  await waitFor(() => app.items()?.length === 3, '清单');
  await api('POST', '/api/notify/test', 'alice', { channel: 'app' });
  for (const type of ['notify_test', 'notify_alive']) await waitFor(() => app.msgs.some(m => m.type === type), type);

  const { items, ...rest } = sample('notify_snapshot');
  assert.deepEqual(rest, { type: 'notify_snapshot', heartbeatMs: HEARTBEAT.notifyPingMs });
  for (const item of items) {
    const real = app.items()!.find(i => i.sessionId === item.sessionId)!;
    const sameMachine = { ...real, machineId: item.machineId, body: real.body.replace('workbox', item.machineId), at: item.at };
    assert.deepEqual(sameMachine, item);
  }
  assert.deepEqual(app.msgs.find(m => m.type === 'notify_test'), sample('notify_test'));
  assert.deepEqual(app.msgs.find(m => m.type === 'notify_alive'), sample('notify_alive'));
});

test('relay 退出：以 1012 关闭', async () => {
  const app = open('alice');
  await app.until([]);
  h.relay.closeAll();
  assert.equal(await app.closed, 1012);
});
