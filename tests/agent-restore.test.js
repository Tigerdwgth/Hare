// tests/agent-restore.test.js
// 崩溃恢复后接回 agent 对话（lib/agent-restore.js、`hare agents restore`、--install-agent-restore）。
// 全是真组件：私有 tmux server（-S 独立 socket，见 tests/helpers/isolated-tmux.js）、真 CLI 子进程、
// 真 hooks/status.js 写的真 evt 文件、真 drainHookEvents + 台账、本机装的官方 tmux-resurrect 的 save.sh / restore.sh。
// 窗格里的「agent」是 tests/fixtures/line-agent.js，以 claude / codex / opencode 的名字放在 PATH 里，
// 启动参数与工作目录记进 $LINE_AGENT_ARGV_LOG —— 断言的就是「送进窗格的命令行」。
//
// 第一条用例复现 2026-11-19 的事故再验证修法：
//   旧配置（@resurrect-processes 带 "~claude"）→ server 被杀 → resurrect 恢复 → claude 以新对话启动（不带 --resume）；
//   装上 --install-agent-restore 的配置 → 同样的恢复 → agent 窗格只恢复成 shell，其余程序照常恢复。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createIsolatedTmux } = require('./helpers/isolated-tmux');

const tmuxEnv = createIsolatedTmux('vrestore-');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const STATUS = path.join(ROOT, 'hooks', 'status.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'line-agent.js');
const RESURRECT = path.join(os.homedir(), '.tmux', 'plugins', 'tmux-resurrect');

// 临时根目录一律 realpath（macOS 的 /var → /private/var，见 LESSONS_LEARNED 2026-11-20）
const DATA = tmuxEnv ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vrestore-data-'))) : null;
const home = DATA && path.join(DATA, 'home');
const hareHome = DATA && path.join(DATA, 'hare');
const ipcDir = DATA && path.join(DATA, 'ipc');
const agentsBin = DATA && path.join(DATA, 'agents-bin');
const projDir = DATA && path.join(DATA, 'proj dir');   // 带空格：cd 的引号要对
const argvLog = DATA && path.join(DATA, 'argv.log');
const bindingsFile = DATA && path.join(hareHome, 'agent-bindings.json');
const holders = [];

if (tmuxEnv) {
  // 本进程里直接调 lib（台账查窗格、drainHookEvents）时也只能连私有 server（HARE_TMUX_SOCKET → lib 一律 -S）
  tmuxEnv.useInProcess();
  process.env.HARE_HOME = hareHome;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`超时：${what}`);
}

function childEnv(extra = {}) {
  return tmuxEnv.env({
    HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir,
    PATH: `${agentsBin}:${tmuxEnv.shimDir}:${process.env.PATH}`, SHELL: '/bin/sh',
    ENV: undefined, BASH_ENV: undefined, CLAUDECODE: undefined, HARE_MACHINE_ID: undefined,
    LINE_AGENT_ARGV_LOG: argvLog, BASH_SILENCE_DEPRECATION_WARNING: '1', LANG: 'en_US.UTF-8', ...extra,
  });
}

const tmux = (args) => tmuxEnv.tmux(args, { env: childEnv() });
const argvEntries = () => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
const paneField = (target, field) => tmux(['display-message', '-p', '-t', target, `#{${field}}`]).stdout.trim();

function startServer() {
  const r = tmuxEnv.tmux(['new-session', '-d', '-s', '_boot', '-x', '160', '-y', '40'], { env: childEnv(), stdio: 'ignore' });
  assert.equal(r.status, 0, '起私有 tmux server 失败');
  // 窗格默认起登录 shell：macOS 的 /etc/profile 跑 path_helper 会把 /opt/homebrew/bin 排到替身目录前面，
  // `claude` 就解析成了真的 claude。用非登录 shell，PATH 原样继承（替身目录在最前）。
  // 必须写 exec：tmux 用 default-shell（这里 SHELL=/bin/sh）跑 `sh -c <default-command>`。macOS 的 sh 是 bash，
  // 会把 -c 里最后一条命令直接 exec；Debian / Ubuntu 的 sh 是 dash，发行版补丁关掉了这个优化，会 fork 出
  // 交互 shell 当子进程 —— 窗格的初始进程就成了外层那个 sh，前台进程组却是里面那个，
  // 被测的「shell 自己就是终端前台」判据会把每个空闲窗格都判成「前台有子进程」（CI 上就是这么挂的）
  tmux(['set', '-g', 'default-command', 'exec /bin/sh']);
  return Number(paneField('=_boot:', 'pid'));
}

/** 按 socket 收掉私有 server，并等窗格里的进程（line-agent、shell）都退干净。 */
async function killServer() {
  const pids = tmux(['list-panes', '-a', '-F', '#{pane_pid}']).stdout.split('\n').filter(Boolean).map(Number);
  tmux(['kill-server']);
  await until(() => pids.every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } }), '窗格进程退出', 10000);
}

/** 新建一个空闲 shell 会话，等提示符出来。 */
async function newShell(name, cwd = projDir) {
  const r = tmuxEnv.tmux(['new-session', '-d', '-s', name, '-c', cwd, '-x', '160', '-y', '40'], { env: childEnv(), stdio: 'ignore' });
  assert.equal(r.status, 0, `建会话 ${name} 失败`);
  // macOS 的 /bin/sh 是 bash，登录时 /etc/bashrc 会改掉 PS1：只认「光标行画出了东西」
  await until(() => tmuxEnv.capture(`=${name}:`).trim().length > 0, `${name} 的提示符`);
  return tmuxEnv.paneOf(name);
}

function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out); } catch { /* 人读输出 */ }
      resolve({ code, out, err, json });
    });
  });
}

/** 本进程里的真 WsClient + 台账，消费 IPC 目录里的真 evt 文件（与 daemon 的 drainHookEvents 同一条路）。 */
function drainInto(ledger) {
  const { drainHookEvents } = require('../lib/daemon');
  const { WsClient } = require('../lib/ws-client');
  const client = new WsClient({ url: 'ws://127.0.0.1:1/ws', machineToken: 't', machineId: 'restore-test', agentBindings: ledger });
  drainHookEvents(ipcDir, client);
}

/** 去掉 tpm 那行（测试不跑 tpm，直接调 resurrect 的脚本），写成可以 source 的文件。 */
function sourceConf(confText) {
  const file = path.join(DATA, `source-${Date.now()}.conf`);
  fs.writeFileSync(file, confText.split('\n').filter((l) => !/^\s*run\b/.test(l)).join('\n'));
  const r = tmux(['source-file', file]);
  assert.equal(r.status, 0, `source-file 失败: ${r.stderr}`);
}

/** 与 continuum / 快捷键一样经 `tmux run-shell` 跑 resurrect 的脚本（restore.sh 靠 run-shell 给的 $TMUX 找 socket）。 */
function resurrect(script) {
  const r = tmuxEnv.tmux(['run-shell', path.join(RESURRECT, 'scripts', script)], { env: childEnv(), timeout: 60000 });
  assert.equal(r.status, 0, `${script} 失败: ${r.stderr}`);
}

before(() => {
  if (!tmuxEnv) return;
  for (const d of [home, hareHome, ipcDir, agentsBin, projDir, path.join(DATA, 'resurrect')]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  // claude / codex / opencode 三个替身：node 脚本（ps 里的命令行带着 agent 名，resurrect 的 "~claude" 能匹配上）
  for (const agent of ['claude', 'codex', 'opencode']) {
    fs.writeFileSync(path.join(agentsBin, agent),
      `#!/usr/bin/env node\nprocess.env.LINE_AGENT_AS = ${JSON.stringify(agent)};\nrequire(${JSON.stringify(FIXTURE)});\n`, { mode: 0o755 });
  }
  fs.copyFileSync(path.join(agentsBin, 'claude'), path.join(agentsBin, 'custom-launcher'));
});

after(async () => {
  if (!tmuxEnv) return;
  for (const child of holders) { try { child.kill(); } catch { /* 已退 */ } }   // 按 PID 收自己起的进程
  if (tmux(['list-sessions']).status === 0) await killServer();
  tmuxEnv.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const skip = tmuxEnv ? false : '本机没有 tmux';
const skipResurrect = skip || (fs.existsSync(path.join(RESURRECT, 'scripts', 'restore.sh')) ? false : '本机没装 tmux-resurrect');

test('agents restore proceeds after an abandoned empty PID lock', { skip }, async () => {
  const lock = path.join(hareHome, 'agent-restore.lock');
  fs.writeFileSync(lock, '');
  try {
    const result = await runCli(['agents', 'restore', '--json']);
    assert.equal(result.code, 0, result.err);
    assert.equal(result.json.locked, false);
  } finally {
    fs.rmSync(lock, { force: true });
  }
});

test('agents restore waits for a starting pane and sends the bound conversation once', { skip }, async () => {
  const { createBindingLedger } = require('../lib/agent-bindings');
  const { restoreAgents } = require('../lib/agent-restore');
  const name = 'starting-pane';
  // Keep a real tmux client in the foreground until restore holds its lock.
  const made = tmux(['new-session', '-d', '-s', name, '-c', projDir, 'env', '-u', 'TMUX',
    tmuxEnv.real, '-S', tmuxEnv.sock, 'wait-for', 'starting-pane']);
  assert.equal(made.status, 0, made.stderr);
  try {
    const pane = tmuxEnv.paneOf(name);
    await until(() => paneField(pane, 'pane_current_command') === 'tmux', 'waiting launcher');
    createBindingLedger({ file: bindingsFile }).recordHookEvent({
      hookEvent: 'Stop', tmuxSession: name, tmuxPane: pane, agent: 'codex', sessionId: 'conv-startup', cwd: projDir, timestamp: Date.now(),
    });
    const dry = await runCli(['agents', 'restore', '--dry-run', '--session', name, '--json']);
    assert.equal(dry.json.plan[0].action, 'resume', dry.out);
    const restoring = restoreAgents({ session: name, log: () => {} });
    await new Promise(resolve => setImmediate(resolve));
    try {
      const concurrent = await runCli(['agents', 'restore', '--session', name, '--json']);
      assert.equal(concurrent.json.locked, true);
    } finally {
      const ready = tmux(['respawn-pane', '-k', '-t', pane, '-c', projDir, '/bin/sh', '-i']);
      assert.equal(ready.status, 0, ready.stderr);
      const result = await restoring;
      assert.equal(result.plan[0].started, true);
    }
    await until(() => argvEntries().some(e => e.argv.includes('conv-startup')), 'agent received the startup conversation');
    assert.equal(argvEntries().filter(e => e.argv.includes('conv-startup')).length, 1);
  } finally {
    tmux(['kill-session', '-t', '=' + name]);
    fs.rmSync(bindingsFile, { force: true });
    fs.rmSync(argvLog, { force: true });
  }
});

test('tmux-resurrect skips saved agents even with :all:, keeps other processes and leaves the snapshot intact', { skip: skipResurrect }, async () => {
  const { createBindingLedger, loadBindings } = require('../lib/agent-bindings');
  const conf = [
    `set -g @resurrect-dir '${path.join(DATA, 'resurrect')}'`,
    "set -g @resurrect-processes ':all:'",
    "run '~/.tmux/plugins/tpm/tpm'",
    `set -g @resurrect-hook-pre-restore-all 'echo restored >> "${path.join(DATA, 'pre-restore')}"'`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(home, '.tmux.conf'), conf);

  // ── 崩溃前：用户在会话 work 里跑 claude，hook 上报，daemon 记进台账 ──
  const serverA = startServer();
  sourceConf(conf);
  const pane = await newShell('work');
  tmux(['send-keys', '-t', pane, 'custom-launcher --dangerously-skip-permissions', 'Enter']);
  const first = await until(() => argvEntries()[0], 'claude 启动');
  assert.deepEqual(first.argv, ['--dangerously-skip-permissions']);
  const ledger = createBindingLedger({ file: bindingsFile });
  const entry = await until(() => { drainInto(ledger); return ledger.get('work'); }, '台账记下 work 的对话');
  assert.equal(entry.agent, 'claude');
  assert.match(entry.conversationId, /^line-agent-\d+$/);
  assert.equal(entry.cwd, projDir);
  assert.equal(entry.tmuxPane, pane);
  assert.equal(entry.paneIndex, '0.0');
  assert.equal(entry.serverPid, serverA);
  assert.equal(fs.statSync(bindingsFile).mode & 0o777, 0o600);
  const conversationId = entry.conversationId;

  const other = await newShell('other');
  tmux(['send-keys', '-t', other, 'sleep 600', 'Enter']);
  await until(() => paneField(other, 'pane_current_command') === 'sleep', 'unrelated job started');
  resurrect('save.sh');
  const snapshot = path.join(DATA, 'resurrect', 'last');
  const original = fs.readFileSync(snapshot, 'utf8');
  await killServer();

  // server 没了之后 agent 的 SessionEnd（真 status.js）写不出 evt：查不到 tmux 会话名 —— 所以崩溃不会被当成「主动退出」
  fs.rmSync(ipcDir, { recursive: true, force: true });
  fs.mkdirSync(ipcDir, { mode: 0o700 });
  spawnSync(process.execPath, [STATUS], {
    input: JSON.stringify({ hook_event_name: 'SessionEnd', session_id: conversationId, cwd: projDir, reason: 'other', transcript_path: '/x/.claude/projects/a.jsonl' }),
    env: childEnv({ TMUX: tmuxEnv.tmuxEnvValue(), TMUX_PANE: pane }), stdio: ['pipe', 'ignore', 'ignore'],
  });
  await sleep(1500);
  assert.deepEqual(fs.readdirSync(ipcDir).filter((f) => f.startsWith('evt-')), []);
  drainInto(createBindingLedger({ file: bindingsFile }));
  assert.equal(loadBindings(bindingsFile).sessions.work.endedAt, undefined);

  // ── 旧配置恢复：claude 被按存档的裸命令拉起，不带 --resume（2026-11-19 的样子）──
  startServer();
  sourceConf(conf);
  resurrect('restore.sh');
  const old = await until(() => argvEntries()[1], '旧配置下 resurrect 拉起 claude');
  assert.equal(old.argv.includes('--resume'), false, '旧配置：起的是新对话');
  await killServer();

  // ── 装上接回：重复装一次也不变 ──
  // The daemon may already have moved the binding to zmx before resurrect starts.
  ledger.moveToZmx('work', 'work', Date.now());
  const installed = await runCli(['--install-agent-restore']);
  assert.equal(installed.code, 0, installed.out + installed.err);
  assert.match(installed.out, /tmuxConf: 'changed'/);
  assert.match((await runCli(['--install-agent-restore'])).out, /tmuxConf: 'unchanged'/);
  const installedConf = fs.readFileSync(path.join(home, '.tmux.conf'), 'utf8');

  startServer();
  sourceConf(installedConf);
  sourceConf(installedConf);
  const hook = tmux(['show-option', '-gqv', '@resurrect-hook-pre-restore-all']).stdout;
  assert.equal(hook.split('resurrect-layout.mts').length, 2, hook);
  const before = argvEntries().length;
  resurrect('restore.sh');
  await until(() => paneField('=other:', 'pane_current_command') === 'sleep', 'unrelated job restored');
  assert.match(paneField('=work:', 'pane_current_command'), /^(?:ba)?sh$/, hook);
  assert.equal(argvEntries().length, before, 'tmux must not launch the agent');
  assert.equal(fs.readFileSync(snapshot, 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(DATA, 'pre-restore'), 'utf8'), 'restored\nrestored\n');
  // A fresh save of an unrelated job in the old pane belongs to tmux again.
  tmux(['send-keys', '-t', '=work:', 'sleep 601', 'Enter']);
  await until(() => paneField('=work:', 'pane_current_command') === 'sleep', 'new job in the old pane');
  resurrect('save.sh');
  await killServer();
  startServer();
  sourceConf(installedConf);
  resurrect('restore.sh');
  await until(() => paneField('=work:', 'pane_current_command') === 'sleep', 'new snapshot restores the new job');
  await killServer();
});

test('agents restore：只往空闲 shell 送官方恢复命令；忙的、copy-mode、嵌套 shell、已结束、对话还活着的一律不送；dry-run 不动；重复执行不重复送', { skip }, async () => {
  const { createBindingLedger } = require('../lib/agent-bindings');
  fs.rmSync(bindingsFile, { force: true });
  startServer();
  const ledger = createBindingLedger({ file: bindingsFile });
  let ts = Date.now();
  const bind = (name, agent, conversationId, pane, extra = {}) =>
    ledger.recordHookEvent({ hookEvent: 'Stop', tmuxSession: name, tmuxPane: pane, agent, sessionId: conversationId, cwd: projDir, timestamp: ts++, ...extra });

  bind('r-claude', 'claude', 'conv-claude-1', await newShell('r-claude'));
  bind('r-codex', 'codex', 'conv-codex-1', await newShell('r-codex'));
  bind('r-open', 'opencode', 'ses_open1', await newShell('r-open'));
  const busyPane = await newShell('r-busy');
  tmux(['send-keys', '-t', busyPane, 'sleep 100000', 'Enter']);
  await until(() => paneField(busyPane, 'pane_current_command') === 'sleep', 'r-busy 前台是 sleep');
  bind('r-busy', 'claude', 'conv-busy', busyPane);
  const copyPane = await newShell('r-copy');
  tmux(['copy-mode', '-t', copyPane]);
  bind('r-copy', 'claude', 'conv-copy', copyPane);
  // 嵌套 shell：pane_current_command 照样是 sh/bash，但前台已经不是窗格的初始进程
  const nestedPane = await newShell('r-nested');
  tmux(['send-keys', '-t', nestedPane, 'sh', 'Enter']);
  await sleep(800);
  bind('r-nested', 'claude', 'conv-nested', nestedPane);
  const endedPane = await newShell('r-ended');
  bind('r-ended', 'claude', 'conv-ended', endedPane);
  bind('r-ended', 'claude', 'conv-ended', endedPane, { hookEvent: 'SessionEnd' });
  // 对话在别处活着：一个命令行带着对话 ID 的进程；一个 claude 进程登记（~/.claude/sessions/<pid>.json）
  bind('r-live', 'claude', 'conv-live', await newShell('r-live'));
  holders.push(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)', 'conv-live'], { stdio: 'ignore' }));
  bind('r-registry', 'claude', 'conv-reg', await newShell('r-registry'));
  const registryHolder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)', 'claude-registry-holder'], { stdio: 'ignore' });
  holders.push(registryHolder);
  fs.mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'sessions', `${registryHolder.pid}.json`), JSON.stringify({ pid: registryHolder.pid, sessionId: 'conv-reg' }));
  bind('r-gone', 'codex', 'conv-gone', '');   // tmux 里没有这个会话
  await sleep(300);

  // ── dry-run：只出计划，窗格一个字没动 ──
  const screenBefore = tmuxEnv.capture('=r-claude:');
  const dry = await runCli(['agents', 'restore', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.out + dry.err);
  const byName = Object.fromEntries(dry.json.plan.map((p) => [p.name, p]));
  const quoted = `'${projDir}'`;
  assert.equal(byName['r-claude'].command, `cd ${quoted} && claude --resume conv-claude-1`);
  assert.equal(byName['r-codex'].command, `cd ${quoted} && codex --no-daemon resume conv-codex-1`);
  assert.equal(byName['r-open'].command, `cd ${quoted} && opencode --session ses_open1`);
  for (const name of ['r-claude', 'r-codex', 'r-open']) assert.equal(byName[name].action, 'resume', name);
  assert.match(byName['r-busy'].reason, /前台在跑 sleep/);
  assert.match(byName['r-copy'].reason, /copy-mode/);
  assert.match(byName['r-nested'].reason, /前台有子进程/);
  assert.match(byName['r-ended'].reason, /主动退出/);
  assert.match(byName['r-live'].reason, /命令行带着它/);
  assert.match(byName['r-registry'].reason, /claude 进程 \d+ 正在跑它/);
  assert.match(byName['r-gone'].reason, /tmux 里没有这个会话/);
  await sleep(500);
  assert.deepEqual(argvEntries().filter((e) => e.argv.includes('conv-claude-1')), []);
  assert.equal(tmuxEnv.capture('=r-claude:'), screenBefore, 'dry-run 不往窗格送任何按键');

  // ── 只恢复一个会话 ──
  const baseline = argvEntries().length;
  const one = await runCli(['agents', 'restore', '--session', 'r-codex', '--json']);
  assert.equal(one.code, 0, one.out + one.err);
  assert.deepEqual(one.json.plan.map((p) => [p.name, p.action, p.started]), [['r-codex', 'resume', true]]);
  const codex = await until(() => argvEntries().length > baseline && argvEntries().slice(baseline), 'codex 替身起来');
  assert.deepEqual(codex.map((e) => [e.as, e.argv, e.cwd]), [['codex', ['--no-daemon', 'resume', 'conv-codex-1'], projDir]]);

  // ── 全量：codex 已经活了（命令行带着它）不再送；claude / opencode 接回 ──
  const all = await runCli(['agents', 'restore', '--json']);
  assert.equal(all.code, 0, all.out + all.err);
  const resumed = Object.fromEntries(all.json.plan.filter((p) => p.action === 'resume').map((p) => [p.name, p.started]));
  assert.deepEqual(resumed, { 'r-claude': true, 'r-open': true });
  assert.match(all.json.plan.find((p) => p.name === 'r-codex').reason, /对话正在运行/);
  await until(() => argvEntries().length >= baseline + 3, 'claude / opencode 替身起来');
  const started = argvEntries().slice(baseline + 1).map((e) => [e.as, e.argv]).sort();
  assert.deepEqual(started, [['claude', ['--resume', 'conv-claude-1']], ['opencode', ['--session', 'ses_open1']]]);

  // ── 再跑一次：全部判为正在运行，一条都不送；忙的窗格里的进程没被动过 ──
  const again = await runCli(['agents', 'restore', '--json']);
  assert.deepEqual(again.json.plan.filter((p) => p.action === 'resume'), []);
  await sleep(500);
  assert.equal(argvEntries().length, baseline + 3);
  assert.equal(paneField(busyPane, 'pane_current_command'), 'sleep');
  assert.equal(paneField(copyPane, 'pane_in_mode'), '1');
  await killServer();
});
