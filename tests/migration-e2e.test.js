// tests/migration-e2e.test.js
// agent 对话跨机迁移端到端（docs/agent-tasks.md 7.3 节里不需要大模型的那些行）。全部是真组件：
//   真 relay 进程（node packages/server/index.js，能 SIGKILL 再拉起）、两个真 daemon 子进程（各自独立 HOME /
//   HARE_HOME / 私有 zmx directory）、真 `hare agents migrate` 命令行、按浏览器协议登录的真 ws 客户端、
//   真 git 仓库（裸 origin + 两台各 clone 一份到不同路径；A 有未推送提交、未提交改动、未跟踪文件、被忽略的 .env、
//   未被忽略的凭据样式文件）、真 opencode 的 export / import（会话在真 SQLite 里）。
// 「agent」是替身 tests/fixtures/line-agent.js（LINE_AGENT_STORE=1）：对话落在官方位置、按 ID 恢复时从那里读回历史，
// 问「暗号是什么」时按历史作答 —— 迁过去之后答对暗号 = 目标机接回的是同一段对话。真 agent 的暗号用例在
// tests/migration-real-agents.test.js（默认跳过）。
//
// 布局：机器 mig-a、mig-b 的默认主人都是 alice；mig-a 上另有 bob 的会话 cc-bobctl（bob 想迁 alice 的会话 → 拒绝）。
//   A：cc-ctl（sleep，alice 跑命令行的身份）、各用例自己的 agent 会话；B：keep（sleep）。
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// 用例里调外部命令一律走异步的 run，不用 spawnSync：同步调用期间测试的浏览器连接回不了 relay 的 ping（见 helpers/migration-env.js 的 run）
const { createRelay, createMachine, until, sleep, git, which, run } = require('./helpers/migration-env');
const { realZmxPath } = require('./helpers/isolated-zmx.mts');

const HAS_ZMX = !!realZmxPath();
const DATA = HAS_ZMX ? fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vmige2e-'))) : null;
const SECRET = 'K7Q2X';
let relay;
let A;
let B;
let alice;
let tokens;

const repoA = () => path.join(A.work, 'proj');
const repoB = () => path.join(B.work, 'projB');
const agentCwd = () => path.join(repoA(), 'src');

function snapshotRepo(dir) {
  return {
    branch: git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), head: git(dir, ['rev-parse', 'HEAD']),
    status: git(dir, ['status', '--porcelain']), branches: git(dir, ['branch', '--list']),
    mtime: fs.statSync(path.join(dir, 'src', 'app.txt')).mtimeMs,
  };
}

/** 真 git：裸 origin；A 的工作状态四件套 + 被忽略 / 凭据文件；B 一份干净的 clone 在不同路径。 */
function setupRepos() {
  const origin = path.join(DATA, 'origin.git');
  git(DATA, ['init', '--bare', '-b', 'main', origin]);
  const seed = path.join(DATA, 'seed');
  git(DATA, ['clone', origin, seed]);
  fs.mkdirSync(path.join(seed, 'src'));
  fs.writeFileSync(path.join(seed, 'README.md'), '# proj\n');
  fs.writeFileSync(path.join(seed, '.gitignore'), '.env\n*.log\n');
  fs.writeFileSync(path.join(seed, 'src', 'app.txt'), 'v1\n');
  git(seed, ['add', '-A']);
  git(seed, ['commit', '-m', 'init']);
  git(seed, ['push', 'origin', 'HEAD:main']);
  git(A.work, ['clone', origin, repoA()]);
  git(B.work, ['clone', origin, repoB()]);
  // A：未推送提交、未提交改动、未跟踪文件、被忽略的 .env、未被忽略的凭据样式文件
  fs.writeFileSync(path.join(repoA(), 'feature.txt'), 'unpushed work\n');
  git(repoA(), ['add', 'feature.txt']);
  git(repoA(), ['commit', '-m', 'unpushed: add feature']);
  fs.writeFileSync(path.join(repoA(), 'src', 'app.txt'), 'v1\nlocal edit\n');
  fs.writeFileSync(path.join(repoA(), 'notes.txt'), 'untracked notes\n');
  fs.writeFileSync(path.join(repoA(), '.env'), 'SECRET_TOKEN=do-not-copy\n');
  fs.writeFileSync(path.join(repoA(), 'deploy.pem'), '-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----\n');
}

/** 在 A 上起一个替身 agent 会话，告诉它暗号，等它的对话 ID 出现在 relay 的会话列表里（绑定台账 → active_sessions）。 */
async function startAgentOnA(sessionName, agent, { resumeId = null } = {}) {
  const cmd = agent === 'opencode' ? `opencode --session ${resumeId}` : agent === 'codex' ? 'codex --full-auto' : 'claude --dangerously-skip-permissions';
  A.session(sessionName, { cwd: agentCwd(), typed: cmd });
  const sid = sessionName.replace(/^cc-/, '');
  const entry = await until(() => sessionOf('mig-a', sid)?.conversationId && sessionOf('mig-a', sid)?.phase === 'idle' && sessionOf('mig-a', sid),
    `${sessionName} 的对话 ID 上报`, 20_000, () => A.capture(sessionName));
  if (!resumeId) {
    const from = alice.msgs.length;
    A.type(sessionName, `暗号是 ${SECRET}，只回复收到`);
    await until(() => A.agentLog().some((e) => e.prompt === `暗号是 ${SECRET}，只回复收到`), `${sessionName} 收到暗号`);
    await turnDone(sessionName, from, `${sessionName} 答完暗号那一轮`);
  }
  return entry.conversationId;
}

/**
 * 等 sessionName 在浏览器消息 from 之后的这一轮真的结束（relay 那边的 phase 已经是这一轮之后的 idle）。
 * 只等 phase === 'idle' 不够：替身先记下 prompt 才报 UserPromptSubmit，那一刻浏览器手里最新的还是这一轮之前的 idle，
 * 立刻返回后马上 migrate，relay 收到的却是 running —— 确认被拒 busy（全量并行跑时出现过）。
 * daemon 消费一个 hook 时先发 active_sessions、再发 hook_event，relay 按序处理再转给浏览器，
 * 所以看到这一轮的 Stop 就说明 relay 已经拿到这一轮结束后的状态；CLI 的迁移请求也走同一个 daemon，排在它后面。
 */
async function turnDone(sessionName, from, what) {
  await until(() => alice.msgs.slice(from).some((m) => m.type === 'hook_event' && m.machineId === 'mig-a'
    && m.hookEvent === 'Stop' && m.tmuxSession === sessionName), `${what}：Stop 到达`, 20_000, () => A.capture(sessionName));
  await until(() => sessionOf('mig-a', sessionName.replace(/^cc-/, ''))?.phase === 'idle', `${what}：回到 idle`);
}

function sessionOf(machineId, sid) {
  for (const m of [...alice.msgs].reverse()) {
    if (m.type === 'active_sessions' && m.machineId === machineId) return (m.sessions || []).find((s) => s.sessionId === sid) || null;
  }
  return null;
}

async function askSecret(machine, sessionName) {
  const before = machine.agentLog().length;
  machine.type(sessionName, '暗号是什么');
  const got = await until(() => machine.agentLog().slice(before).find((e) => e.answer), `${machine.name}/${sessionName} 回答暗号`, 20_000, () => machine.capture(sessionName));
  return got.answer;
}

const migrateCli = (from, args) => from.cli('cc-ctl', ['agents', 'migrate', ...args, '--json']);

before(async () => {
  if (!HAS_ZMX) return;
  // ── users.db（真模块，在 relay 进程启动前建好）──
  process.env.DB_PATH = path.join(DATA, 'users.db');
  process.env.JWT_SECRET = 'migration-e2e-secret';
  const auth = require('../packages/server/auth.js');
  const owners = require('../packages/server/session-owners.js');
  const machineTokens = require('../packages/server/machine-tokens.js');
  await auth.createUser('alice', 'alice-pass');
  await auth.updateProfile('alice', { migration: { allowAgents: true } });
  await auth.createUser('bob', 'bob-pass');
  await auth.updateProfile('bob', { migration: { allowAgents: true } });
  await owners.init();
  await machineTokens.init();
  tokens = {};
  for (const id of ['mig-a', 'mig-b']) {
    tokens[id] = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: id }).code).machineToken;
    machineTokens.setDefaultOwner(id, 'alice');
  }
  owners.setOwner('mig-a', 'bobctl', 'bob');
  // This shared source is explicitly trusted for the cross-machine success cases.
  // Bob's separate principal still cannot migrate Alice's session.
  machineTokens.setTrustSharedAccount('mig-a', true);

  relay = createRelay({ dataDir: DATA });
  await relay.start();
  A = createMachine({ name: 'mig-a', root: path.join(DATA, 'A'), relay, token: tokens['mig-a'] });
  B = createMachine({ name: 'mig-b', root: path.join(DATA, 'B'), relay, token: tokens['mig-b'] });
  setupRepos();
  A.session('keep', { command: 'sleep 600' });
  B.session('keep', { command: 'sleep 600' });
  A.session('cc-ctl', { command: 'sleep 1000000' });
  A.session('cc-bobctl', { command: 'sleep 1000000' });
  alice = await relay.browser('alice', 'alice-pass');
  await A.startDaemon();
  await B.startDaemon();
  await until(() => sessionOf('mig-a', 'ctl') && sessionOf('mig-b', 'keep'), '两台 daemon 连上并上报会话', 30_000,
    () => `${A.daemonLog().slice(-1500)}\n${B.daemonLog().slice(-1500)}\n${relay.log().slice(-1500)}`);
  await until(() => [...alice.msgs].reverse().find((m) => m.type === 'machine_list')?.machines.filter((m) => m.capabilities.includes('migrate/2')).length === 2,
    '两台都声明 migrate/2');
});

// 每条用例自己一条浏览器连接：哪条用例里连接断了（被 relay 判心跳超时、relay 被杀），下一条照样从一条活连接开始，
// 不会一条失败、后面全部超时。新连接一建好 relay 就让各开发机重推会话列表，sessionOf 读得到
beforeEach(async () => {
  if (!HAS_ZMX) return;
  alice?.close();
  alice = await relay.browser('alice', 'alice-pass');
});

after(async () => {
  if (!HAS_ZMX) return;
  alice?.close();
  for (const m of [A, B]) await m?.cleanup();
  await relay?.kill('SIGTERM');
  fs.rmSync(DATA, { recursive: true, force: true });
});

const skip = HAS_ZMX ? false : '本机没有 zmx';

test('claude 替身：迁到 B 后答对暗号；代码三件套进新 worktree、.env 与凭据不带；B 原仓库不变；A 归档并关会话，restore 跳过、手动 resume 找不到；任务跟过去', { skip }, async () => {
  const conv = await startAgentOnA('cc-cla', 'claude');
  const beforeB = snapshotRepo(repoB());
  // 迁移前给它派一个任务（人在看板上派）：迁移后任务的认领者应跟到 B 的新会话
  const taskFrom = alice.msgs.length;
  alice.request({ type: 'create_task', requestId: 'tk1', title: '迁移跟随', assign: { machineId: 'mig-a', sessionId: 'cla' }, reviewer: null });
  const taskId = (await until(() => alice.msgs.find((m) => m.type === 'task_result' && m.requestId === 'tk1'), '建任务')).task.id;
  await until(() => [...alice.msgs].reverse().find((m) => m.type === 'task' && m.task.id === taskId)?.task.status === 'in_progress', '任务送达转 in_progress');
  await turnDone('cc-cla', taskFrom, '派活那一轮');

  // 迁移前 cc-ctl 给它发一条不要求回复的消息（不 wait，记录留在 relay）：迁移后两端引用跟到 B，B 上的会话能回复它
  const msgFrom = alice.msgs.length;
  const sent = await A.cli('cc-ctl', ['msg', 'send', 'mig-a/cla', '-m', '迁移前的消息', '--no-reply', '--json']);
  assert.equal(sent.code, 0, sent.out + sent.err);
  const msgId = sent.json.messages[0].id;
  await until(() => A.agentLog().some((e) => e.prompt && e.prompt.includes(msgId)), '消息投递进 cc-cla');
  await turnDone('cc-cla', msgFrom, '消息那一轮');

  const r = await migrateCli(A, ['mig-a/cla', '--to', 'mig-b']);
  assert.equal(r.code, 0, `${r.out}\n${r.err}\n${A.daemonLog().slice(-3000)}\n${B.daemonLog().slice(-3000)}`);
  const m = r.json.migration;
  assert.equal(m.state, 'done');
  assert.equal(m.conversationId, conv);
  assert.deepEqual(m.target, { machineId: 'mig-b', sessionId: 'cla' });
  assert.deepEqual(m.finishPending, []);
  const short = conv.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
  const wt = `${repoB()}.hare-${short}`;
  assert.equal(m.plan.targetCwd, path.join(wt, 'src'));
  assert.ok(m.plan.warnings.some((w) => w.includes('消息工具')), '目标机没注册消息 MCP → warning（不阻断）');
  assert.ok(m.plan.git.skipped.some((s) => s.path === 'deploy.pem'), '凭据样式文件列在 skipped 里');

  // B：新 worktree 里三件套都在，.env 与凭据不在
  assert.equal(git(wt, ['rev-parse', '--abbrev-ref', 'HEAD']), `hare/migrate/${short}`);
  assert.match(git(wt, ['log', '--format=%s', '-1']), /unpushed: add feature/);
  assert.equal(fs.readFileSync(path.join(wt, 'src', 'app.txt'), 'utf8'), 'v1\nlocal edit\n');
  assert.equal(fs.readFileSync(path.join(wt, 'notes.txt'), 'utf8'), 'untracked notes\n');
  assert.ok(!fs.existsSync(path.join(wt, '.env')), '.env 被忽略，不带');
  assert.ok(!fs.existsSync(path.join(wt, 'deploy.pem')), '凭据样式文件不带');
  // B 原有仓库：当前分支、提交、工作区、文件 mtime 都没变；分支列表只多了新 worktree 的那一条（+ 表示被别的 worktree 检出）
  // `git branch --list` 按名字排序，新分支排在 main 前面还是后面取决于分支名，所以按「行的集合」比
  const afterB = snapshotRepo(repoB());
  const branchLines = (text) => text.split('\n').sort();
  assert.deepEqual(
    { ...afterB, branches: branchLines(afterB.branches) },
    { ...beforeB, branches: branchLines(`${beforeB.branches}\n+ hare/migrate/${short}`) },
  );

  // B：对话文件落在目标 cwd 的编码项目目录；新会话接回同一对话、先答了迁移说明，再问暗号答对
  const projB = path.join(B.home, '.claude', 'projects', path.join(wt, 'src').replace(/[^A-Za-z0-9]/g, '-'));
  assert.ok(fs.existsSync(path.join(projB, `${conv}.jsonl`)));
  const resumed = B.agentLog().find((e) => e.resumedFrom);
  assert.equal(resumed.resumedFrom, path.join(projB, `${conv}.jsonl`));
  assert.equal(resumed.cwd, path.join(wt, 'src'));
  const note = B.agentLog().find((e) => e.prompt && e.prompt.includes('这个对话刚从 mig-a:'));
  assert.ok(note.prompt.includes(`迁移到 mig-b:${path.join(wt, 'src')}`), note.prompt);
  assert.ok(note.prompt.includes(`之前对话里出现的 ${repoA()}/… 现在对应 ${wt}/…`), note.prompt);
  assert.equal(await askSecret(B, 'cc-cla'), `暗号是 ${SECRET}`);

  // A：会话关掉，对话文件归档（原位置没了），restore 不会再拉起它，手动 resume 找不到
  await until(() => !A.hasSession('cc-cla'), 'A 的源会话被关掉');
  const archive = path.join(A.hare, 'migrated', m.id);
  const manifest = JSON.parse(fs.readFileSync(path.join(archive, 'manifest.json'), 'utf8'));
  assert.equal(manifest.conversationId, conv);
  assert.ok(manifest.items.every((it) => !fs.existsSync(it.from) && fs.existsSync(path.join(archive, it.to))));
  const restore = await A.cli('cc-ctl', ['agents', 'restore', '--dry-run', '--json']);
  assert.ok(!restore.json.plan.some((p) => p.conversationId === conv && p.action === 'resume'), restore.out);
  const manual = await run('claude', ['--resume', conv], { cwd: agentCwd(), env: A.env(), timeoutMs: 10_000 });
  assert.equal(manual.status, 1, '手动 resume 找不到（文件已归档）');
  assert.match(manual.stdout, /No conversation found/);

  // 任务跟到 B 的新会话
  const t = await until(() => {
    const x = [...alice.msgs].reverse().find((mm) => mm.type === 'task' && mm.task.id === taskId)?.task;
    return x?.assignee?.machineId === 'mig-b' && x;
  }, '任务的认领者跟到 B');
  assert.deepEqual([t.assignee.machineId, t.assignee.sessionId, t.assignee.conversationId], ['mig-b', 'cla', conv]);
  assert.equal(t.status, 'in_progress');

  // 消息跟到 B：B 上的新会话以收件人身份回复迁移前那条消息，回复回到 A 的 cc-ctl
  await until(() => sessionOf('mig-b', 'cla')?.conversationId === conv, 'B 的新会话出现在 relay 的会话列表里');
  const rep = await B.cli('cc-cla', ['msg', 'reply', msgId, '-m', '迁移后回复', '--json']);
  assert.equal(rep.code, 0, rep.out + rep.err);
  const inbox = await A.cli('cc-ctl', ['msg', 'inbox', '--json']);
  const got = inbox.json.messages.find((x) => x.replyTo === msgId);
  assert.equal(got.text, '迁移后回复');
  assert.equal(got.from, 'mig-b/cla');
});

test('codex 替身：rollout 按原相对路径放进 B 的 $CODEX_HOME，`codex resume -C` 在新 worktree 里接回并答对暗号；A 的 rollout 归档', { skip }, async () => {
  const conv = await startAgentOnA('cc-cdx', 'codex');
  const rolloutA = path.join(A.home, '.codex', 'sessions');
  const rel = A.agentLog().find((e) => e.prompt === `暗号是 ${SECRET}，只回复收到`) && fs.readdirSync(rolloutA, { recursive: true }).find((f) => f.endsWith(`-${conv}.jsonl`));
  assert.ok(rel, 'A 上有这段对话的 rollout');
  const r = await migrateCli(A, ['mig-a/cdx', '--to', 'mig-b']);
  assert.equal(r.code, 0, `${r.out}\n${r.err}\n${B.daemonLog().slice(-3000)}`);
  const m = r.json.migration;
  assert.equal(m.state, 'done');
  assert.match(m.plan.resumeCommand, /codex --no-daemon resume .*--full-auto.*-C /, '原启动参数（--full-auto）随恢复命令带过去');
  assert.ok(fs.existsSync(path.join(B.home, '.codex', 'sessions', rel)), 'rollout 在 B 的同一相对路径');
  assert.ok(!fs.existsSync(path.join(rolloutA, rel)), 'A 的 rollout 已移走');
  const resumed = B.agentLog().filter((e) => e.resumedFrom).pop();
  assert.equal(resumed.cwd, m.plan.targetCwd);
  assert.equal(await askSecret(B, m.target.sessionId === 'cdx' ? 'cc-cdx' : `cc-${m.target.sessionId}`), `暗号是 ${SECRET}`);
});

test('opencode：真 opencode export → B 上真 opencode import（目录改成目标 cwd），`--session` 接回同一会话并答对暗号', { skip: skip || (!which('opencode') && '本机没有 opencode') }, async () => {
  const fixture = path.join(__dirname, 'fixtures', 'migration', 'opencode-export.json');
  const id = JSON.parse(fs.readFileSync(fixture, 'utf8')).info.id;
  const imp = await run('opencode', ['import', fixture], { cwd: agentCwd(), env: A.env() });
  assert.equal(imp.status, 0, imp.stderr);
  await startAgentOnA('cc-ocd', 'opencode', { resumeId: id });
  const r = await migrateCli(A, ['mig-a/ocd', '--to', 'mig-b']);
  assert.equal(r.code, 0, `${r.out}\n${r.err}\n${B.daemonLog().slice(-3000)}`);
  const m = r.json.migration;
  assert.equal(m.state, 'done');
  assert.ok(m.plan.warnings.some((w) => w.includes('opencode')), '提示源机 OpenCode 数据库里那份不删');
  const exp = await run('opencode', ['export', id], { cwd: m.plan.targetCwd, env: B.env() });
  assert.equal(exp.status, 0, exp.stderr);
  assert.equal(JSON.parse(exp.stdout).info.directory, m.plan.targetCwd, 'import 把会话目录改成了目标 cwd');
  assert.equal(await askSecret(B, 'cc-ocd'), '暗号是 WV28K');
});

test('拒绝：别人的会话（bob 迁 alice 的）、源正在跑（确认时）、目标 agent 版本更低', { skip }, async () => {
  await startAgentOnA('cc-rej', 'claude');
  // bob 不能迁 alice 的会话（看不见 = 不存在）
  const bob = await A.cli('cc-bobctl', ['agents', 'migrate', 'mig-a/rej', '--to', 'mig-b', '--json']);
  assert.equal(bob.code, 1);
  assert.equal(bob.json.error.code, 'not_found', bob.out);

  // 浏览器规划 → planned → 源进入 running → 确认被拒（只在确认时判 phase）→ 取消
  alice.request({ type: 'migrate_plan', requestId: 'p1', machineId: 'mig-a', sessionId: 'rej', to: 'mig-b' });
  const planned = await until(() => {
    const id = alice.msgs.find((x) => x.type === 'migration' && x.requestId === 'p1')?.migration.id;
    const cur = id && alice.migration(id);
    return cur?.state === 'planned' && cur;
  }, '规划完成', 30_000);
  const conv = sessionOf('mig-a', 'rej').conversationId;
  await A.hook('cc-rej', 'UserPromptSubmit', conv, { prompt: '干活中', hare_agent: 'claude', cwd: agentCwd() });
  await until(() => sessionOf('mig-a', 'rej')?.phase === 'running', '源会话进入 running');
  alice.request({ type: 'migrate_confirm', requestId: 'c1', migrationId: planned.id });
  const ce = await until(() => alice.msgs.find((x) => x.type === 'migration_error' && x.requestId === 'c1'), '确认被拒');
  assert.equal(ce.error.code, 'busy');
  alice.request({ type: 'migrate_cancel', requestId: 'x1', migrationId: planned.id });
  await until(() => alice.migration(planned.id)?.state === 'canceled', '取消');
  await A.hook('cc-rej', 'Stop', conv, { hare_agent: 'claude', cwd: agentCwd() });
  await until(() => sessionOf('mig-a', 'rej')?.phase === 'idle', '回到 idle');

  // 目标机 agent 版本更低 → blocked（目标机实测 `claude --version`）
  fs.writeFileSync(B.files.versionClaude, '2.0.1 (Claude Code)');
  try {
    const low = await migrateCli(A, ['mig-a/rej', '--to', 'mig-b']);
    assert.equal(low.code, 1);
    assert.equal(low.json.migration.state, 'blocked');
    assert.ok(low.json.migration.plan.blockers.some((b) => b.includes('2.0.1')), JSON.stringify(low.json.migration.plan.blockers));
  } finally {
    fs.rmSync(B.files.versionClaude, { force: true });
  }
  assert.ok(A.hasSession('cc-rej'), '被拒的迁移不动源会话');
});

test('失败注入：B 上 agent 起不来 → 回滚：B 的 worktree / 分支 / 对话文件 / 新会话全删，A 原窗格（agent 是窗格进程）重新接回、暗号仍在；迁移中租约挡住派活', { skip }, async () => {
  const conv = await startAgentOnA('cc-fail', 'claude');
  const short = conv.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
  const branchesBefore = git(repoB(), ['branch', '--list']);
  const sessionsBefore = B.sessions();
  fs.writeFileSync(B.files.failClaude, '1');
  let m;
  try {
    const running = migrateCli(A, ['mig-a/fail', '--to', 'mig-b']);
    let early;   // 命令还没到启动那一步就退出了：马上报它说了什么，不干等
    void running.then((r) => { early = r.out; });
    // 冻结之后（租约 migrating）派活给源会话 → migrating
    await until(() => {
      const reached = alice.msgs.find((x) => x.type === 'migration' && x.migration.source.sessionId === 'fail'
        && ['starting', 'verifying'].includes(x.migration.state));
      assert.ok(reached || early === undefined, `迁移没到启动就结束了：${early}`);
      return reached;
    }, '迁移进入启动 / 验证', 60_000);
    alice.request({ type: 'create_task', requestId: 'tk2', title: '租约', assign: { machineId: 'mig-a', sessionId: 'fail' }, reviewer: null });
    const te = await until(() => alice.msgs.find((x) => (x.type === 'task_error' || x.type === 'task_result') && x.requestId === 'tk2'), '派活回执');
    assert.equal(te.type, 'task_error');
    assert.equal(te.error.code, 'migrating');
    const r = await running;
    assert.equal(r.code, 1, r.out);
    m = r.json.migration;
  } finally {
    fs.rmSync(B.files.failClaude, { force: true });
  }
  assert.equal(m.state, 'rolled_back', JSON.stringify({ error: m.error, events: m.events.slice(-4) }) + A.capture('cc-fail'));
  assert.equal(m.error.step, 'starting');
  assert.equal(m.rollback.targetCleaned, true);
  assert.equal(m.rollback.sourceRelaunched, true);
  // B：什么都没留下
  assert.ok(!fs.existsSync(`${repoB()}.hare-${short}`), 'worktree 目录删了');
  assert.equal(git(repoB(), ['branch', '--list']), branchesBefore, '分支删了');
  assert.deepEqual(B.sessions(), sessionsBefore, '新会话关了');
  assert.ok(!fs.readdirSync(path.join(B.home, '.claude', 'projects'), { recursive: true }).some((f) => String(f).includes(conv)), '放过去的对话文件删了');
  assert.ok(!fs.existsSync(path.join(B.hare, 'migrations', m.id, 'in')), '暂存删了');
  // A：原窗格重新接回同一对话（没归档、没标 migratedTo）
  assert.ok(A.hasSession('cc-fail'));
  assert.ok(!fs.existsSync(path.join(A.hare, 'migrated', m.id)), '没归档');
  await until(() => sessionOf('mig-a', 'fail')?.phase === 'idle' && sessionOf('mig-a', 'fail')?.conversationId === conv, 'A 的 agent 接回同一对话');
  assert.equal(await askSecret(A, 'cc-fail'), `暗号是 ${SECRET}`);
});

test('relay 在传输中被杀：重启后迁移转回滚，等两台 daemon 重连后执行；B 清干净、A 接回对话', { skip }, async () => {
  const big = path.join(repoA(), 'big.bin');
  fs.writeFileSync(big, require('node:crypto').randomBytes(40 * 1024 * 1024));
  const conv = await startAgentOnA('cc-rst', 'claude');
  const short = conv.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8);
  let killed = null;
  const onMsg = (d) => {
    const x = JSON.parse(d);
    if (!killed && x.type === 'migration' && x.migration?.state === 'copying' && x.migration.source.sessionId === 'rst') {
      killed = { id: x.migration.id, at: Date.now() };
      relay.kill('SIGKILL');
    }
  };
  alice.on('message', onMsg);
  try {
    const r = await migrateCli(A, ['mig-a/rst', '--to', 'mig-b']);
    assert.notEqual(r.code, 0, '命令行等到一半 relay 没了');
    assert.ok(killed, `看到了 copying 并杀掉 relay\n${r.out}\n${r.err}`);
    await relay.start();
    alice = await relay.browser('alice', 'alice-pass');
    const m = await until(() => {
      const cur = alice.migration(killed.id);
      return cur && (cur.state === 'rolled_back' || cur.state === 'failed') && cur;
    }, '重启后回滚完成', 90_000, () => relay.log().slice(-3000));
    assert.equal(m.state, 'rolled_back', JSON.stringify(m));
    assert.equal(m.error.step, 'copying');
    assert.ok(!fs.existsSync(`${repoB()}.hare-${short}`));
    assert.ok(!fs.existsSync(path.join(B.hare, 'migrations', killed.id, 'in')), 'B 收了一半的暂存删了');
    await until(() => sessionOf('mig-a', 'rst')?.phase === 'idle' && sessionOf('mig-a', 'rst')?.conversationId === conv, 'A 接回同一对话', 30_000);
    assert.equal(await askSecret(A, 'cc-rst'), `暗号是 ${SECRET}`);
  } finally {
    fs.rmSync(big, { force: true });
  }
});

test('migration applies the frozen HEAD when the source commits after planning reuse', { skip }, async () => {
  const src = path.join(A.work, 'clean-checkout');
  git(A.work, ['clone', path.join(DATA, 'origin.git'), src]);
  A.session('cc-snapshot', { cwd: src, typed: 'claude' });
  await until(() => sessionOf('mig-a', 'snapshot')?.conversationId && sessionOf('mig-a', 'snapshot')?.phase === 'idle', 'source binding');
  const turn = alice.msgs.length;
  A.type('cc-snapshot', 'hello');
  await turnDone('cc-snapshot', turn, 'snapshot transcript');
  alice.request({ type: 'migrate_plan', requestId: 'snapshot', machineId: 'mig-a', sessionId: 'snapshot', to: 'mig-b' });
  const planned = await until(() => {
    const result = alice.msgs.find(m => m.type === 'migration' && m.requestId === 'snapshot');
    const migration = result && alice.migration(result.migration.id);
    return migration && migration.state !== 'planning' && migration;
  }, 'reuse plan');
  assert.equal(planned.state, 'planned', JSON.stringify(planned.plan.blockers));
  assert.equal(planned.plan.git.mode, 'reuse');
  const before = git(repoB(), ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(src, 'after-plan'), 'frozen content');
  git(src, ['add', 'after-plan']);
  git(src, ['commit', '-m', 'change after plan']);
  const frozen = git(src, ['rev-parse', 'HEAD']);
  alice.request({ type: 'migrate_confirm', requestId: 'freeze', migrationId: planned.id });
  const done = await until(() => {
    const migration = alice.migration(planned.id);
    return migration?.state === 'done' && migration;
  }, 'migration completion', 40_000, () => JSON.stringify(alice.migration(planned.id)));
  assert.equal(git(done.plan.targetCwd, ['rev-parse', 'HEAD']), frozen);
  assert.equal(git(repoB(), ['rev-parse', 'HEAD']), before);
  assert.equal(fs.readFileSync(path.join(done.plan.targetCwd, 'after-plan'), 'utf8'), 'frozen content');
  assert.equal(done.plan.git.mode, 'worktree');
});
