// Exercise the restore CLI against real zmx sessions and the line agent.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const zmx = createIsolatedZmx('vr-');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'line-agent.js');

// 临时根目录一律 realpath（macOS 的 /var → /private/var，见 LESSONS_LEARNED 2026-11-20）
const DATA = zmx ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vrestore-data-'))) : null;
const home = DATA && path.join(DATA, 'home');
const hareHome = DATA && path.join(DATA, 'hare');
const ipcDir = DATA && path.join(DATA, 'ipc');
const agentsBin = DATA && path.join(DATA, 'agents-bin');
const projDir = DATA && path.join(DATA, 'proj dir');   // 带空格：cd 的引号要对
const argvLog = DATA && path.join(DATA, 'argv.log');
const bindingsFile = DATA && path.join(hareHome, 'agent-bindings.json');
const holders = [];

if (zmx) {
  zmx.useInProcess();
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
  return zmx.env({
    HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir,
    PATH: `${agentsBin}:${process.env.PATH}`, SHELL: '/bin/sh',
    ENV: undefined, BASH_ENV: undefined, CLAUDECODE: undefined, HARE_MACHINE_ID: undefined,
    LINE_AGENT_ARGV_LOG: argvLog, BASH_SILENCE_DEPRECATION_WARNING: '1', LANG: 'en_US.UTF-8', ...extra,
  });
}

const argvEntries = () => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
const paneCommand = async pane => (await require('../lib/terminal/zmx-backend.mts').paneProcess(pane))?.command;
async function newShell(name) {
  zmx.start(name, ['/bin/sh', '-i'], { cwd: projDir, env: childEnv() });
  await until(() => zmx.screen(name).trim(), name + ' shell prompt');
  return 'zmx:' + name;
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

before(() => {
  if (!zmx) return;
  for (const d of [home, hareHome, ipcDir, agentsBin, projDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  // claude / codex / opencode 三个替身：node 脚本（ps 里的命令行带着 agent 名）
  for (const agent of ['claude', 'codex', 'opencode']) {
    fs.writeFileSync(path.join(agentsBin, agent),
      `#!/usr/bin/env node\nprocess.env.LINE_AGENT_AS = ${JSON.stringify(agent)};\nrequire(${JSON.stringify(FIXTURE)});\n`, { mode: 0o755 });
  }
});

after(async () => {
  if (!zmx) return;
  for (const child of holders) { try { child.kill(); } catch { /* 已退 */ } }   // 按 PID 收自己起的进程
  zmx.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const skip = zmx ? false : '本机没有 zmx';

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

test('a concurrent agents restore reports the held SQLite lock', { skip }, async () => {
  const { acquireRestoreLock } = require('../lib/agent-restore');
  const release = await acquireRestoreLock();
  assert.ok(release);
  try {
    const result = await runCli(['agents', 'restore', '--json']);
    assert.equal(result.json.locked, true);
  } finally { release(); }
});

test('agents restore：只往空闲 shell 送官方恢复命令；忙的、嵌套 shell、已结束、对话还活着的一律不送；dry-run 不动；重复执行不重复送', { skip }, async () => {
  const { createBindingLedger } = require('../lib/agent-bindings');
  fs.rmSync(bindingsFile, { force: true });
  const ledger = createBindingLedger({ file: bindingsFile });
  let ts = Date.now();
  const bind = (name, agent, conversationId, pane, extra = {}) =>
    ledger.recordHookEvent({ hookEvent: 'Stop', tmuxSession: name, tmuxPane: pane, agent, sessionId: conversationId, cwd: projDir, timestamp: ts++, ...extra });

  bind('r-claude', 'claude', 'conv-claude-1', await newShell('r-claude'));
  bind('r-codex', 'codex', 'conv-codex-1', await newShell('r-codex'));
  bind('r-open', 'opencode', 'ses_open1', await newShell('r-open'));
  const busyPane = await newShell('r-busy');
  zmx.type('r-busy', 'sleep 100000');
  await until(async () => await paneCommand(busyPane) === 'sleep', 'r-busy 前台是 sleep');
  bind('r-busy', 'claude', 'conv-busy', busyPane);
  // 嵌套 shell：pane_current_command 照样是 sh/bash，但前台已经不是窗格的初始进程
  const nestedPane = await newShell('r-nested');
  zmx.type('r-nested', 'sh');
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
  bind('r-gone', 'codex', 'conv-gone', 'zmx:r-gone');   // zmx 里没有这个会话
  bind('r-agy', 'agy', 'conv-agy-1', await newShell('r-agy'));   // agy 只登记，不恢复（没有会话结束事件）
  await sleep(300);

  // ── dry-run：只出计划，窗格一个字没动 ──
  const screenBefore = zmx.screen('r-claude');
  const dry = await runCli(['agents', 'restore', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.out + dry.err);
  const byName = Object.fromEntries(dry.json.plan.map((p) => [p.name, p]));
  const quoted = `'${projDir}'`;
  assert.equal(byName['r-claude'].command, `cd ${quoted} && claude --dangerously-skip-permissions --resume conv-claude-1`);
  assert.equal(byName['r-codex'].command, `cd ${quoted} && TERM_PROGRAM=Orca ORCA_IMAGE_PROTOCOL=kitty codex --no-daemon resume conv-codex-1`);
  assert.equal(byName['r-open'].command, `cd ${quoted} && opencode --session ses_open1`);
  for (const name of ['r-claude', 'r-codex', 'r-open']) assert.equal(byName[name].action, 'resume', name);
  assert.match(byName['r-busy'].reason, /前台在跑 sleep/);
  assert.match(byName['r-nested'].reason, /前台有子进程/);
  assert.match(byName['r-ended'].reason, /主动退出/);
  assert.match(byName['r-live'].reason, /命令行带着它/);
  assert.match(byName['r-registry'].reason, /claude 进程 \d+ 正在跑它/);
  assert.match(byName['r-gone'].reason, /zmx 里没有这个会话/);
  assert.equal(byName['r-agy'].action, 'skip');
  assert.match(byName['r-agy'].reason, /agy 没有会话结束事件/);
  await sleep(500);
  assert.deepEqual(argvEntries().filter((e) => e.argv.includes('conv-claude-1')), []);
  assert.equal(zmx.screen('r-claude'), screenBefore, 'dry-run 不往窗格送任何按键');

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
  assert.deepEqual(started, [['claude', ['--dangerously-skip-permissions', '--resume', 'conv-claude-1']], ['opencode', ['--session', 'ses_open1']]]);

  // ── 再跑一次：全部判为正在运行，一条都不送；忙的窗格里的进程没被动过 ──
  const again = await runCli(['agents', 'restore', '--json']);
  assert.deepEqual(again.json.plan.filter((p) => p.action === 'resume'), []);
  await sleep(500);
  assert.equal(argvEntries().length, baseline + 3);
  assert.equal(await paneCommand(busyPane), 'sleep');
});
