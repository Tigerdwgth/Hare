// tests/spawn-e2e.test.js
// 会话新开会话（`hare msg spawn` / hare_spawn，packages/server/worker-spawns.mts）与机器负载的端到端。全部是真组件：
//   真 relay（本进程起 http + ws，真 sql.js 临时库）、真 daemon 子进程（bin/cli.js --daemon start --foreground）、私有 zmx 目录、
//   真 CLI 子进程、按浏览器协议登录的真 ws 客户端。
// 「agent」= 以某个窗格的身份（ZMX_SESSION）跑真 CLI；会话里跑的是 tests/fixtures/line-agent.js（开括号粘贴、
// 按回车认提交、经真 hooks/status.js 报状态，Stop 时带 last_assistant_message）。
// 新开的那些像真 agent 一样，做完第一轮之前不报空闲。
//
// 会话布局（机器 spawn-a）：
//   cc-boss   alice，line-agent（新开会话的那个）
//   cc-w1     alice，line-agent
//   cc-bobs   bob，line-agent（负载投影：bob 只数到它）
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { stopChild } = require('./helpers/stop-child.mts');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const zx = createIsolatedZmx('vse2e-');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const STATUS = path.join(ROOT, 'hooks', 'status.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'line-agent.js');
const MACHINE = 'spawn-a';

/** 每个人的 agent 会话数。 */
const AGENT_SESSIONS = { alice: 2, bob: 1 };

const DATA = zx ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vse2e-data-'))) : null;
if (DATA) {
  process.env.DB_PATH = path.join(DATA, 'users.db');
  process.env.JWT_SECRET = 'spawn-e2e-secret';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** what 可以是函数：超时时才求值，用来把当时的状态写进报错。 */
async function until(pred, what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`超时：${typeof what === 'function' ? what() : what}`);
}

let relay, server, port, app, RelayServer, daemon;
const home = DATA && path.join(DATA, 'home');
const hareHome = DATA && path.join(DATA, 'hare');
const ipcDir = DATA && path.join(DATA, 'ipc');
const panes = {};
const logs = {};

function childEnv(extra = {}) {
  return zx.env({
    HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir,
    HARE_MACHINE_ID: undefined, TAILSCALE_SOCKS5: undefined, CLAUDECODE: undefined,
    SHELL: '/bin/sh', ENV: undefined, BASH_ENV: undefined,
    PATH: path.join(DATA, 'bin') + ':' + process.env.PATH, LANG: 'en_US.UTF-8', ...extra,
  });
}

/** 以某个窗格的身份跑真 CLI（异步：relay 就在本进程里，不能 spawnSync 卡住它）。 */
function cli(pane, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--json'], {
      env: childEnv({ ZMX_DIR: zx.dir, ZMX_SESSION: pane }), stdio: ['ignore', 'pipe', 'pipe'],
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
/** boss 新开一个会话。 */
const spawnSession = (name, text, ...rest) => cli(panes.boss, ['msg', 'spawn', name, '-m', text, ...rest]);

/** 人读输出（不带 --json）。 */
function cliText(name, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: childEnv({ ZMX_DIR: zx.dir, ZMX_SESSION: panes[name] }), stdio: ['ignore', 'pipe', 'pipe'],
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
      env: childEnv({ ZMX_DIR: zx.dir, ZMX_SESSION: panes[name] }), stdio: ['pipe', 'ignore', 'ignore'],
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

function workerPane(sessionId) {
  const { parseListLine } = require('../lib/terminal/zmx-backend.mts');
  return zx.zmx(['list']).stdout.split('\n').map(parseListLine).find(e => e && e.name === 'cc-' + sessionId).real;
}

/** 新会话的 agent 拿到了要做的事，只拿到一次。 */
async function toldOnce(text, log = 'spawned') {
  await until(() => prompts(log).some((e) => e.prompt.includes(text)), `「${text}」交给新会话`);
  assert.equal(prompts(log).filter((e) => e.prompt.includes(text)).length, 1);
}
async function stop(browser, sessionId) {
  await until(() => sessionOf(sessionId)?.phase === 'idle', sessionId + ' 做完这一轮');
  browser.send(JSON.stringify({ type: 'stop_terminal', machineId: MACHINE, sessionId }));
  await until(() => !sessionOf(sessionId) && !relay._workerSpawns.marked(MACHINE, sessionId), sessionId + ' 停掉');
}

async function startRelay() {
  server = http.createServer(app);
  relay = new RelayServer();
  global.relayServer = relay;
  relay.initSpawns(DATA);          // 与 users.db 同目录，同 index.js 启动链
  relay.attachToHttpServer(server);
  await new Promise((r) => server.listen(port || 0, '127.0.0.1', r));
  port = server.address().port;
}

async function stopRelay() {
  relay._agents.stop();
  relay.closeAll();
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
}

before(async () => {
  if (!zx) return;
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
  for (const id of ['boss', 'w1']) owners.setOwner(MACHINE, id, 'alice');
  owners.setOwner(MACHINE, 'bobs', 'bob');
  await startRelay();

  // ── 私有 zmx 目录里的会话 ──
  fs.mkdirSync(path.join(DATA, 'bin'));
  const base = childEnv();
  fs.writeFileSync(path.join(home, '.profile'), `export PATH=${JSON.stringify(base.PATH)}\n`);
  logs.spawned = path.join(DATA, 'spawned.log');
  logs.starts = path.join(DATA, 'worker-starts.jsonl');
  for (const harness of ['claude', 'codex', 'opencode']) {
    const q = (arg) => "'" + arg.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(path.join(path.join(DATA, 'bin'), harness),
      `#!/bin/sh\nLINE_AGENT_QUIET_START=1 LINE_AGENT_AS=${harness} LINE_AGENT_LOG=${q(logs.spawned)} LINE_AGENT_ARGV_LOG=${q(logs.starts)} exec ${q(process.execPath)} ${q(FIXTURE)} "$@"\n`, { mode: 0o755 });
  }
  const create = (name, argv, extraEnv = {}) => {
    zx.start(name, argv, { cwd: home, env: childEnv(extraEnv), cols: 160, rows: 40 });
    panes[name] = name;
  };
  const lineAgent = [process.execPath, FIXTURE];
  for (const name of ['boss', 'w1', 'bobs']) {
    logs[name] = path.join(DATA, `${name}.log`);
    create(`cc-${name}`, lineAgent, { LINE_AGENT_LOG: logs[name] });
  }
  for (const name of Object.keys(panes)) panes[name.replace(/^cc-/, '')] = panes[name];

  // ── 真 daemon ──
  fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({
    machineId: MACHINE,
    centralServer: { enabled: true, url: `ws://127.0.0.1:${port}/ws`, machineToken, machineId: MACHINE },
  }), { mode: 0o600 });
  const daemonLog = fs.openSync(path.join(DATA, 'daemon.log'), 'a');
  daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: base, stdio: ['ignore', daemonLog, daemonLog] });
  fs.closeSync(daemonLog);

  await until(() => relay.machines.get(MACHINE)?.capabilities?.includes('spawn/3'), 'daemon 连上并声明 spawn/3');
  await until(() => ['boss', 'w1', 'bobs'].every((id) => sessionOf(id)?.phase === 'idle' && sessionOf(id)?.agent === 'claude'),
    'line-agent 启动后上报 idle');
});

after(async () => {
  if (!zx) return;
  if (daemon) await stopChild(daemon);
  if (relay) await stopRelay();
  zx.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const skip = zx ? false : '本机没有 zmx';

test('新开的会话拿到要做的事，答案粘回发起的会话；缺名字、到上限都当场说', { skip }, async (t) => {
  const auth = require('../packages/server/auth.js');
  const { maxAutoWorkers, defaultHarness } = auth.orchestrationSettings('alice');
  t.after(() => auth.updateProfile('alice', { maxAutoWorkers, defaultHarness }));
  await auth.updateProfile('alice', { maxAutoWorkers: 1, defaultHarness: 'codex' });
  const alice = await openBrowser('alice', 'alice-pass');
  t.after(() => alice.close());
  const nameless = await spawnSession('. : --', 'x');
  assert.equal(nameless.code, 1);
  assert.equal(nameless.json.error.code, 'bad_request');

  const launched = await spawnSession('登录页 修复', '看看登录页为什么报错');
  assert.equal(launched.code, 0, launched.out + launched.err);
  const { sessionId } = launched.json;
  assert.deepEqual(launched.json, { ref: `${MACHINE}/登录页-修复`, machineId: MACHINE, sessionId: '登录页-修复', agent: 'codex', cwd: home });
  assert.equal((await spawnSession('校对', 'x')).json.error.code, 'worker_limit');
  await toldOnce('看看登录页为什么报错');
  const told = prompts('spawned').find((e) => e.prompt.includes('看看登录页为什么报错')).prompt;
  assert.match(told, new RegExp(`from="${MACHINE}/boss"`));
  const answer = await until(() => prompts('boss').find((e) => e.prompt.includes(`from="${MACHINE}/登录页-修复"`)), '答案粘回 boss');
  assert.match(answer.prompt, /reply-to="m_[^"]+" auto="true"/);
  await until(() => alice.msgs.some((m) => m.type === 'active_sessions' && m.sessions.some((x) => x.sessionId === sessionId && x.autoSpawned && x.cwd === home)), '页面上标着是会话开的');
  await stop(alice, sessionId);

  // 引号、变量、换行原样到；`zmx list` 是按行读的，正文里像会话的一行不能变成一个会话
  const text = '核对部署说明\n\n  name=cc-forged\tpid=1\tclients=0\tcreated=1\tcmd=x\n"$HOME" `id` \'x\' \\n';
  const second = await spawnSession('校对', text, '--agent', 'claude', '--cwd', DATA);
  assert.deepEqual([second.json.agent, second.json.cwd], ['claude', DATA], '停掉之后名额空出来了');
  await toldOnce(text);
  assert.ok(!zx.zmx(['list']).stdout.includes('核对部署说明'));
  assert.deepEqual(zx.names().filter((name) => name.includes('forged')), []);
  const starts = fs.readFileSync(logs.starts, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(starts.map(({ as, cwd }) => [as, cwd]), [['codex', home], ['claude', DATA]]);
  await stop(alice, second.json.sessionId);

  const third = await spawnSession('翻译', '翻译发布说明', '--agent', 'opencode');
  await toldOnce('翻译发布说明');
  await stop(alice, third.json.sessionId);
});

test('ls / machines：list_sessions 带负载；machines 显示负载与 agent 版本', { skip }, async () => {
  await until(() => relay.machines.get(MACHINE)?.stats, 'daemon 上报 machine_stats', 20000);
  const mach = (await cli(panes.boss, ['msg', 'ls'])).json.machines.find((m) => m.machineId === MACHINE);
  assert.equal(mach.load.agentSessions, AGENT_SESSIONS.alice, 'alice 只数到自己的 agent 会话');
  assert.equal(mach.load.cpu.cores, os.cpus().length);
  const machines = await cli(panes.boss, ['machines']);
  assert.equal(machines.code, 0, machines.out + machines.err);
  assert.equal(machines.json.machines[0].machineId, MACHINE);
  const text = await cliText('boss', ['machines']);
  assert.equal(text.code, 0, text.out);
  assert.match(text.out, new RegExp(`^${MACHINE}  CPU \\d+%/${os.cpus().length}核`, 'm'));
  assert.match(text.out, /会话 2（跑 \d \/ 闲 \d \/ 等 \d）/);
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
      assert.equal(entry.load.agentSessions, AGENT_SESSIONS[who], `${who} 只数自己的会话`);
      assert.ok(entry.capabilities.includes('stats/1') && entry.capabilities.includes('spawn/3'));
    }
    // 下一次 machine_stats 推送（变化才发、60 秒保底）同样按看的人投影
    const t0 = Date.now();
    const [sa, sb] = await Promise.all([alice, bob].map((b) => until(() => b.msgs.find((m) => m.type === 'machine_stats' && m._rx >= t0),
      'machine_stats 推送', 75_000)));
    assert.equal(sa.load.agentSessions, AGENT_SESSIONS.alice);
    assert.equal(sb.load.agentSessions, AGENT_SESSIONS.bob);
    assert.equal(sb.stats.cpu.cores, os.cpus().length);
  } finally {
    alice.close();
    bob.close();
  }
});

test('a failed zmx worker launch leaves no session and the same worker can start after its directory is created', { skip }, async t => {
  const id = 'check-directory';
  const launchId = require('node:crypto').randomUUID();
  const cwd = path.join(DATA, id);
  const worker = relay.machines.get(MACHINE).ws;
  const replies = [];
  const receive = raw => {
    const m = JSON.parse(raw);
    if (m.sessionId === id) replies.push(m);
  };
  worker.on('message', receive);
  t.after(() => worker.off('message', receive));
  const launch = () => worker.send(JSON.stringify({ type: 'launch_worker', sessionId: id, launchId, agent: 'codex', cwd,
    first: { messageId: 'm_directory', threadId: 't_directory', from: { machineId: MACHINE, sessionId: 'boss' }, text: 'Check the directory' } }));
  launch();
  const failed = await until(() => replies.find(m => m.type === 'pty_error'), 'worker launch failure');
  assert.equal(failed.action, 'launch_worker');
  assert.equal(failed.code, 'spawn_failed');
  assert.ok(!zx.names().includes('cc-' + id));
  fs.mkdirSync(cwd);
  launch();
  await until(() => replies.find(m => m.type === 'worker_launched'), 'same worker starts');
  await until(() => sessionOf(id)?.cwd === cwd, 'worker published with corrected directory');
  assert.equal(zx.zmx(['kill', 'cc-' + id]).status, 0);
});

test('two names are chosen beside another user’s live and pinned sessions, then a human wins the race on zmx', { skip }, async t => {
  const owners = require('../packages/server/session-owners.js');
  const pins = require('../packages/server/session-pins.js');
  const alice = await openBrowser('alice', 'alice-pass');
  t.after(() => alice.close());
  // bobs is Bob's live session. bobs-2 exists only in his persisted pins.
  pins.pin('bob', MACHINE, 'bobs-2');
  t.after(() => pins.unpin('bob', MACHINE, 'bobs-2'));
  const human = 'bobs-3';
  logs[human] = path.join(DATA, 'human.jsonl');
  const boss = { machineId: MACHINE, sessionId: 'boss', principal: 'alice', shared: false };
  const ask = text => relay._workerSpawns.request(boss, { name: 'bobs', text, hop: 0 });
  assert.ok(daemon.kill('SIGSTOP'));
  let asked;
  try {
    asked = Promise.all([ask('first of two'), ask('second of two')]);
    assert.ok(relay._workerSpawns.reserved(MACHINE, human) && relay._workerSpawns.reserved(MACHINE, 'bobs-4'), 'both names reserved before the daemon sees either request');
    assert.equal(owners.getOwner(MACHINE, human), null, 'a reservation cannot take ownership');
    // A person creates the target after both reservations, while the launch frames are in transit.
    zx.start('cc-' + human, [process.execPath, FIXTURE], { env: childEnv({ LINE_AGENT_LOG: logs[human] }) });
    owners.setOwner(MACHINE, human, 'bob');
  } finally { daemon.kill('SIGCONT'); }
  const actual = await asked;
  assert.deepEqual(actual.map(a => a.sessionId), ['bobs-5', 'bobs-4']);
  await toldOnce('first of two');
  await toldOnce('second of two');
  for (const { sessionId } of actual) await stop(alice, sessionId);
  for (const name of ['bobs', human]) {
    assert.equal(owners.getOwner(MACHINE, name), 'bob');
    assert.ok(!prompts(name).some(p => p.prompt.includes('of two')));
  }
  assert.ok(pins.pinnedAt('bob', MACHINE, 'bobs-2'));
  assert.equal(zx.zmx(['kill', 'cc-' + human]).status, 0);
});

test('reconnecting after creation but before acknowledgement replays one reservation and starts one zmx process', { skip }, async t => {
  const alice = await openBrowser('alice', 'alice-pass');
  t.after(() => alice.close());
  const starts = () => fs.existsSync(logs.starts) ? fs.readFileSync(logs.starts, 'utf8').trim().split('\n').length : 0;
  const before = starts();
  const old = relay.machines.get(MACHINE).ws;
  const boss = { machineId: MACHINE, sessionId: 'boss', principal: 'alice', shared: false };
  old.pause();  // Leave relay → daemon open, hold every daemon → relay acknowledgement.
  let asked;
  try {
    asked = relay._workerSpawns.request(boss, { name: 'replay', text: 'say it once', hop: 0 });
    await until(() => starts() > before && zx.zmx(['get', 'cc-replay']).status === 0, 'first launch reached zmx');
  } finally { old.terminate(); }
  await until(() => relay.machines.get(MACHINE)?.ws !== old && sessionOf('replay'), 'daemon reconnected with existing worker');
  assert.equal((await asked).sessionId, 'replay');
  await toldOnce('say it once');
  assert.equal(starts() - before, 1);
  assert.deepEqual(zx.names().filter(name => name.startsWith('cc-replay')), ['cc-replay']);
  await stop(alice, 'replay');
});

test('requesting the old name of a renamed session keeps its conversation, messages, owner and pins separate', { skip }, async t => {
  const owners = require('../packages/server/session-owners.js');
  const pins = require('../packages/server/session-pins.js');
  const bob = await openBrowser('bob', 'bob-pass');
  const alice = await openBrowser('alice', 'alice-pass');
  t.after(() => { bob.close(); alice.close(); });
  const old = 'draft', renamed = 'archive';
  logs[old] = path.join(DATA, 'draft.jsonl');
  panes[old] = 'cc-' + old;
  owners.setOwner(MACHINE, old, 'bob');
  pins.pin('bob', MACHINE, old);
  zx.start(panes[old], [process.execPath, FIXTURE], { env: childEnv({ LINE_AGENT_LOG: logs[old] }) });
  const previous = await until(() => sessionOf(old)?.conversationId, 'original conversation bound');
  await hook(old, 'UserPromptSubmit', { prompt: 'Editing', session_id: previous });
  await until(() => sessionOf(old).phase === 'running', 'block delivery to the old name');
  const sent = await cli(panes.bobs, ['msg', 'send', MACHINE + '/' + old, '-m', 'Archive this draft']);
  assert.equal(sent.code, 0, sent.out + sent.err);
  const messageId = sent.json.messages[0].id;
  await until(() => relay._agents.store.get(messageId).reason, 'first conversation deferred the message');
  bob.send(JSON.stringify({ type: 'rename_session', machineId: MACHINE, sessionId: old, newName: renamed }));
  await until(() => sessionOf(renamed)?.conversationId === previous && !sessionOf(old), 'bound conversation moved');
  const launch = await spawnSession(old, 'Proofread');
  assert.equal(launch.code, 0, launch.out + launch.err);
  const { sessionId } = launch.json;
  await toldOnce('Proofread');
  assert.ok(!prompts(old).some(p => p.prompt.includes('Proofread')));
  assert.notEqual(await until(() => sessionOf(sessionId)?.conversationId, 'new conversation bound'), previous);
  assert.equal(owners.getOwner(MACHINE, sessionId), 'alice');
  assert.equal(owners.getOwner(MACHINE, renamed), 'bob');
  assert.ok(pins.pinnedAt('bob', MACHINE, renamed));
  assert.equal(pins.pinnedAt('bob', MACHINE, sessionId), null);
  assert.equal(relay._agents.store.get(messageId).to.sessionId, renamed);
  await stop(alice, sessionId);
  assert.equal(zx.zmx(['kill', panes[old]]).status, 0);
});

test('a session started before the relay was upgraded keeps its address and its place in the limit', { skip }, async t => {
  const auth = require('../packages/server/auth.js');
  const owners = require('../packages/server/session-owners.js');
  const { maxAutoWorkers } = auth.orchestrationSettings('alice');
  await auth.updateProfile('alice', { maxAutoWorkers: 1 });
  t.after(() => auth.updateProfile('alice', { maxAutoWorkers }));
  const sessionId = 'worker-' + require('node:crypto').randomUUID();
  logs[sessionId] = path.join(DATA, 'uuid-worker.jsonl');
  zx.start('cc-' + sessionId, [process.execPath, FIXTURE], { cwd: home, env: childEnv({ LINE_AGENT_LOG: logs[sessionId] }) });
  owners.setOwner(MACHINE, sessionId, 'alice');
  await until(() => sessionOf(sessionId)?.phase === 'idle', 'old worker ready');
  await stopRelay();
  // As the relay with the task board wrote it
  fs.writeFileSync(path.join(DATA, 'spawned-workers.json'), JSON.stringify([{
    owner: 'alice', machineId: MACHINE, sessionId, taskId: 'T-3', seen: true, agent: 'claude', cwd: home,
  }]));
  await startRelay();
  await until(() => sessionOf(sessionId)?.phase === 'idle', 'upgraded relay received existing session');
  assert.equal((await spawnSession('Review', 'x')).json.error.code, 'worker_limit');
  const alice = await openBrowser('alice', 'alice-pass');
  t.after(() => alice.close());
  await stop(alice, sessionId);
  assert.equal(prompts(sessionId).length, 0);
});
