// tests/agent-bindings-daemon.test.js
// 对话绑定台账的端到端：真 relay（tests/helpers/real-relay.js）+ 真 daemon 子进程（bin/cli.js --daemon start --foreground）
// + 私有 zmx 会话里的 line-agent 经真 hooks/status.js 写真 evt 文件 → daemon 消费、落盘、active_sessions 带 conversationId；
// 管理员浏览器真发 rename_session / stop_terminal，结束私有 zmx 会话，看台账怎么跟着变。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { stopChild } = require('./helpers/stop-child.mts');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');
const { startRealRelay } = require('./helpers/real-relay');

const zmx = createIsolatedZmx('vbind-');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const STATUS = path.join(ROOT, 'hooks', 'status.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'line-agent.js');
const MACHINE = 'bind-a';

const DATA = zmx ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vbind-data-'))) : null;
const home = DATA && path.join(DATA, 'home');
const hareHome = DATA && path.join(DATA, 'hare');
const ipcDir = DATA && path.join(DATA, 'ipc');
const bindingsFile = DATA && path.join(hareHome, 'agent-bindings.json');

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

let relayEnv, daemon, browser;
const panes = {};

function childEnv(extra = {}) {
  return zmx.env({
    HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir,
    HARE_MACHINE_ID: undefined, TAILSCALE_SOCKS5: undefined, CLAUDECODE: undefined, LANG: 'en_US.UTF-8', ...extra,
  });
}

const bindings = () => (fs.existsSync(bindingsFile) ? JSON.parse(fs.readFileSync(bindingsFile, 'utf8')).zmxSessions : {});
const sessionsOf = () => relayEnv.relay.machines.get(MACHINE)?.sessions || [];
const sessionOf = (id) => sessionsOf().find((s) => s.sessionId === id);

const sawStop = (conv, from = 0) => browser.msgs.slice(from).some((m) => m.type === 'hook_event' && m.hookEvent === 'Stop' && m.sessionId === conv);

function createAgent(name, extraEnv = {}) {
  zmx.start(name, [process.execPath, FIXTURE], { cwd: DATA, env: childEnv(extraEnv) });
  panes[name] = 'zmx:' + name;
}

function startDaemon() {
  const log = fs.openSync(path.join(DATA, 'daemon.log'), 'a');
  daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: childEnv(), stdio: ['ignore', log, log] });
  fs.closeSync(log);
}

/** 以窗格里 agent 的身份跑真 status.js（与 agent 的 hook 同一条路）。 */
function hookFrom(name, input) {
  spawnSync(process.execPath, [STATUS], {
    input: JSON.stringify({ cwd: DATA, ...input }),
    env: childEnv({ ZMX_DIR: zmx.dir, ZMX_SESSION: name }), stdio: ['pipe', 'ignore', 'ignore'],
  });
}

before(async () => {
  if (!zmx) return;
  for (const d of [home, hareHome, ipcDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  relayEnv = await startRealRelay({ dataDir: DATA, machineId: MACHINE });
  createAgent('cc-beta');                                  // claude（status.js 从 transcript 路径认出）
  createAgent('loose', { LINE_AGENT_AS: 'opencode' });      // 手动建的会话，opencode
  createAgent('cc-gone', { LINE_AGENT_AS: 'codex' });

  fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({
    machineId: MACHINE,
    centralServer: { enabled: true, url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE },
  }), { mode: 0o600 });
  startDaemon();
  await until(() => ['beta', 'loose', 'gone'].every((id) => sessionOf(id)), 'daemon 上报会话列表');
  browser = await relayEnv.openAdminBrowser();
});

after(async () => {
  if (!zmx) return;
  browser?.close();
  if (daemon) await stopChild(daemon);
  await relayEnv?.close();
  zmx.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const skip = zmx ? false : '本机没有 zmx';

test('Claude SessionStart 在首条输入前登记新开和接回的对话', { skip }, async () => {
  zmx.start('cc-start', ['sleep', '600'], { cwd: DATA, env: childEnv() });
  panes['cc-start'] = 'zmx:cc-start';
  for (const source of ['startup', 'resume']) {
    const id = `idle-${source}`;
    hookFrom('cc-start', {
      hook_event_name: 'SessionStart', source, session_id: id, transcript_path: '/x/.claude/p.jsonl',
    });
    await until(() => bindings()['cc-start']?.conversationId === id, `${source} 未发话时台账已登记`);
    assert.equal(bindings()['cc-start'].agent, 'claude');
    assert.equal(bindings()['cc-start'].tmuxPane, panes['cc-start']);
    await until(() => sessionOf('start')?.conversationId === id, 'relay 能看到新绑定');
    assert.ok(!browser.msgs.some(m => m.type === 'hook_event' && m.sessionId === id));
  }
  hookFrom('cc-start', {
    hook_event_name: 'SessionStart', source: 'startup', session_id: 'missing-directory',
    transcript_path: '/x/.claude/p.jsonl', cwd: undefined,
  });
  await until(() => bindings()['cc-start']?.conversationId === 'missing-directory', '新对话已登记');
  assert.equal(bindings()['cc-start'].cwd, '', 'hook 没有上报目录时保留未知');
});

test('daemon 消费 hook 的 evt：台账落盘（0600），active_sessions 带上 conversationId', { skip }, async () => {
  const entries = await until(() => {
    const b = bindings();
    return b['cc-beta'] && b.loose && b['cc-gone'] && b;
  }, '三个会话都记进台账');
  assert.equal(fs.statSync(bindingsFile).mode & 0o777, 0o600);
  assert.equal(entries['cc-beta'].agent, 'claude');
  assert.equal(entries.loose.agent, 'opencode');
  assert.equal(entries['cc-gone'].agent, 'codex');
  for (const name of ['cc-beta', 'loose', 'cc-gone']) {
    assert.match(entries[name].conversationId, /^line-agent-\d+$/);
    assert.equal(entries[name].tmuxPane, panes[name]);
    assert.equal(entries[name].cwd, DATA);
  }
  await until(() => sessionOf('beta')?.conversationId === entries['cc-beta'].conversationId, 'active_sessions 带 conversationId（自建会话按 cc- 名对上）');
  await until(() => sessionOf('loose')?.conversationId === entries.loose.conversationId, '手动会话按 zmx 名对上');
  // 浏览器经 relay 收到的列表里也有
  await until(() => browser.msgs.some((m) => m.type === 'active_sessions'
    && m.sessions.some((s) => s.sessionId === 'beta' && s.conversationId === entries['cc-beta'].conversationId)), '浏览器收到 conversationId');
});

test('同一对话的后续事件不改绑定；换了对话立刻改写绑定并重发列表', { skip }, async () => {
  const before = bindings()['cc-beta'];
  const conv = before.conversationId;
  hookFrom('cc-beta', { hook_event_name: 'UserPromptSubmit', session_id: conv, transcript_path: '/x/.claude/p.jsonl', prompt: 'hi' });
  hookFrom('cc-beta', { hook_event_name: 'Stop', session_id: conv, transcript_path: '/x/.claude/p.jsonl' });
  await until(() => sawStop(conv), 'daemon 处理完 Stop');
  assert.deepEqual(bindings()['cc-beta'], { ...before, seenAt: bindings()['cc-beta'].seenAt });

  hookFrom('cc-beta', { hook_event_name: 'UserPromptSubmit', session_id: 'conv-new-1', transcript_path: '/x/.claude/p.jsonl', prompt: 'hi' });
  await until(() => bindings()['cc-beta']?.conversationId === 'conv-new-1', '换对话后台账改写');
  await until(() => sessionOf('beta')?.conversationId === 'conv-new-1', '列表跟着变');
});

test('SessionEnd（人主动退出）：标成结束，列表里不再报这个对话', { skip }, async () => {
  hookFrom('cc-beta', { hook_event_name: 'SessionEnd', session_id: 'conv-new-1', reason: 'prompt_input_exit', transcript_path: '/x/.claude/p.jsonl' });
  await until(() => bindings()['cc-beta']?.endedAt, '台账标记 endedAt');
  await until(() => sessionOf('beta') && sessionOf('beta').conversationId === undefined, '列表去掉 conversationId');
  hookFrom('cc-beta', { hook_event_name: 'UserPromptSubmit', session_id: 'conv-new-2', transcript_path: '/x/.claude/p.jsonl', prompt: 'again' });
  await until(() => bindings()['cc-beta']?.conversationId === 'conv-new-2' && !bindings()['cc-beta'].endedAt, '新对话覆盖结束标记');
});

test('浏览器改名 → 条目迁到新名；停止会话 → 条目删除', { skip }, async () => {
  browser.send(JSON.stringify({ type: 'rename_session', machineId: MACHINE, sessionId: 'loose', newName: 'renamed' }));
  await until(() => bindings().renamed && !bindings().loose, '改名后台账迁移');
  await until(() => sessionOf('renamed')?.conversationId === bindings().renamed.conversationId, '新名下的列表项带 conversationId');

  browser.send(JSON.stringify({ type: 'stop_terminal', machineId: MACHINE, sessionId: 'renamed' }));
  await until(() => !bindings().renamed, '停止会话后条目删除');

});

test('共享 Codex 后台携带另一个窗格时按对话 ID 登记真正的前台客户端', { skip }, async (t) => {
  const launcher = path.join(DATA, 'codex');
  fs.symlinkSync(FIXTURE, launcher);
  // The persistent app-server is launched *inside* Alice's pane, before its TUI.
  // Both calls below have the same host process, pane environment and cwd.
  const fixtureIpc = path.join(DATA, 'client-ipc');
  fs.mkdirSync(fixtureIpc, { mode: 0o700 });
  const fifo = path.join(DATA, 'hook-input');
  assert.equal(spawnSync('mkfifo', ['-m', '600', fifo]).status, 0);
  const writer = fs.openSync(fifo, fs.constants.O_RDWR);
  t.after(() => fs.closeSync(writer));
  const ids = { alice: 'd6e20f4f-87a5-4673-9495-51179d57f095', bob: '13a2e8a4-b99f-4e3c-8bb1-a79a5cb2452e' };
  for (const [name, id] of Object.entries(ids)) {
    const host = name === 'alice' ? 'CLAUDECODE=1 "$1" "$2" app-server <"$3" & ' : '';
    const command = `${host}exec env CLAUDE_HOOKS_FEISHU_IPC_DIR="$4" "$1" "$2" resume -C "$5" "$6"`;
    zmx.start(name, [
      'env', 'LINE_AGENT_AS=codex', 'sh', '-c', command, 'sh',
      process.execPath, launcher, fifo, fixtureIpc, DATA, id], { cwd: DATA, env: childEnv() });
    panes[name] = 'zmx:' + name;
  }
  // A single prompt argument containing "resume <id>" is not a resumed TUI.
  zmx.start('kai', [
    'env', 'LINE_AGENT_AS=codex', `CLAUDE_HOOKS_FEISHU_IPC_DIR=${fixtureIpc}`,
    process.execPath, launcher, `resume ${ids.bob}`], { cwd: DATA, env: childEnv() });
  await until(() => fs.readdirSync(fixtureIpc).length >= 3, '三个客户端启动');
  assert.equal(bindings().bob, undefined);
  const fire = (id) => fs.writeSync(writer,
    JSON.stringify({ hook_event_name: 'Stop', session_id: id, transcript_path: null, cwd: DATA }) + '\n');
  fire(ids.bob);
  await until(() => bindings().bob?.conversationId === ids.bob, '后台的 bob 对话写进 bob 的窗格');
  assert.equal(bindings().bob.tmuxPane, panes.bob);
  assert.equal(bindings().bob.agent, 'codex');
  assert.equal(bindings().alice, undefined);
  fire(ids.alice);
  await until(() => bindings().alice?.conversationId === ids.alice, '另一个对话写进 alice');
  assert.equal(bindings().alice.tmuxPane, panes.alice);
});

test('活动时间在 daemon 退出时补写；台账写不了时 daemon 照常运行，退出也照常清掉 pid 文件', { skip }, async () => {
  const conv = bindings().bob.conversationId;
  const stopTurn = () => hookFrom('bob', { hook_event_name: 'Stop', session_id: conv, transcript_path: '/x/.codex/sessions/rollout-1.jsonl' });
  const firedAt = Date.now();
  const sent = browser.msgs.length;
  stopTurn();
  await until(() => sawStop(conv, sent), 'daemon 处理完 Stop');
  await stopChild(daemon);
  assert.ok(bindings().bob.seenAt >= firedAt, '退出时补写');
  await until(() => !relayEnv.relay.machines.has(MACHINE), 'relay 上旧 daemon 的连接断开');

  startDaemon();
  await until(() => sessionOf('bob')?.conversationId === conv, '新 daemon 上报会话列表');
  // 台账路径上放一个目录：改名落盘必定失败（EISDIR），和盘满走同一条抛错路径
  fs.renameSync(bindingsFile, `${bindingsFile}.keep`);
  fs.mkdirSync(bindingsFile);
  const seen = browser.msgs.length;
  stopTurn();
  const ownLog = path.join(hareHome, 'daemon.log');
  await until(() => daemon.exitCode !== null || /agent 活动时间写盘失败/.test(fs.readFileSync(ownLog, 'utf8')), '写盘失败记进日志');
  hookFrom('bob', { hook_event_name: 'UserPromptSubmit', session_id: conv, transcript_path: '/x/.codex/sessions/rollout-1.jsonl', prompt: 'hi' });
  await until(() => daemon.exitCode !== null || browser.msgs.slice(seen).some((m) => m.hookEvent === 'UserPromptSubmit' && m.sessionId === conv), '之后的事件照常处理');
  assert.equal(daemon.exitCode, null, `daemon 退出了：${fs.readFileSync(path.join(DATA, 'daemon.log'), 'utf8').slice(-2000)}`);

  const pidFile = path.join(hareHome, 'daemon.pid');
  assert.ok(fs.existsSync(pidFile));
  const exited = new Promise((resolve) => daemon.once('exit', resolve));
  daemon.kill('SIGTERM');
  assert.equal(await exited, 0);
  assert.equal(fs.existsSync(pidFile), false);
});
