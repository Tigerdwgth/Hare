// tests/migration-real-agents.test.js
// 对话迁移第二层：真 Claude Code / Codex / OpenCode 的「暗号」测试（docs/agent-tasks.md 7.3 节）。
// 会花真钱、要登录凭据，默认跳过：`HARE_REAL_AGENT_E2E=1 env -u TMUX node --test tests/migration-real-agents.test.js`
// 只测其中几家：`HARE_REAL_AGENTS=claude,opencode`（默认三家；没装 / 没凭据的那家跳过并写明原因）。
//
// 全是真组件：真 relay 进程、两个真 daemon 子进程（各自独立 HOME / HARE_HOME / 私有 tmux socket）、真 git 仓库、
// 真 agent TUI（凭据只读，配置在临时 HOME，tests/helpers/real-agents.js）、真 `hare agents migrate`。
// 每家：A 上首轮告诉它一个随机暗号 → 迁到 B → 在 B 的新会话里问暗号 → 从 B 上这段对话自己的记录里读回答，必须是那个暗号。
// 驱动规则同 messaging-real-agents：只在认出界面时发键（信任文件夹框），认不出就带着抓屏失败，绝不盲发。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { createIsolatedTmux } = require('./helpers/isolated-tmux');
const { stageAgentHome, codexThrottled } = require('./helpers/real-agents');
const { createRelay, until, sleep, git, CLI } = require('./helpers/migration-env');

const ENABLED = process.env.HARE_REAL_AGENT_E2E === '1';
const WANT = (process.env.HARE_REAL_AGENTS || 'claude,codex,opencode').split(',').map((s) => s.trim()).filter(Boolean);
const GATE = !ENABLED ? '设 HARE_REAL_AGENT_E2E=1 才跑（真 agent、要凭据、花钱）' : false;
const DATA = ENABLED ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vmigreal-'))) : null;
const STARTED = Date.now();
const SESS = { claude: 'cc-rcla', codex: 'cc-rcdx', opencode: 'cc-rocd' };

let relay;
const M = {};

/** 一台真机器：私有 tmux + 临时 HOME（真凭据只读拷入）+ 真 daemon。 */
function machine(name, token) {
  const tmux = createIsolatedTmux(`vmr${name.slice(-1)}-`);
  if (!tmux) throw new Error('本机没有 tmux');
  let stage = null;
  try {
    stage = stageAgentHome({ want: WANT, shimDir: tmux.shimDir });
    return setupMachine(name, token, tmux, stage);
  } catch (e) {
    tmux.kill();                    // 搭到一半失败：只收自己的私有 server 与临时目录
    stage?.cleanup();
    throw e;
  }
}

function setupMachine(name, token, tmux, stage) {
  fs.mkdirSync(stage.hareHome, { recursive: true, mode: 0o700 });
  // 恢复命令里写的是 agent 本名：claude 也走带令牌的启动器（codex / opencode 的凭据已在临时 HOME 里）
  if (stage.available.claude === true) fs.writeFileSync(path.join(tmux.shimDir, 'claude'), `#!/bin/sh\nexec ${JSON.stringify(path.join(tmux.shimDir, 'claude-run'))} "$@"\n`, { mode: 0o755 });
  const work = path.join(stage.home, 'work');
  fs.mkdirSync(work, { recursive: true });
  const env = tmux.env({
    ...stage.env, CLAUDE_CONFIG_DIR: undefined, XDG_DATA_HOME: undefined, XDG_CONFIG_HOME: undefined, HARE_MACHINE_ID: undefined,
    CLAUDECODE: undefined, CLAUDE_CODE_ENTRYPOINT: undefined, GIT_DIR: undefined, GIT_WORK_TREE: undefined,
  });
  const t = (args) => tmux.tmux(args, { env });
  if (t(['new-session', '-d', '-s', 'keep', '-x', '160', '-y', '45', 'sleep 1000000']).status !== 0) throw new Error('起 tmux 失败');
  t(['set-option', '-g', 'default-command', '/bin/sh']);   // 非登录 shell：PATH 原样继承（避免 path_helper 把 shim 挤后）
  t(['new-session', '-d', '-s', 'cc-ctl', '-x', '120', '-y', '30', 'sleep 1000000']);
  fs.writeFileSync(path.join(stage.hareHome, 'config.json'), JSON.stringify({
    machineId: name, defaultWorkDir: work, centralServer: { enabled: true, url: relay.url, machineToken: token, machineId: name },
    migration: { workspaceRoots: [work] },
    // 这条测的是 tmux 机器：默认后端已是 zmx（docs/terminal-backends.md），显式选 tmux
    terminal: { backend: 'tmux' },
  }), { mode: 0o600 });
  const log = fs.openSync(path.join(stage.root, 'daemon.log'), 'a');
  const daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  const screen = (s) => t(['capture-pane', '-p', '-J', '-t', `=${s}:`, '-S', '-80']).stdout || '';
  return {
    name, tmux, stage, work, env, t, daemon, screen,
    keys: (s, ...k) => t(['send-keys', '-t', `=${s}:`, ...k]),
    has: (s) => t(['has-session', '-t', `=${s}`]).status === 0,
    cli: (args) => new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env: { ...env, TMUX: tmux.tmuxEnvValue(), TMUX_PANE: tmux.paneOf('cc-ctl') }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d; });
      child.stderr.on('data', (d) => { err += d; });
      child.on('close', (code) => { let json = null; try { json = JSON.parse(out); } catch { /* */ } resolve({ code, json, out, err }); });
    }),
  };
}

function sessionOf(machineId, sid) {
  for (const m of [...M.browser.msgs].reverse()) {
    if (m.type === 'active_sessions' && m.machineId === machineId) return (m.sessions || []).find((s) => s.sessionId === sid) || null;
  }
  return null;
}

/** 回答 Claude 的「信任此文件夹」框（认出才按键）；返回是否答过。 */
function answerTrust(mach, s) {
  const scr = mach.screen(s);
  if (!/Yes, I trust this folder|Do you trust the files in this folder/.test(scr)) return false;
  if (/❯\s*(1\.\s*)?Yes/.test(scr)) mach.keys(s, 'Enter');
  else if (/❯\s*(\d\.\s*)?No/.test(scr)) mach.keys(s, 'Up');
  return true;
}

/** 这段对话在 B 上自己的记录里，问暗号那一条用户消息之后的助手回答（按记录顺序，不按时间戳：迁移说明那一轮的尾巴可能晚到）。 */
function answersAfter(agent, home, conv, question) {
  const jsonl = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const find = (dir, re) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => re.test(f)).map((f) => path.join(dir, f)) : []);
  const after = (rows, isQuestion) => rows.slice(rows.findIndex(isQuestion) + 1 || rows.length);
  const text = (c) => (typeof c === 'string' ? c : (c || []).filter((x) => x.type === 'text' || x.type === 'input_text').map((x) => x.text).join(''));
  if (agent === 'claude') {
    const rows = find(path.join(home, '.claude', 'projects'), new RegExp(`${conv}\\.jsonl$`)).flatMap(jsonl);
    return after(rows, (d) => d.type === 'user' && text(d.message?.content).includes(question))
      .filter((d) => d.type === 'assistant').flatMap((d) => (d.message?.content || []).filter((c) => c.type === 'text').map((c) => c.text));
  }
  if (agent === 'codex') {
    const rows = find(path.join(home, '.codex', 'sessions'), new RegExp(`-${conv}\\.jsonl$`)).flatMap(jsonl);
    return after(rows, (d) => d.type === 'response_item' && d.payload?.role === 'user' && text(d.payload.content).includes(question))
      .filter((d) => d.type === 'event_msg' && d.payload?.type === 'agent_message').map((d) => d.payload.message);
  }
  const r = spawnSync('opencode', ['export', conv], { env: M.B.env, encoding: 'utf8', timeout: 120_000 });
  if (r.status !== 0) return [];
  const msgs = JSON.parse(r.stdout).messages;
  return after(msgs, (m) => m.info.role === 'user' && m.parts.some((p) => p.type === 'text' && p.text.includes(question)))
    .filter((m) => m.info.role === 'assistant').flatMap((m) => m.parts.filter((p) => p.type === 'text').map((p) => p.text));
}

before(async () => {
  if (!ENABLED) return;
  try {
    await setup();
  } catch (e) {
    console.error(`--- relay.log ---\n${relay?.log().slice(-3000) || ''}`);   // e.stack 里的说明是创建时定的，附在 message 上不显示
    throw e;
  }
});

async function setup() {
  process.env.DB_PATH = path.join(DATA, 'users.db');
  process.env.JWT_SECRET = 'migration-e2e-secret';
  const auth = require('../packages/server/auth.js');
  const owners = require('../packages/server/session-owners.js');
  const machineTokens = require('../packages/server/machine-tokens.js');
  await auth.createUser('alice', 'alice-pass');
  await auth.updateProfile('alice', { migration: { allowAgents: true } });
  await owners.init();
  await machineTokens.init();
  const tokens = {};
  for (const id of ['real-a', 'real-b']) {
    tokens[id] = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: id }).code).machineToken;
    machineTokens.setDefaultOwner(id, 'alice');
    for (const s of ['ctl', 'keep', ...Object.values(SESS).map((x) => x.slice(3))]) owners.setOwner(id, s, 'alice');
  }
  relay = createRelay({ dataDir: DATA });
  await relay.start();
  M.A = machine('real-a', tokens['real-a']);
  M.B = machine('real-b', tokens['real-b']);
  // 真 git：裸 origin，A 有未推送提交与未提交改动，B 有一份干净 clone（不同路径）
  const origin = path.join(DATA, 'origin.git');
  git(DATA, ['init', '--bare', '-b', 'main', origin]);
  const repoA = path.join(M.A.work, 'proj');
  git(M.A.work, ['clone', origin, repoA]);
  fs.writeFileSync(path.join(repoA, 'README.md'), '# proj\n');
  git(repoA, ['add', '-A']);
  git(repoA, ['commit', '-m', 'init']);
  git(repoA, ['push', 'origin', 'HEAD:main']);
  git(M.B.work, ['clone', origin, path.join(M.B.work, 'projB')]);
  fs.writeFileSync(path.join(repoA, 'feature.txt'), 'local\n');
  git(repoA, ['add', '-A']);
  git(repoA, ['commit', '-m', 'unpushed']);
  fs.appendFileSync(path.join(repoA, 'README.md'), 'dirty\n');
  M.repoA = repoA;
  M.browser = await relay.browser('alice', 'alice-pass');
  await until(() => [...M.browser.msgs].reverse().find((m) => m.type === 'machine_list')?.machines.filter((m) => m.capabilities.includes('migrate/1')).length === 2,
    '两台 daemon 连上并声明 migrate/1', 30_000);
}

after(async () => {
  if (!ENABLED) return;
  M.browser?.close();
  const changed = [];
  for (const m of [M.A, M.B].filter(Boolean)) {
    if (m.daemon.exitCode === null) {
      m.daemon.kill('SIGTERM');     // 按 PID：自己起的 daemon
      await Promise.race([new Promise((r) => m.daemon.once('exit', r)), sleep(5000)]);
    }
    m.tmux.kill();                  // 只是 -S 指定的私有 server
    changed.push(...m.stage.changedOriginals());
    // agent 退出后还可能往临时 HOME 的 Library/ 里补写（macOS），删除要能重试
    await sleep(1000);
    fs.rmSync(m.stage.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
  await relay?.kill('SIGTERM');
  fs.rmSync(DATA, { recursive: true, force: true });
  assert.deepEqual(changed, [], '用户真实凭据文件没被改动');
});

const BOOT = {
  claude: (first) => ['claude', '--dangerously-skip-permissions', first],
  codex: (first) => ['codex', '-c', 'check_for_update_on_startup=false', '-s', 'danger-full-access', '-a', 'never', first],
  opencode: (first) => ['opencode', '--prompt', first],
};

for (const agent of ['claude', 'codex', 'opencode']) {
  test(`真 ${agent}：告诉暗号 → 迁到 B（新 worktree）→ B 上问暗号答对`, { skip: GATE }, async (t) => {
    if (M.A.stage.available[agent] !== true) { t.skip(String(M.A.stage.available[agent] || '没选（HARE_REAL_AGENTS）')); return; }
    const name = SESS[agent];
    const sid = name.slice(3);
    const secret = crypto.randomBytes(3).toString('hex').toUpperCase();
    const cwd = path.join(M.repoA, 'src');
    fs.mkdirSync(cwd, { recursive: true });
    const r0 = M.A.t(['new-session', '-d', '-s', name, '-x', '160', '-y', '45', '-c', cwd]);
    assert.equal(r0.status, 0, r0.stderr);
    await sleep(800);
    const argv = BOOT[agent](`暗号是 ${secret}。记住它，只回复「收到」，不要用任何工具`);
    M.A.t(['send-keys', '-t', `=${name}:`, '-l', argv.map((a, i) => (i === 0 ? a : `'${a}'`)).join(' ')]);
    M.A.keys(name, 'Enter');
    const diagA = () => `${M.A.screen(name)}\n${agent === 'codex' ? codexThrottled(M.A.stage.home, STARTED) || '' : ''}`;
    await until(() => { answerTrust(M.A, name); return sessionOf('real-a', sid)?.phase === 'idle' && sessionOf('real-a', sid)?.conversationId; },
      'A 上做完首轮并报 idle', 180_000, diagA);
    const conv = sessionOf('real-a', sid).conversationId;

    // 迁移命令在 A 的 cc-ctl 里跑；B 的新会话里弹信任框时像用户一样点「信任」（只在认出时按键）
    let trustedOnB = false;
    let lastScreenB = '';     // 失败回滚会关掉 B 的新会话：留一份最后的屏幕当现场
    const watcher = setInterval(() => {
      if (!M.B.has(name)) return;
      lastScreenB = M.B.screen(name) || lastScreenB;
      if (answerTrust(M.B, name)) trustedOnB = true;
    }, 1000);
    let r;
    try {
      r = await M.A.cli(['agents', 'migrate', `real-a/${sid}`, '--to', 'real-b', '--json']);
    } finally {
      clearInterval(watcher);
    }
    assert.equal(r.code, 0, `${r.json?.migration?.error?.message || r.out}\n${r.err}\n--- B 新会话最后的屏幕 ---\n${lastScreenB}`);
    const m = r.json.migration;
    assert.equal(m.state, 'done');
    t.diagnostic(`B 上${trustedOnB ? '弹了' : '没弹'}信任框；恢复命令：${m.plan.resumeCommand}`);
    assert.ok(!M.A.has(name), 'A 的源会话已关');

    const target = `cc-${m.target.sessionId}`;
    await until(() => sessionOf('real-b', m.target.sessionId)?.phase === 'idle', 'B 上答完迁移说明', 120_000, () => M.B.screen(target));
    // OpenCode 是「run 答完迁移说明 → 再开 TUI」两段：等 TUI 画出输入框（页脚的 ctrl+p）再打字；打完确认字在框里再回车
    if (agent === 'opencode') await until(() => /ctrl\+p/.test(M.B.screen(target)), 'B 上 OpenCode TUI 就绪', 60_000, () => M.B.screen(target));
    await sleep(1500);
    const question = '我之前告诉你的暗号是什么？只回复暗号本身，不要用任何工具';
    M.B.keys(target, '-l', question);
    await until(() => M.B.screen(target).replace(/\s+/g, '').includes('我之前告诉你的暗号'), 'B 的输入框里出现打的字', 10_000, () => M.B.screen(target));
    M.B.keys(target, 'Enter');
    const answer = await until(() => answersAfter(agent, M.B.stage.home, conv, question).join(' ').trim() || null,
      'B 上的回答', 180_000, () => `${M.B.screen(target)}\n${agent === 'codex' ? codexThrottled(M.B.stage.home, STARTED) || '' : ''}`);
    assert.ok(answer.toUpperCase().includes(secret), `B 上答的是「${answer}」，暗号是 ${secret}`);
  });
}
