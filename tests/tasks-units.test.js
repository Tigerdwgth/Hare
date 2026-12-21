// tests/tasks-units.test.js
// 任务看板开发机侧的纯逻辑（docs/agent-tasks.md 2.5、3.1、3.4、7.4 节）：派活消息的投递正文、
// 本机 socket 的任务方法参数收口，以及「relay 只支持消息、不支持任务」时本机 socket 立即回 unsupported。
// 全部是真模块；最后一条用真 WsClient + 真消息模块 + 真 unix socket，relay 一端是本地真 ws 服务端，
// 按只有 messaging/1 的 relay（任务看板之前的版本）的协议回 relay_hello。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const P = require('../lib/messaging/protocol');
const { BUILDERS } = require('../lib/messaging/daemon-endpoint');
const { TASK_BUILDERS } = require('../lib/messaging/tasks');
const { inboundMessageIds } = require('../hooks/status');

const ref = (machineId, sessionId) => ({ machineId, sessionId });

test('编排入口将子任务目标、依赖和 worker 请求交给 relay', () => {
  const children = [{ key: 'build', title: 'Build', assignTo: 'workbox/alice' },
    { key: 'check', title: 'Check', blockedBy: ['build'] }];
  const fanout = TASK_BUILDERS.task_fanout({ title: 'Release', children });
  assert.equal(fanout.type, 'agent_task_fanout');
  assert.equal(fanout.title, 'Release');
  assert.deepEqual(fanout.children[0].assignTo, ref('workbox', 'alice'));
  assert.deepEqual(fanout.children[1].blockedBy, ['build']);
  assert.deepEqual(TASK_BUILDERS.spawn({ taskId: 'T-2', name: '登录页 修复' }),
    { type: 'agent_spawn', taskId: 'T-2', name: '登录页 修复' });
  assert.equal(BUILDERS.wait({ tasks: ['T-2', 'T-3'], until: 'tasks_done' }).until, 'tasks_done');
  const task = TASK_BUILDERS.task_create({ title: 'Draft', parentId: 'T-1', blockedBy: ['T-2'] });
  assert.equal(task.parentId, 'T-1');
  assert.deepEqual(task.blockedBy, ['T-2']);
});

test('worker 名保留中文，空白和点转连字符；缺名或无法组成会话地址时报 bad_request', () => {
  assert.equal(P.workerSessionName('  登录页：修复 . 验证  '), '登录页：修复-验证');
  assert.equal(P.workerSessionName('登录/API'), '登录/API');
  for (const name of [undefined, true, '', ' -.: ', '！？', 'login\0fix']) {
    assert.throws(() => TASK_BUILDERS.spawn({ taskId: 'T-2', name }),
      e => e.code === 'bad_request' && e.message.includes('name'));
  }
});

test('派活消息的投递标记：from 为 null 时写 fromUser，带 task / kind；id 仍是第一个属性，status.js 照样认', () => {
  const text = '# T-42 把训练跑通（P1）\n\n正文第二行';
  const out = P.formatDelivery([{ id: 'm_t1', from: null, fromUser: 'alice', taskId: 'T-42', taskKind: 'assign', threadId: 'm_t1', text, expectReply: true }]);
  assert.ok(out.startsWith(`<hare-message id="m_t1" task="T-42" kind="assign" from="alice">\n${text}\n</hare-message>\n`), out);
  assert.match(out, /任务看板派给你的任务 T-42，已记为「进行中」/);
  assert.match(out, /hare task done T-42 -m/);
  assert.match(out, /hare task release T-42/);
  assert.match(out, /跨机器、跨 agent 的工作项看板，你自己拆步骤请继续用你自己的任务清单/);
  assert.match(out, /本轮最后一段回答会记进任务的汇报事件/);
  assert.doesNotMatch(out, /msg reply/, '派活的回复记进任务，不给「回复给对方」的说明');
  assert.deepEqual(P.extractMessageIds(out), ['m_t1']);
  assert.deepEqual(inboundMessageIds(out), ['m_t1'], 'hooks/status.js 的自动回复关联不受影响');

  // agent 发起的派活：from 是它的会话
  const byAgent = P.formatDelivery([{ id: 'm_t2', from: ref('mac', 'boss'), taskId: 'T-7', taskKind: 'handoff', threadId: 'm_t2', text: 'x' }]);
  assert.ok(byAgent.startsWith('<hare-message id="m_t2" task="T-7" kind="handoff" from="mac/boss">'));
  assert.match(byAgent, /交接给你的任务 T-7/);
});

test('派活消息按 taskKind 换说明：review / changes；不能自动回复的 agent 改成提示用 task note', () => {
  const review = P.formatDelivery([{ id: 'm_r', from: null, fromUser: 'alice', taskId: 'T-1', taskKind: 'review', threadId: 'm_r', text: 'r' }]);
  assert.match(review, /请你 review 的任务 T-1/);
  assert.match(review, /hare task approve T-1/);
  assert.match(review, /hare task reject T-1 -m/);
  const changes = P.formatDelivery([{ id: 'm_c', from: null, fromUser: 'alice', taskId: 'T-1', taskKind: 'changes', threadId: 'm_c', text: 'c' }]);
  assert.match(changes, /review 被打回/);
  assert.match(changes, /hare task review T-1/);
  const noAuto = P.formatDelivery([{ id: 'm_o', from: null, fromUser: 'alice', taskId: 'T-1', taskKind: 'assign', threadId: 'm_o', text: 'o' }], { autoReply: false });
  assert.doesNotMatch(noAuto, /本轮最后一段回答会记进任务/);
  assert.match(noAuto, /不会自动记进任务.*hare task note T-1/);
  // 属性里的引号转义（用户名、任务号都来自外部）
  const quoted = P.formatDelivery([{ id: 'm_q', from: null, fromUser: 'a"b', taskId: 'T-1', taskKind: 'assign', threadId: 'm_q', text: 'q' }]);
  assert.match(quoted, /from="a&quot;b"/);
});

test('派活消息与普通消息合并成一次投递：各自的说明都在，普通消息的回复说明只列普通消息', () => {
  const out = P.formatDelivery([
    { id: 'm_p', from: ref('mac', 'a'), threadId: 't', text: '普通', expectReply: true },
    { id: 'm_t', from: null, fromUser: 'alice', taskId: 'T-3', taskKind: 'assign', threadId: 'm_t', text: '任务', expectReply: true },
  ]);
  assert.deepEqual(P.extractMessageIds(out), ['m_p', 'm_t']);
  assert.match(out, /<hare-message id="m_p" from="mac\/a" thread="t">/);
  assert.match(out, /<hare-message id="m_t" task="T-3" kind="assign" from="alice">/);
  assert.match(out, /hare msg reply m_p -m/);
  assert.doesNotMatch(out, /msg reply m_t/);
  assert.match(out, /派给你的任务 T-3/);
  assert.match(out, /这是另一个 Hare 会话里的 agent 发来的消息/);
});

test('本机 socket 的任务方法：参数解析成线上形状（契约 §2），不合法的回 bad_request', () => {
  assert.deepEqual(TASK_BUILDERS.task_create({ title: '跑通', assignTo: 'mac/w1', reviewer: 'human', priority: 'P1', requirements: { gpu: { minFreeMB: 20000 } } }), {
    type: 'agent_task_create', title: '跑通', body: undefined, assignTo: ref('mac', 'w1'), reviewer: 'human', priority: 'P1',
    requirements: { gpu: { minFreeMB: 20000 } }, auto: undefined,
  });
  assert.equal(TASK_BUILDERS.task_create({ title: 't', assignTo: 'auto' }).assignTo, 'auto');
  assert.equal(TASK_BUILDERS.task_create({ title: 't', reviewer: 'none' }).reviewer, null);
  assert.equal(TASK_BUILDERS.task_create({ title: 't' }).reviewer, undefined, '不给 reviewer 就不带，按 relay 的默认');
  for (const bad of [{}, { title: '  ' }, { title: 't', priority: 'P9' }, { title: 't', assignTo: 'nope' }, { title: 'x'.repeat(201) }]) {
    assert.throws(() => TASK_BUILDERS.task_create(bad), (e) => e.code === 'bad_request', JSON.stringify(bad));
  }
  assert.deepEqual(TASK_BUILDERS.task_list({ status: 'todo,in_progress', mine: true }),
    { type: 'agent_task_list', filter: { status: ['todo', 'in_progress'], mine: true, query: undefined, includeDone: undefined } });
  assert.throws(() => TASK_BUILDERS.task_list({ status: 'doing' }), (e) => e.code === 'bad_request');
  assert.deepEqual(TASK_BUILDERS.task_claim({ next: true, query: 'rover' }),
    { type: 'agent_task_claim', next: true, filter: { query: 'rover' }, allowMultiple: undefined });
  assert.deepEqual(TASK_BUILDERS.task_claim({ id: 'T-1', allowMultiple: true }), { type: 'agent_task_claim', id: 'T-1', allowMultiple: true });
  assert.throws(() => TASK_BUILDERS.task_claim({}), (e) => e.code === 'bad_request');
  assert.deepEqual(TASK_BUILDERS.task_update({ id: 'T-1', handoffTo: 'mac/w2', note: '交给你' }), {
    type: 'agent_task_update', id: 'T-1', status: undefined, note: '交给你', result: undefined, reviewer: undefined,
    handoffTo: ref('mac', 'w2'), ifVersion: undefined,
  });
  assert.throws(() => TASK_BUILDERS.task_update({ id: 'T-1', ifVersion: '3' }), (e) => e.code === 'bad_request');
  assert.throws(() => TASK_BUILDERS.task_review({ id: 'T-1', verdict: 'ok' }), (e) => e.code === 'bad_request');
  assert.deepEqual(TASK_BUILDERS.task_worker({ on: true }), { type: 'agent_task_worker', on: true });
  assert.throws(() => TASK_BUILDERS.task_worker({ on: 'yes' }), (e) => e.code === 'bad_request');
  assert.deepEqual(TASK_BUILDERS.task_suggest({ id: 'T-1' }), { type: 'agent_task_suggest', id: 'T-1' });
  assert.deepEqual(TASK_BUILDERS.suggest_target({}), { type: 'agent_suggest_target', purpose: 'new_session', requirements: undefined });
  assert.throws(() => TASK_BUILDERS.suggest_target({ purpose: 'x' }), (e) => e.code === 'bad_request');
});

test('本机 socket 会发的每个任务请求类型都在 relay 的 AGENT_POLICY 里登记（没登记的 agent_* 会被 relay 丢弃）', () => {
  // 服务端模块 require 之前先把 DB_PATH 指到临时目录（否则 auth.js 会在源码目录建 users.db）
  const dbDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vtu-db-')));
  process.env.DB_PATH = path.join(dbDir, 'users.db');
  const { AGENT_POLICY } = require('../packages/server/agent-messaging.js');
  fs.rmSync(dbDir, { recursive: true, force: true });
  const valid = {
    task_fanout: { title: 'Release', children: [{ key: 'build', title: 'Build' }] }, spawn: { taskId: 'T-1', name: 'Build' },
    task_list: {}, task_get: { id: 'T-1' }, task_create: { title: 't' }, task_claim: { id: 'T-1' }, task_update: { id: 'T-1' },
    task_review: { id: 'T-1', verdict: 'approve' }, task_suggest: { id: 'T-1' }, task_worker: { on: true }, suggest_target: {},
  };
  assert.deepEqual(Object.keys(valid).sort(), [...P.TASK_METHODS].sort(), '每个任务方法都有一组合法参数');
  assert.deepEqual(Object.keys(TASK_BUILDERS).sort(), [...P.TASK_METHODS].sort());
  for (const [method, params] of Object.entries(valid)) {
    const { type } = TASK_BUILDERS[method](params);
    assert.ok(Object.hasOwn(AGENT_POLICY, type), `${type} 没在 AGENT_POLICY 登记`);
  }
});

test('wait 等任务：只给 tasks 默认 task_changed；没给 tasks 时请求与原来逐字一致；until=task_* 必须给 tasks', () => {
  assert.deepEqual(BUILDERS.wait({ tasks: ['T-1', 'T-2'] }),
    { type: 'agent_wait', messages: [], session: null, until: 'task_changed', timeoutMs: 300_000, tasks: ['T-1', 'T-2'] });
  assert.equal(BUILDERS.wait({ tasks: 'T-1', until: 'task_done' }).until, 'task_done');
  assert.deepEqual(BUILDERS.wait({ messages: ['m_1'] }), { type: 'agent_wait', messages: ['m_1'], session: null, until: 'reply', timeoutMs: 300_000 });
  assert.throws(() => BUILDERS.wait({ messages: ['m_1'], until: 'task_done' }), (e) => e.code === 'bad_request');
  assert.throws(() => BUILDERS.wait({}), (e) => e.code === 'bad_request');
});

// ── 只支持消息的 relay（任务看板之前的版本）：任务请求立即 unsupported，消息请求照常转发 ──

const iso = createIsolatedZmx('vtu-');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vtu-')));
after(() => {
  if (iso) iso.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

test('relay_hello 只有 messaging/1：task_* 与带 tasks 的 wait 立即回 unsupported，不发给 relay；消息请求照常转发', { skip: iso ? false : '本机没有 zmx' }, async () => {
  iso.useInProcess();
  process.env.HARE_HOME = path.join(root, 'hare');
  const WebSocket = require('ws');
  const { WsClient } = require('../lib/ws-client');
  const { PtyManager } = require('../lib/pty-manager');
  const { attachMessaging } = require('../lib/messaging');
  const { request } = require('../lib/messaging/client');

  const wss = new WebSocket.Server({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const received = [];
  wss.on('connection', (sock) => {
    sock.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      received.push(msg);
      if (msg.type === 'register') sock.send(JSON.stringify({ type: 'relay_hello', capabilities: ['messaging/1'] }));
      if (msg.type === 'agent_whoami') {
        sock.send(JSON.stringify({ type: 'agent_result', requestId: msg.requestId, result: { ref: 'm/s', principal: 'alice' } }));
      }
    });
  });
  const pty = new PtyManager();
  const client = new WsClient({ url: `ws://127.0.0.1:${wss.address().port}`, machineToken: 't', machineId: 'm', ptyManager: pty, stats: { intervalMs: 60_000 } });
  const socketPath = path.join(root, 'msg.sock');
  const hub = attachMessaging(client, { socketPath });
  await hub.listen();
  client.connect();
  try {
    const reg = await waitFor(() => received.find((m) => m.type === 'register'));
    // session-delta/1 与 doc-sync/2 是 daemon 固有能力，不依赖消息模块或 relay 的任务能力。
    // site/1（直接浏览 HTML，lib/site-files.mts）与消息模块无关：Node 能跑 .mts 才有
    const site = process.features.typescript ? ['site/1'] : [];
    assert.deepEqual(reg.capabilities, ['messaging/1', 'tasks/1', 'msg-push/1', 'spawn/2', 'stats/1', 'session-delta/1', 'show/1', 'doc-sync/2', 'local-docs/1', 'agent-skills/1', 'file-read-id/1', 'stop-result/1', 'zmx-only/1', 'quota/1', 'relay-feed/1', ...site], '挂了消息模块就声明任务、展示、推送和启动 worker 的能力');
    await new Promise((r) => setTimeout(r, 100));   // relay_hello 到达
    const opts = { socketPath, caller: { pane: 'zmx:cc-s', tmuxSession: 'cc-s' } };
    for (const [method, params] of [['task_list', {}], ['task_create', { title: 'x' }], ['suggest_target', {}], ['wait', { tasks: ['T-1'] }]]) {
      const t0 = Date.now();
      await assert.rejects(request(method, params, opts), (e) => e.code === 'unsupported' && /任务看板/.test(e.message), method);
      assert.ok(Date.now() - t0 < 2000, `${method} 应立即返回`);
    }
    assert.ok(!received.some((m) => m.type.startsWith('agent_task') || m.type === 'agent_suggest_target' || m.type === 'agent_wait'),
      '任务请求没有发给 relay');
    const who = await request('whoami', {}, opts);
    assert.equal(who.principal, 'alice', '消息请求照常转发');
  } finally {
    client.disconnect();
    await hub.close();
    pty.destroyAll();
    await new Promise((r) => wss.close(r));
  }
});

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('等待超时');
}
