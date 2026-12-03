// tests/tasks-e2e.test.js
// 任务看板 1a 端到端（docs/agent-tasks.md 7.1 / 7.2 节里要真 daemon / 窗格的那些行）。全部是真组件：
//   真 relay（本进程起 http + ws，真 sql.js 临时库，真 tasks.jsonl 临时数据目录）、真 daemon 子进程
//   （bin/cli.js --daemon start --foreground）、私有 tmux server（tests/helpers/isolated-tmux.js）、
//   真 `hare task …` / `machines` 子进程、真 MCP SDK 客户端、按浏览器协议登录的真 ws 客户端。
// 「agent」= 以某个窗格的身份（TMUX_PANE）跑真 CLI；被派活的会话里是 tests/fixtures/line-agent.js（开括号粘贴、
// 按回车认提交、经真 hooks/status.js 报状态，Stop 时带 last_assistant_message）。
//
// 会话布局（机器 task-a）：
//   cc-boss                alice，sleep（建任务、认领的「agent」）
//   cc-w1 / cc-w2 / cc-w3  alice，line-agent（被派活 / reviewer / relay 重启用例）
//   cc-c1 / cc-c2          alice，sleep（并发认领）
//   cc-shellbox            alice，/bin/sh（普通 shell，永不粘贴）
//   cc-bobs                bob，line-agent（负载投影：bob 只数到它）
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { stopChild } = require('./helpers/stop-child.mts');
const { createIsolatedTmux } = require('./helpers/isolated-tmux');

const tmuxEnv = createIsolatedTmux('vte2e-');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const MCP = path.join(ROOT, 'bin', 'hare-mcp.js');
const STATUS = path.join(ROOT, 'hooks', 'status.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'line-agent.js');
const MACHINE = 'task-a';
const AGENT_SESSIONS = { alice: ['w1', 'w2', 'w3'], bob: ['bobs'] };

const DATA = tmuxEnv ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vte2e-data-'))) : null;
if (DATA) {
  process.env.DB_PATH = path.join(DATA, 'users.db');
  process.env.JWT_SECRET = 'tasks-e2e-secret';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`超时：${what}`);
}

let relay, server, port, app, RelayServer, daemon;
const home = DATA && path.join(DATA, 'home');
const hareHome = DATA && path.join(DATA, 'hare');
const ipcDir = DATA && path.join(DATA, 'ipc');
const panes = {};
const logs = {};

function childEnv(extra = {}) {
  return tmuxEnv.env({
    HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir,
    HARE_MACHINE_ID: undefined, TAILSCALE_SOCKS5: undefined, CLAUDECODE: undefined,
    LANG: 'en_US.UTF-8', ...extra,
  });
}

/** 以某个窗格的身份跑真 CLI（异步：relay 就在本进程里，不能 spawnSync 卡住它）。 */
function cli(pane, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--json'], {
      env: childEnv({ TMUX: tmuxEnv.tmuxEnvValue(), TMUX_PANE: pane }), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out); } catch { /* 非 JSON 输出 */ }
      resolve({ code, json, out, err });
    });
  });
}
const task = (name, args) => cli(panes[name], ['task', ...args]);

/** 人读输出（不带 --json）。 */
function cliText(name, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: childEnv({ TMUX: tmuxEnv.tmuxEnvValue(), TMUX_PANE: panes[name] }), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, out }));
  });
}

/** 以窗格的身份报一次 hook（就是真 agent 的 hook 做的事：经真 hooks/status.js → IPC → daemon）。 */
function hook(name, event, extra = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [STATUS], {
      env: childEnv({ TMUX: tmuxEnv.tmuxEnvValue(), TMUX_PANE: panes[name] }), stdio: ['pipe', 'ignore', 'ignore'],
    });
    child.stdin.end(JSON.stringify({
      hook_event_name: event, session_id: `hook-${name}`, cwd: DATA,
      transcript_path: '/tmp/line-agent/.claude/projects/fixture.jsonl', ...extra,
    }));
    child.on('close', resolve);
  });
}

function request(method, pathname, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {};
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/** 浏览器连接（JWT），收下所有下行消息。 */
async function openBrowser(username, password) {
  const WebSocket = require('ws');
  const token = (await request('POST', '/api/login', { body: { username, password } })).body.token;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
  ws.msgs = [];
  ws.on('message', (d) => ws.msgs.push({ ...JSON.parse(d), _rx: Date.now() }));
  await until(() => ws.msgs.some((m) => m.type === 'whoami'), `${username} 浏览器握手`);
  return ws;
}

const sessionsOf = () => relay.machines.get(MACHINE)?.sessions || [];
const sessionOf = (id) => sessionsOf().find((s) => s.sessionId === id);
const prompts = (name) => (fs.existsSync(logs[name]) ? fs.readFileSync(logs[name], 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [])
  .filter((e) => e.prompt);
const taskOf = (id) => relay._tasks.store.get(id);
const eventKinds = (id) => taskOf(id).events.map((e) => e.kind);

async function checkWorkerDirectory(sessionId, agent, cwd) {
  const starts = fs.readFileSync(logs.starts, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(starts.find(start => start.as === agent).cwd, cwd, 'worker process cwd');
  // new-session can return before its child changes directory. Rescan once the worker has consumed a task.
  relay.refreshSessionLists();
  await until(() => sessionOf(sessionId)?.cwd === cwd && sessionOf(sessionId).agent === agent, 'relay reports the running worker and its cwd');
}

async function startRelay() {
  server = http.createServer(app);
  relay = new RelayServer();
  global.relayServer = relay;
  await relay.initTasks(DATA);          // tasks.jsonl 在临时数据目录（与 users.db 同目录，同 index.js 启动链）
  relay.attachToHttpServer(server);
  await new Promise((r) => server.listen(port || 0, '127.0.0.1', r));
  port = server.address().port;
}

async function stopRelay() {
  relay._agents.stop();
  relay._tasks.stop();
  relay.closeAll();
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
}

before(async () => {
  if (!tmuxEnv) return;
  for (const d of [home, hareHome, ipcDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  // ── relay ──
  const auth = require('../packages/server/auth.js');
  const owners = require('../packages/server/session-owners.js');
  const pins = require('../packages/server/session-pins.js');
  const machineTokens = require('../packages/server/machine-tokens.js');
  ({ app } = require('../packages/server/index.js'));
  ({ RelayServer } = require('../packages/server/relay.js'));
  await auth.createUser('admin', 'admin-pass', 'admin');
  await auth.createUser('alice', 'alice-pass');
  await auth.createUser('bob', 'bob-pass');
  await owners.init();
  await machineTokens.init();
  await pins.init();
  const { machineToken } = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: MACHINE }).code);
  for (const id of ['boss', 'w1', 'w2', 'w3', 'c1', 'c2', 'shellbox']) owners.setOwner(MACHINE, id, 'alice');
  owners.setOwner(MACHINE, 'bobs', 'bob');
  await startRelay();

  // ── 私有 tmux 里的会话 ──
  const base = childEnv();
  logs.spawned = path.join(DATA, 'spawned.log');
  logs.starts = path.join(DATA, 'worker-starts.jsonl');
  for (const harness of ['claude', 'codex', 'opencode']) {
    const q = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(path.join(tmuxEnv.shimDir, harness),
      `#!/bin/sh\nLINE_AGENT_AS=${harness} LINE_AGENT_LOG=${q(logs.spawned)} LINE_AGENT_ARGV_LOG=${q(logs.starts)} exec ${q(process.execPath)} ${q(FIXTURE)} "$@"\n`, { mode: 0o755 });
  }
  const create = (name, command, extraEnv = {}) => {
    const envPrefix = Object.entries(extraEnv).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
    const r = tmuxEnv.tmux(['new-session', '-d', '-s', name, '-x', '160', '-y', '40', envPrefix ? `env ${envPrefix} ${command}` : command],
      { env: base, stdio: 'ignore' });
    assert.equal(r.status, 0, `建会话 ${name} 失败`);
    panes[name] = tmuxEnv.paneOf(name);
  };
  const lineAgent = `${JSON.stringify(process.execPath)} ${JSON.stringify(FIXTURE)}`;
  for (const name of ['boss', 'c1', 'c2']) create(`cc-${name}`, 'sleep 100000');
  for (const name of ['w1', 'w2', 'w3', 'bobs']) {
    logs[name] = path.join(DATA, `${name}.log`);
    create(`cc-${name}`, lineAgent, { LINE_AGENT_LOG: logs[name] });
  }
  create('cc-shellbox', '/bin/sh');
  for (const name of Object.keys(panes)) panes[name.replace(/^cc-/, '')] = panes[name];

  // ── 真 daemon ──
  fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({
    machineId: MACHINE,
    centralServer: { enabled: true, url: `ws://127.0.0.1:${port}/ws`, machineToken, machineId: MACHINE },
    // 这条测的是 tmux 机器：默认后端已是 zmx（docs/terminal-backends.md），显式选 tmux
    terminal: { backend: 'tmux' },
  }), { mode: 0o600 });
  const daemonLog = fs.openSync(path.join(DATA, 'daemon.log'), 'a');
  daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: base, stdio: ['ignore', daemonLog, daemonLog] });
  fs.closeSync(daemonLog);

  await until(() => relay.machines.get(MACHINE)?.capabilities?.includes('tasks/1'), 'daemon 连上并声明 tasks/1');
  await until(() => ['w1', 'w2', 'w3', 'bobs'].every((id) => sessionOf(id)?.phase === 'idle' && sessionOf(id)?.agent === 'claude'),
    'line-agent 启动后上报 idle');
  await until(() => sessionOf('shellbox') && sessionOf('boss') && sessionOf('c1') && sessionOf('c2'), '其余会话上报');
});

after(async () => {
  if (!tmuxEnv) return;
  if (daemon) await stopChild(daemon);
  if (relay) await stopRelay();
  tmuxEnv.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const skip = tmuxEnv ? false : '本机没有 tmux';

test('hare_spawn starts a worker on a private socket, reserves quota before dispatch and keeps it after completion', { skip }, async (t) => {
  const auth = require('../packages/server/auth.js');
  const { maxAutoWorkers, defaultHarness } = auth.orchestrationSettings('alice');
  t.after(() => auth.updateProfile('alice', { maxAutoWorkers, defaultHarness }));
  await auth.updateProfile('alice', { maxAutoWorkers: 1, defaultHarness: 'codex' });
  const alice = await openBrowser('alice', 'alice-pass');
  t.after(() => alice.close());
  const firstWorkerReport = (id) => alice.msgs.filter(m => m.type === 'active_sessions')
    .flatMap(m => m.sessions).find(s => s.sessionId === id);
  const previousTasks = new Set(relay._tasks.store.all().map(task => task.id));
  const previousWorkers = new Set(relay._workerSpawns.workers.keys());
  try {
    const migrate = await cli(panes.boss, ['agents', 'migrate', `${MACHINE}/w1`]);
    assert.equal(migrate.json.error.code, 'migration_agents_disabled');
    const first = await task('boss', ['new', '-t', 'first worker', '--review', 'none']);
    const second = await task('boss', ['new', '-t', 'second worker', '--review', 'none']);
    const firstId = first.json.task.id;
    const secondId = second.json.task.id;
    const launched = await task('boss', ['spawn', firstId]);
    assert.equal(launched.code, 0, launched.out + launched.err);
    const { sessionId } = launched.json.worker;
    assert.equal(launched.json.worker.machineId, MACHINE);
    const denied = await task('boss', ['spawn', secondId]);
    assert.equal(denied.json.error.code, 'worker_limit');
    await until(() => taskOf(firstId).status === 'in_progress', 'worker received task');
    await until(() => prompts('spawned').some(e => e.prompt.includes(`task="${firstId}"`)), 'worker consumed the assigned task');
    await checkWorkerDirectory(sessionId, 'codex', home);
    await until(() => alice.msgs.some(m => m.type === 'active_sessions' && m.sessions.some(s => s.sessionId === sessionId && s.autoSpawned)),
      'browser received the automatic worker marker');
    assert.equal(firstWorkerReport(sessionId).cwd, home);
    const pane = tmuxEnv.paneOf(`cc-${sessionId}`);
    assert.equal((await cli(pane, ['task', 'done', firstId])).json.task.status, 'done');
    await until(() => sessionOf(sessionId)?.phase === 'idle', 'reusable worker');
    alice.send(JSON.stringify({ type: 'assign_task', auto: true, requestId: 'auto-worker', taskId: secondId }));
    await until(() => taskOf(secondId).status === 'in_progress', 'auto worker reused');
    assert.equal(taskOf(secondId).assignee.sessionId, sessionId);
    assert.equal((await cli(pane, ['task', 'done', secondId])).json.task.status, 'done');
    alice.send(JSON.stringify({ type: 'stop_terminal', machineId: MACHINE, sessionId }));
    await until(() => !sessionOf(sessionId), 'explicit stop frees the quota');
    alice.send(JSON.stringify({ type: 'create_task', requestId: 'launch-auto', title: 'automatic worker',
      assign: 'auto', reviewer: null, requirements: { machine: MACHINE, agent: 'claude', cwd: DATA } }));
    const automatic = await until(() => alice.msgs.find(m => m.type === 'task_result' && m.requestId === 'launch-auto'), 'create automatic task');
    const active = await until(() => taskOf(automatic.task.id).status === 'in_progress' && taskOf(automatic.task.id), 'automatic launch and dispatch');
    assert.notEqual(active.assignee.sessionId, sessionId);
    assert.equal(active.assignee.agent, 'claude');
    await until(() => prompts('spawned').some(e => e.prompt.includes(`task="${automatic.task.id}"`)), 'second worker consumed the assigned task');
    await checkWorkerDirectory(active.assignee.sessionId, 'claude', DATA);
    const automaticPane = tmuxEnv.paneOf(`cc-${active.assignee.sessionId}`);
    assert.equal((await cli(automaticPane, ['task', 'done', automatic.task.id])).json.task.status, 'done');
    assert.equal(firstWorkerReport(active.assignee.sessionId).cwd, DATA);
    const starts = fs.readFileSync(logs.starts, 'utf8').trim().split('\n').map(JSON.parse);
    assert.deepEqual(starts.map(({ as, cwd }) => [as, cwd]), [['codex', home], ['claude', DATA]]);
    alice.send(JSON.stringify({ type: 'stop_terminal', machineId: MACHINE, sessionId: active.assignee.sessionId }));
    await until(() => !sessionOf(active.assignee.sessionId), 'second worker stopped');
  } finally {
    // A failed assertion must not leave an auto task spawning more sessions during the load tests.
    for (const task of relay._tasks.store.all()) {
      if (previousTasks.has(task.id) || !task.auto || ['done', 'canceled'].includes(task.status)) continue;
      const [browserId] = [...relay.browsers].find(([, b]) => b.user.username === 'alice');
      // Cancel synchronously so a delivery receipt cannot advance the version between read and update.
      relay.handleBrowserMessage(browserId, JSON.stringify({ type: 'update_task', taskId: task.id, ifVersion: task.version, status: 'canceled' }));
      assert.equal(taskOf(task.id).status, 'canceled');
    }
    for (const [key, worker] of [...relay._workerSpawns.workers]) {
      if (previousWorkers.has(key)) continue;
      alice.send(JSON.stringify({ type: 'stop_terminal', machineId: worker.machineId, sessionId: worker.sessionId }));
      await until(() => !relay._workerSpawns.workers.has(key) && !sessionOf(worker.sessionId), 'remove this test’s worker');
    }
  }
});

async function checkWorkerStartupFailure(t, retainPane) {
  const cwd = fs.mkdtempSync(path.join(home, 'worker-'));
  const marker = path.join(cwd, 'pane');
  const release = path.basename(cwd);
  const shim = path.join(tmuxEnv.shimDir, 'tmux');
  fs.copyFileSync(shim, shim + '.original');
  // Pause the real pane before its startup shell runs. Only new-session in this cwd
  // gets the wrapper; tmux still receives the original shell arguments and script.
  fs.writeFileSync(path.join(cwd, 'hold-worker-start'), [
    '#!/bin/sh',
    'printf %s "$TMUX_PANE" > ./pane',
    'env -u TMUX tmux -S "${TMUX%,*,*}" wait-for "$(basename "$PWD")" || exit 1',
    'if [ -f ./exit-before-ready ]; then exit 1; fi',
    'exec /bin/sh "$@"',
  ].join('\n') + '\n', { mode: 0o755 });
  fs.writeFileSync(shim + '.gate', [
    '#!/bin/bash',
    'args=("$@")',
    'for i in "${!args[@]}"; do',
    '  if [[ ${args[i]} == -c && -x ${args[i+1]}/hold-worker-start ]]; then gate=${args[i+1]}/hold-worker-start; fi',
    '  if [[ -n $gate && ${args[i]} == /bin/sh ]]; then args[i]=$gate; break; fi',
    'done',
    'exec "$0.original" "${args[@]}"',
  ].join('\n') + '\n', { mode: 0o755 });
  fs.renameSync(shim + '.gate', shim);
  t.after(() => {
    tmuxEnv.tmux(['wait-for', '-S', release]);
    fs.copyFileSync(shim + '.original', shim + '.restored');
    fs.renameSync(shim + '.restored', shim);
  });

  const alice = await openBrowser('alice', 'alice-pass');
  t.after(() => alice.close());
  const machine = relay.machines.get(MACHINE).ws;
  const replies = [];
  function recordLaunch(raw) {
    const m = JSON.parse(raw);
    if (m.type === 'worker_launched' || (m.type === 'pty_error' && m.action === 'launch_worker')) replies.push(m);
  }
  machine.on('message', recordLaunch);
  t.after(() => machine.off('message', recordLaunch));
  alice.send(JSON.stringify({ type: 'create_task', requestId: 'closed-pane', title: 'worker startup',
    assign: 'auto', reviewer: null, requirements: { machine: MACHINE, agent: 'codex', cwd } }));
  const { task: created } = await until(() => alice.msgs.find(m => m.type === 'task_result' && m.requestId === 'closed-pane'), 'create worker task');
  const pane = await until(() => fs.existsSync(marker) && fs.readFileSync(marker, 'utf8'), 'worker reached its readiness client');
  const worker = [...relay._workerSpawns.workers.values()].find(w => w.taskId === created.id);
  assert.equal(tmuxEnv.paneOf(`cc-${worker.sessionId}`), pane);
  machine.send(JSON.stringify({ type: 'launch_worker', sessionId: worker.sessionId, agent: 'codex', cwd }));
  machine.send(JSON.stringify({ type: 'scan_active' }));
  async function readMarker(requestId) {
    alice.send(JSON.stringify({ type: 'read_file', machineId: MACHINE, path: marker, requestId }));
    const reply = await until(() => alice.msgs.find(m => m.type === 'file_content' && m.requestId === requestId), requestId);
    assert.equal(reply.content, pane);
  }
  await readMarker('read while the worker is waiting');
  const earlyReply = replies.find(m => m.sessionId === worker.sessionId);
  const prematureSession = sessionOf(worker.sessionId);
  if (retainPane) {
    const retained = tmuxEnv.tmux(['set-option', '-w', '-t', pane, 'remain-on-exit', 'on']);
    assert.equal(retained.status, 0, retained.stderr);
    fs.writeFileSync(path.join(cwd, 'exit-before-ready'), '');
    const released = tmuxEnv.tmux(['wait-for', '-S', release]);
    assert.equal(released.status, 0, released.stderr);
  } else {
    const killed = tmuxEnv.tmux(['kill-pane', '-t', pane]);
    assert.equal(killed.status, 0, killed.stderr);
  }
  const failure = await until(() => taskOf(created.id).events.find(e => e.kind === 'dispatch_failed'), 'closed pane rejected the launch');
  assert.equal(earlyReply, undefined, 'launch must still be pending when the daemon handles the first read');
  assert.equal(prematureSession, undefined, 'a scan must not publish the pending worker');
  assert.equal(failure.code, 'spawn_failed');
  const reply = await until(() => replies.find(m => m.sessionId === worker.sessionId), 'worker launch reply');
  assert.equal(reply.code, 'spawn_failed');
  assert.equal(relay._workerSpawns.marked(MACHINE, worker.sessionId), false);
  assert.notEqual(tmuxEnv.tmux(['has-session', '-t', `=cc-${worker.sessionId}`]).status, 0);
  await readMarker('read after the failed launch');
}

test('hare_spawn releases the reservation when a pane closes before readiness and keeps the daemon responsive',
  { skip }, t => checkWorkerStartupFailure(t, false));
test('hare_spawn rejects and removes a retained dead pane without publishing it',
  { skip }, t => checkWorkerStartupFailure(t, true));

test('人在看板上派活 → 粘进 line-agent 窗格（kind="assign" from="alice"）→ 送达即 in_progress → Stop 自动回复记成 report，不生成回发消息', { skip }, async () => {
  const alice = await openBrowser('alice', 'alice-pass');
  try {
    alice.send(JSON.stringify({
      type: 'create_task', requestId: 'r1', title: '把训练跑通', body: '在 L20 上跑一遍', priority: 'P1',
      assign: { machineId: MACHINE, sessionId: 'w1' }, reviewer: null,
    }));
    const created = await until(() => alice.msgs.find((m) => m.type === 'task_result' && m.requestId === 'r1'), 'create_task 回执');
    const id = created.task.id;
    const mid = await until(() => taskOf(id).dispatch?.messageId, '派活消息');
    const got = await until(() => prompts('w1').find((e) => e.prompt.includes(mid)), 'w1 窗格收到派活');
    assert.ok(got.prompt.includes(`<hare-message id="${mid}" task="${id}" kind="assign" from="alice">`), got.prompt);
    assert.ok(got.prompt.includes(`# ${id} 把训练跑通（P1）`));
    assert.ok(got.prompt.includes(`hare task done ${id}`));
    assert.equal(prompts('w1').filter((e) => e.prompt.includes(mid)).length, 1, '只提交一次');

    await until(() => taskOf(id).status === 'in_progress', '送达后转 in_progress');
    const report = await until(() => taskOf(id).events.find((e) => e.kind === 'report'), 'Stop 自动回复记成 report');
    assert.match(report.text, /^（自动回复）自动回复：我看完了 \d+ 字$/);
    assert.equal(report.actor, `alice@${MACHINE}/w1`);
    // 派活消息的回复不生成回给任何会话的消息：消息库里没有以它为 replyTo 的消息
    const all = [...relay._agents.store.forSession(MACHINE, 'w1'), ...relay._agents.store.forSession(MACHINE, 'boss')];
    assert.ok(!all.some((m) => m.replyTo === mid), '没有生成回发消息');
    const shown = await task('boss', ['show', id]);
    assert.equal(shown.json.task.status, 'in_progress');
    assert.deepEqual(shown.json.task.assignee.sessionId, 'w1');

    // w1 自己（以它的窗格身份）完成
    const done = await task('w1', ['done', id, '-m', '跑通了']);
    assert.equal(done.code, 0, done.out + done.err);
    assert.equal(done.json.task.status, 'done');
    assert.equal(done.json.task.result, '跑通了');
  } finally {
    alice.close();
  }
});

test('派给普通 shell 会话：dispatch_failed、任务回 todo 且 assignee 清空，shell 窗格里没有任何字符', { skip }, async () => {
  const before = tmuxEnv.capture(panes.shellbox);
  const r = await task('boss', ['new', '-t', '不该进 shell', '--assign', `${MACHINE}/shellbox`, '--review', 'none']);
  assert.equal(r.code, 0, r.out + r.err);
  const id = r.json.task.id;
  await until(() => eventKinds(id).includes('dispatch_failed'), 'dispatch_failed');
  const t = taskOf(id);
  assert.equal(t.status, 'todo');
  assert.equal(t.assignee, null);
  assert.match(t.events.find((e) => e.kind === 'dispatch_failed').text, /not_agent/);
  await sleep(500);
  assert.equal(tmuxEnv.capture(panes.shellbox), before, 'shell 窗格内容前后一致');
  assert.equal((await task('boss', ['cancel', id])).json.task.status, 'canceled');
});

test('relay 在「派活已发出、未送达」时重启：任务从 tasks.jsonl 恢复，同一 messageId 重发，窗格里只出现一次', { skip }, async () => {
  // w3 进入 running（真 agent 收到一轮输入时的 hook），派活只能排队
  await hook('w3', 'UserPromptSubmit', { prompt: '手头的活' });
  await until(() => sessionOf('w3')?.phase === 'running', 'w3 running');
  const r = await task('boss', ['new', '-t', '重启也不丢', '--assign', `${MACHINE}/w3`, '--review', 'none']);
  assert.equal(r.code, 0, r.out + r.err);
  const id = r.json.task.id;
  const mid = taskOf(id).dispatch.messageId;
  await until(() => relay._agents.store.get(mid)?.status === 'queued' && relay._agents.store.get(mid).reason, '目标机回 msg_deferred');
  assert.equal(taskOf(id).dispatch.delivered, false);

  await stopRelay();
  await startRelay();
  assert.equal(taskOf(id).status, 'todo', '任务从 tasks.jsonl 恢复');
  assert.equal(taskOf(id).dispatch.messageId, mid);
  // daemon 按退避重连（第一次 0.5–1 秒，lib/reconnect-backoff.mts）；relay 按同一 messageId 重建派活消息并重发
  await until(() => relay._agents.store.get(mid), '重连后用同一 messageId 重发', 20000);
  assert.equal(relay._agents.store.get(mid).taskId, id);
  assert.equal(prompts('w3').filter((e) => e.prompt.includes(mid)).length, 0, '还在 running，没粘');

  await hook('w3', 'Stop');                         // 那一轮结束 → idle → 投递
  await until(() => prompts('w3').some((e) => e.prompt.includes(mid)), 'w3 收到派活');
  await until(() => taskOf(id).status === 'in_progress', '送达后 in_progress');
  await sleep(2500);                                // 再等一个投递重试周期，确认不会再粘一次
  assert.equal(prompts('w3').filter((e) => e.prompt.includes(mid)).length, 1, '窗格里只出现一次');
  assert.equal((await task('w3', ['done', id])).json.task.status, 'done');
});

test('reviewer 流程：提交 review → reviewer 窗格收到 kind="review" → 打回 → 认领者窗格收到 kind="changes" → 再提交 → 通过；认领者不能审自己', { skip }, async () => {
  const r = await task('boss', ['new', '-t', '要审的活', '--assign', `${MACHINE}/w1`, '--review', `${MACHINE}/w2`]);
  assert.equal(r.code, 0, r.out + r.err);
  const id = r.json.task.id;
  await until(() => taskOf(id).status === 'in_progress', 'w1 收到派活');
  // agent 发起的派活：from 是发起会话
  assert.ok(prompts('w1').some((e) => e.prompt.includes(`task="${id}" kind="assign" from="${MACHINE}/boss"`)));

  const submit = await task('w1', ['review', id, '-m', '请过目']);
  assert.equal(submit.json.task.status, 'in_review', submit.out + submit.err);
  await until(() => prompts('w2').some((e) => e.prompt.includes(`task="${id}" kind="review"`)), 'w2 收到 review 请求');

  const self = await task('w1', ['approve', id]);
  assert.equal(self.code, 1);
  assert.equal(self.json.error.code, 'bad_transition');

  const reject = await task('w2', ['reject', id, '-m', '日志里少了 loss 曲线']);
  assert.equal(reject.json.task.status, 'in_progress', reject.out + reject.err);
  const changes = await until(() => prompts('w1').find((e) => e.prompt.includes(`task="${id}" kind="changes"`)), 'w1 收到打回');
  assert.ok(changes.prompt.includes('日志里少了 loss 曲线'));

  await until(() => sessionOf('w1')?.phase === 'idle', 'w1 回到 idle');
  assert.equal((await task('w1', ['review', id])).json.task.status, 'in_review');
  await until(() => prompts('w2').filter((e) => e.prompt.includes(`task="${id}" kind="review"`)).length === 2, 'w2 再次收到 review 请求');
  const ok = await task('w2', ['approve', id, '-m', '可以']);
  assert.equal(ok.json.task.status, 'done');
  const kinds = eventKinds(id);
  for (const k of ['review_requested', 'changes_requested', 'approved']) assert.ok(kinds.includes(k), `${k} in ${kinds}`);
  assert.ok(kinds.indexOf('changes_requested') < kinds.lastIndexOf('review_requested'));
});

test('「接活」会话 idle 时 auto 任务约 2 秒内派出；没标接活的 idle 会话不派', { skip }, async () => {
  const on = await task('w1', ['worker', 'on']);
  assert.equal(on.code, 0, on.out + on.err);
  assert.deepEqual(on.json, { machineId: MACHINE, sessionId: 'w1', on: true });
  await until(() => ['w1', 'w2'].every((s) => sessionOf(s)?.phase === 'idle'), 'w1 / w2 idle');
  try {
    const t0 = Date.now();
    const r = await task('boss', ['new', '-t', '谁空谁接', '--assign', 'auto', '--review', 'none']);
    assert.equal(r.code, 0, r.out + r.err);
    const id = r.json.task.id;
    assert.equal(r.json.task.auto, true);
    await until(() => taskOf(id).assignee, '自动指派', 6000);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 4000, `自动指派耗时 ${elapsed}ms（防抖 2 秒）`);
    assert.equal(taskOf(id).assignee.sessionId, 'w1', '只派给接活的会话');
    await until(() => prompts('w1').some((e) => e.prompt.includes(`task="${id}" kind="assign"`)), 'w1 收到自动派活');
    assert.ok(!prompts('w2').some((e) => e.prompt.includes(`task="${id}"`)), 'w2 没标接活，不派');
    assert.equal((await task('w1', ['done', id])).json.task.status, 'done');
  } finally {
    await task('w1', ['worker', 'off']);
  }
});

test('两个会话同时认领同一个任务：恰好一个成功，另一个 conflict 并带赢家；version 只加 1', { skip }, async () => {
  const r = await task('boss', ['new', '-t', '抢一个']);
  const id = r.json.task.id;
  const v0 = taskOf(id).version;
  const [a, b] = await Promise.all([task('c1', ['claim', id]), task('c2', ['claim', id])]);
  const wins = [a, b].filter((x) => x.code === 0);
  const loses = [a, b].filter((x) => x.code !== 0);
  assert.equal(wins.length, 1, `${a.out}${a.err}\n${b.out}${b.err}`);
  assert.equal(loses[0].json.error.code, 'conflict');
  const winner = wins[0].json.task.assignee.sessionId;
  assert.ok(['c1', 'c2'].includes(winner));
  assert.equal(loses[0].json.error.assignee.sessionId, winner, 'conflict 带赢家');
  assert.equal(taskOf(id).version, v0 + 1);
  // 赢家已有进行中的任务：claim --next 默认 busy
  const busy = await task(winner, ['claim', '--next']);
  assert.equal(busy.json.error.code, 'busy');
  assert.deepEqual(busy.json.error.tasks, [id], 'busy 带上在做的任务号');
  assert.equal((await task(winner, ['release', id, '-m', '不做了'])).json.task.status, 'todo');
  assert.equal((await task('boss', ['cancel', id])).json.task.status, 'canceled');
});

test('fan-out dispatches a task tree across private panes, rejects a cycle and unlocks an automatic worker after relay restart', { skip }, async () => {
  const lane = sessionId => `${MACHINE}/${sessionId}`;
  const children = [
    { key: 'check', title: 'Check', assignTo: lane('w1') },
    { key: 'release', title: 'Release', assignTo: 'auto', blockedBy: ['check'] },
  ];
  await task('w2', ['worker', 'on']);
  try {
    const cycle = await task('w3', ['fanout', '-t', 'Cycle', '--children', JSON.stringify([
      { ...children[0], blockedBy: ['release'] }, children[1],
    ])]);
    assert.equal(cycle.json.error.code, 'dependency_cycle', cycle.out + cycle.err);
    const made = await task('w3', ['fanout', '-t', 'Delivery', '--children', JSON.stringify(children)]);
    assert.equal(made.code, 0, made.out + made.err);
    const { parent, tasks: [check, release] } = made.json;
    await until(() => taskOf(check.id).status === 'in_progress', 'first worker receives its assignment');
    assert.deepEqual(taskOf(release.id).blockedBy, [check.id]);
    assert.equal(taskOf(release.id).dispatch, null);
    await stopRelay();
    await startRelay();
    await until(() => sessionOf('w2')?.phase === 'idle', 'daemon reconnects to the relay');
    assert.equal(taskOf(release.id).parentId, parent.id);

    const ids = [check.id, release.id];
    const all = task('w3', ['wait', ...ids, '--until', 'all', '--timeout', '20']);
    const any = task('c1', ['wait', ...ids, '--until', 'any', '--timeout', '20']);
    assert.equal((await task('w1', ['done', check.id, '-m', 'checks passed'])).code, 0);
    const one = await any;
    assert.equal(one.json.task.result, 'checks passed', one.out + one.err);
    await until(() => taskOf(release.id).status === 'in_progress', 'automatic worker receives unblocked task');
    assert.equal(taskOf(release.id).assignee.sessionId, 'w2');
    assert.equal((await task('w2', ['done', release.id, '-m', 'released'])).code, 0);
    const both = await all;
    assert.deepEqual(both.json.tasks.map(t => t.result), ['checks passed', 'released'], both.out + both.err);
    await until(() => prompts('w3').find(p => p.prompt.includes(`task="${parent.id}" kind="status"`)
      && p.prompt.includes('checks passed') && p.prompt.includes('released')), 'coordinator receives both results');
    assert.equal((await task('w3', ['done', parent.id])).code, 0);
  } finally {
    await task('w2', ['worker', 'off']);
  }
});

test('MCP：官方 SDK 客户端连 bin/hare-mcp.js，编排工具登记；接活 / 建任务 / 查 / 列 / 推荐 / 等任务变化走通', { skip }, async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'hare-tasks-e2e', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [MCP], stderr: 'pipe',
    env: childEnv({ TMUX: tmuxEnv.tmuxEnvValue(), TMUX_PANE: panes.boss }),
  }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'hare_annotation', 'hare_ask', 'hare_inbox', 'hare_list_sessions', 'hare_migrate', 'hare_read_output', 'hare_reply', 'hare_send', 'hare_show', 'hare_spawn', 'hare_suggest_target',
      'hare_task_claim', 'hare_task_create', 'hare_task_fanout', 'hare_task_get', 'hare_task_list', 'hare_task_review', 'hare_task_update',
      'hare_task_worker', 'hare_wait', 'hare_whoami',
    ]);
    for (const t of tools.filter((x) => x.name.startsWith('hare_task_'))) {
      assert.match(t.description, /跨机器、跨 agent 的工作项/, t.name);
      assert.match(t.description, /自己拆步骤请继续用你自己的任务清单/, t.name);
    }
    for (const on of [true, false]) {
      const worker = await client.callTool({ name: 'hare_task_worker', arguments: { on } });
      assert.equal(worker.structuredContent.on, on);
    }
    const created = await client.callTool({ name: 'hare_task_create', arguments: { title: '来自 MCP', body: '正文', priority: 'P0', requirements: { agent: 'claude' } } });
    assert.ok(!created.isError, JSON.stringify(created.structuredContent));
    const id = created.structuredContent.task.id;
    assert.equal(created.structuredContent.task.createdBy.ref.sessionId, 'boss');
    const got = await client.callTool({ name: 'hare_task_get', arguments: { id } });
    assert.equal(got.structuredContent.task.title, '来自 MCP');
    const list = await client.callTool({ name: 'hare_task_list', arguments: { query: '来自 MCP' } });
    assert.deepEqual(list.structuredContent.tasks.map((t) => t.id), [id]);

    const target = await client.callTool({ name: 'hare_suggest_target', arguments: { purpose: 'new_session' } });
    const m = target.structuredContent.machines.find((x) => x.machineId === MACHINE);
    assert.ok(m && Array.isArray(m.reasons) && Array.isArray(m.blockers));
    const forTask = await client.callTool({ name: 'hare_suggest_target', arguments: { taskId: id } });
    assert.ok(Array.isArray(forTask.structuredContent.sessions));
    assert.ok(forTask.structuredContent.sessions.some((s) => s.sessionId === 'w2' && !s.blockers.length), '空闲的 claude 会话是候选');

    const timedOut = await client.callTool({ name: 'hare_wait', arguments: { tasks: [id], timeout: 1 } });
    assert.equal(timedOut.structuredContent.status, 'timeout');
    assert.equal(timedOut.structuredContent.tasks[0].id, id);
    const waiting = client.callTool({ name: 'hare_wait', arguments: { tasks: [id], until: 'task_changed', timeout: 20 } });
    await sleep(500);
    assert.equal((await task('boss', ['note', id, '-m', '有进展'])).code, 0);
    const changed = await waiting;
    assert.equal(changed.structuredContent.status, 'task_changed');
    assert.equal(changed.structuredContent.task.lastEvent.kind, 'note');

    const bad = await client.callTool({ name: 'hare_task_review', arguments: { id, verdict: 'approve' } });
    assert.equal(bad.isError, true);
    assert.equal(bad.structuredContent.error.code, 'bad_transition');
    const canceled = await client.callTool({ name: 'hare_task_update', arguments: { id, status: 'canceled' } });
    assert.equal(canceled.structuredContent.task.status, 'canceled');
  } finally {
    await client.close();
  }
});

test('ls / machines：list_sessions 带任务号与负载；machines 显示负载与 agent 版本，--suggest 给排序与理由', { skip }, async () => {
  await until(() => relay.machines.get(MACHINE)?.stats, 'daemon 上报 machine_stats', 20000);
  const r = await task('boss', ['new', '-t', '在做的', '--assign', `${MACHINE}/w2`, '--review', 'none']);
  const id = r.json.task.id;
  await until(() => taskOf(id).status === 'in_progress', 'w2 在做');

  const ls = await cli(panes.boss, ['msg', 'ls']);
  assert.equal(ls.json.sessions.find((s) => s.sessionId === 'w2').task, id);
  assert.equal(ls.json.sessions.find((s) => s.sessionId === 'w1').task, null);
  const mach = ls.json.machines.find((m) => m.machineId === MACHINE);
  assert.equal(mach.tasks, true);
  assert.equal(mach.load.agentSessions, AGENT_SESSIONS.alice.length, 'alice 只数到自己的 agent 会话');
  assert.equal(mach.load.cpu.cores, os.cpus().length);

  const machines = await cli(panes.boss, ['machines']);
  assert.equal(machines.code, 0, machines.out + machines.err);
  assert.equal(machines.json.machines[0].machineId, MACHINE);
  const text = await cliText('boss', ['machines']);
  assert.equal(text.code, 0, text.out);
  assert.match(text.out, new RegExp(`^${MACHINE}  CPU \\d+%/${os.cpus().length}核`, 'm'));
  assert.match(text.out, /会话 3（跑 \d \/ 闲 \d \/ 等 \d）/);

  const suggest = await cliText('boss', ['machines', '--suggest', 'new']);
  assert.equal(suggest.code, 0, suggest.out);
  assert.match(suggest.out, new RegExp(` 1\\. ${MACHINE} +\\d+ 分  .*CPU 空闲`));
  const blocked = await cli(panes.boss, ['machines', '--suggest', 'task', '--gpu', '999999999']);
  assert.ok(blocked.json.machines[0].blockers.length > 0, '硬条件不满足的写进 blockers');
  assert.equal((await task('w2', ['done', id])).json.task.status, 'done');
});

test('负载经真 relay 到浏览器：machine_list / machine_stats 的 load 只数这个人看得见的会话', { skip }, async () => {
  const alice = await openBrowser('alice', 'alice-pass');
  const bob = await openBrowser('bob', 'bob-pass');
  try {
    const listOf = (b) => b.msgs.find((m) => m.type === 'machine_list');
    for (const [b, who] of [[alice, 'alice'], [bob, 'bob']]) {
      const entry = (await until(() => listOf(b), `${who} 的 machine_list`)).machines.find((m) => m.machineId === MACHINE);
      assert.ok(entry.stats, 'machine_list 带上了负载');
      assert.equal(entry.stats.cpu.cores, os.cpus().length);
      assert.equal(entry.load.agentSessions, AGENT_SESSIONS[who].length, `${who} 只数自己的会话`);
      assert.ok(entry.capabilities.includes('stats/1') && entry.capabilities.includes('tasks/1'));
    }
    // 下一次 machine_stats 推送（变化才发、60 秒保底）同样按看的人投影
    const t0 = Date.now();
    const [sa, sb] = await Promise.all([alice, bob].map((b) => until(() => b.msgs.find((m) => m.type === 'machine_stats' && m._rx >= t0),
      'machine_stats 推送', 75_000)));
    assert.equal(sa.load.agentSessions, AGENT_SESSIONS.alice.length);
    assert.equal(sb.load.agentSessions, AGENT_SESSIONS.bob.length);
    assert.equal(sb.stats.cpu.cores, os.cpus().length);
  } finally {
    alice.close();
    bob.close();
  }
});
