// tests/agent-bindings-daemon.test.js
// 对话绑定台账的端到端：真 relay（tests/helpers/real-relay.js）+ 真 daemon 子进程（bin/cli.js --daemon start --foreground）
// + 私有 tmux server + 窗格里的 line-agent 经真 hooks/status.js 写真 evt 文件 → daemon 消费、落盘、active_sessions 带 conversationId；
// 管理员浏览器真发 rename_session / stop_terminal / delete_session，在私有 server 里 kill-session，看台账怎么跟着变。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { stopChild } = require('./helpers/stop-child.mts');
const { createIsolatedTmux } = require('./helpers/isolated-tmux');
const { startRealRelay } = require('./helpers/real-relay');

const tmuxEnv = createIsolatedTmux('vbind-');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const STATUS = path.join(ROOT, 'hooks', 'status.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'line-agent.js');
const MACHINE = 'bind-a';

const DATA = tmuxEnv ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vbind-data-'))) : null;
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
  return tmuxEnv.env({
    HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir,
    HARE_MACHINE_ID: undefined, TAILSCALE_SOCKS5: undefined, CLAUDECODE: undefined, LANG: 'en_US.UTF-8', ...extra,
  });
}

const bindings = () => (fs.existsSync(bindingsFile) ? JSON.parse(fs.readFileSync(bindingsFile, 'utf8')).sessions : {});
const sessionsOf = () => relayEnv.relay.machines.get(MACHINE)?.sessions || [];
const sessionOf = (id) => sessionsOf().find((s) => s.sessionId === id);

function createAgent(name, extraEnv = {}) {
  const envPrefix = Object.entries(extraEnv).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
  const command = `${envPrefix ? `env ${envPrefix} ` : ''}${JSON.stringify(process.execPath)} ${JSON.stringify(FIXTURE)}`;
  const r = tmuxEnv.tmux(['new-session', '-d', '-s', name, '-c', DATA, '-x', '160', '-y', '40', command], { env: childEnv(), stdio: 'ignore' });
  assert.equal(r.status, 0, `建会话 ${name} 失败`);
  panes[name] = tmuxEnv.paneOf(name);
}

/** 以窗格里 agent 的身份跑真 status.js（与 agent 的 hook 同一条路）。 */
function hookFrom(name, input) {
  spawnSync(process.execPath, [STATUS], {
    input: JSON.stringify({ cwd: DATA, ...input }),
    env: childEnv({ TMUX: tmuxEnv.tmuxEnvValue(), TMUX_PANE: panes[name] }), stdio: ['pipe', 'ignore', 'ignore'],
  });
}

before(async () => {
  if (!tmuxEnv) return;
  for (const d of [home, hareHome, ipcDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  relayEnv = await startRealRelay({ dataDir: DATA, machineId: MACHINE });
  createAgent('cc-beta');                                  // claude（status.js 从 transcript 路径认出）
  createAgent('loose', { LINE_AGENT_AS: 'opencode' });      // 手动建的会话，opencode
  createAgent('cc-gone', { LINE_AGENT_AS: 'codex' });

  fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({
    machineId: MACHINE,
    centralServer: { enabled: true, url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE },
    // 这条测的是 tmux 机器：默认后端已是 zmx（docs/terminal-backends.md），显式选 tmux
    terminal: { backend: 'tmux' },
  }), { mode: 0o600 });
  const log = fs.openSync(path.join(DATA, 'daemon.log'), 'a');
  daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: childEnv(), stdio: ['ignore', log, log] });
  fs.closeSync(log);
  await until(() => ['beta', 'loose', 'gone'].every((id) => sessionOf(id)), 'daemon 上报会话列表');
  browser = await relayEnv.openAdminBrowser();
});

after(async () => {
  if (!tmuxEnv) return;
  browser?.close();
  if (daemon) await stopChild(daemon);
  await relayEnv?.close();
  tmuxEnv.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const skip = tmuxEnv ? false : '本机没有 tmux';

test('Claude SessionStart 在首条输入前登记新开和接回的对话', { skip }, async () => {
  tmuxEnv.startIdleSession('cc-start', DATA);
  panes['cc-start'] = tmuxEnv.paneOf('cc-start');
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
    assert.equal(entries[name].paneIndex, '0.0');
    assert.equal(entries[name].cwd, DATA);
  }
  await until(() => sessionOf('beta')?.conversationId === entries['cc-beta'].conversationId, 'active_sessions 带 conversationId（自建会话按 cc- 名对上）');
  await until(() => sessionOf('loose')?.conversationId === entries.loose.conversationId, '手动会话按 tmux 名对上');
  // 浏览器经 relay 收到的列表里也有
  await until(() => browser.msgs.some((m) => m.type === 'active_sessions'
    && m.sessions.some((s) => s.sessionId === 'beta' && s.conversationId === entries['cc-beta'].conversationId)), '浏览器收到 conversationId');
});

test('同一对话后续事件推进已处理时间；换了对话立刻改写绑定并重发列表', { skip }, async () => {
  const before = bindings()['cc-beta'];
  const conv = before.conversationId;
  hookFrom('cc-beta', { hook_event_name: 'UserPromptSubmit', session_id: conv, transcript_path: '/x/.claude/p.jsonl', prompt: 'hi' });
  const beforeStop = Date.now();
  hookFrom('cc-beta', { hook_event_name: 'Stop', session_id: conv, transcript_path: '/x/.claude/p.jsonl' });
  await until(() => bindings()['cc-beta'].seenAt >= beforeStop, 'daemon 持久化后续事件的时间');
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

test('浏览器改名 → 条目迁到新名；停止会话 → 条目删除；删对话历史 → 指向它的条目删除', { skip }, async () => {
  browser.send(JSON.stringify({ type: 'rename_session', machineId: MACHINE, sessionId: 'loose', newName: 'renamed' }));
  await until(() => bindings().renamed && !bindings().loose, '改名后台账迁移');
  await until(() => sessionOf('renamed')?.conversationId === bindings().renamed.conversationId, '新名下的列表项带 conversationId');

  browser.send(JSON.stringify({ type: 'stop_terminal', machineId: MACHINE, sessionId: 'renamed' }));
  await until(() => !bindings().renamed, '停止会话后条目删除');

  const project = path.join(home, '.claude', 'projects', 'sample');
  const history = path.join(project, 'conv-new-2.jsonl');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(history, JSON.stringify({ sessionId: 'conv-new-2', cwd: DATA }) + '\n');
  browser.send(JSON.stringify({ type: 'delete_session', machineId: MACHINE, sessionId: 'conv-new-2' }));
  await until(() => !bindings()['cc-beta'], '删对话历史后条目删除');
  assert.equal(fs.existsSync(history), false);
});

test('同一个 tmux server 里会话被 kill：daemon 下一轮扫描把条目删掉', { skip }, async () => {
  assert.ok(bindings()['cc-gone']);
  tmuxEnv.tmux(['kill-session', '-t', '=cc-gone']);
  await until(() => !bindings()['cc-gone'], 'kill-session 后条目删除');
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
    const result = tmuxEnv.tmux(['new-session', '-d', '-s', name, '-c', DATA,
      'env', 'LINE_AGENT_AS=codex', 'sh', '-c', command, 'sh',
      process.execPath, launcher, fifo, fixtureIpc, DATA, id], { env: childEnv() });
    assert.equal(result.status, 0);
    panes[name] = tmuxEnv.paneOf(name);
  }
  // A single prompt argument containing "resume <id>" is not a resumed TUI.
  const prompt = tmuxEnv.tmux(['new-session', '-d', '-s', 'kai', '-c', DATA,
    'env', 'LINE_AGENT_AS=codex', `CLAUDE_HOOKS_FEISHU_IPC_DIR=${fixtureIpc}`,
    process.execPath, launcher, `resume ${ids.bob}`], { env: childEnv() });
  assert.equal(prompt.status, 0);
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
