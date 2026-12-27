// tests/active-sessions-git.test.js
// 运行中会话带上 git 仓库 / 分支 / 链接工作树（docs/git-worktree-display.md）：
// 真 WsClient + 私有 zmx 目录 里的真会话 + 真 git 仓库与链接工作树 + 本地真 ws 服务端充当 relay。
// 本文件改了 HOME / HARE_HOME，单独成文件（node --test 每个文件一个进程）。
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-actgit-')));
process.env.HOME = path.join(root, 'home');
process.env.HARE_HOME = path.join(root, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(root, 'ipc');
delete process.env.TAILSCALE_SOCKS5;
fs.mkdirSync(process.env.HOME, { recursive: true });
const iso = createIsolatedZmx('hare-ag-');
if (iso) iso.useInProcess();

const WebSocket = require('ws');
const { WsClient, scanActiveSessionsWithTranscripts } = require('../lib/ws-client');
const { listSessions } = require('../lib/terminal/index.mts');
const { PtyManager } = require('../lib/pty-manager');
const { createBindingLedger } = require('../lib/agent-bindings');

after(() => {
  if (iso) iso.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

const GIT_FLAGS = ['-c', 'user.name=hare-test', '-c', 'user.email=hare-test@example.invalid', '-c', 'commit.gpgsign=false'];
const git = (cwd, ...args) => execFileSync('git', [...GIT_FLAGS, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

// 一个仓库（main）+ 两个链接工作树 + 一个普通目录
const repo = path.join(root, 'work', 'shop');
fs.mkdirSync(repo, { recursive: true });
git(repo, 'init', '-q');
git(repo, 'symbolic-ref', 'HEAD', 'refs/heads/main');
fs.writeFileSync(path.join(repo, 'README.md'), '# shop\n');
git(repo, 'add', 'README.md');
git(repo, 'commit', '-q', '-m', 'init');
const head = git(repo, 'rev-parse', 'HEAD').slice(0, 7);
const wtCodex = path.join(root, 'codex-worktrees', 'checkout-flow');
const wtClaude = path.join(repo, '.claude', 'worktrees', 'fix-cart');
fs.mkdirSync(path.dirname(wtCodex), { recursive: true });
git(repo, 'worktree', 'add', '-q', '-b', 'codex/checkout-flow', wtCodex);
git(repo, 'worktree', 'add', '-q', '-b', 'worktree-fix-cart', wtClaude);
fs.mkdirSync(path.join(wtCodex, 'src'));
const plainDir = path.join(root, 'scratch');
fs.mkdirSync(plainDir);

// claude 会话的 cwd 来自对话记录的第一条（启动目录），不是窗格当前目录
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';
const projectDir = path.join(process.env.HOME, '.claude', 'projects', 'shop-fix-cart');
fs.mkdirSync(projectDir, { recursive: true });
fs.writeFileSync(path.join(projectDir, `${CLAUDE_ID}.jsonl`), `${JSON.stringify({ type: 'user', sessionId: CLAUDE_ID, cwd: wtClaude })}\n`);

const SESSIONS = {
  codex: { name: 'cc-new-codex-1700000000001', id: 'new-codex-1700000000001', cwd: path.join(wtCodex, 'src') },
  claude: { name: `cc-${CLAUDE_ID}`, id: CLAUDE_ID, cwd: plainDir },
  main: { name: 'cc-new-codex-1700000000002', id: 'new-codex-1700000000002', cwd: repo },
  plain: { name: 'scratch-shell', id: 'scratch-shell', cwd: plainDir },
};

test('活动会话扫描跳过未绑定的旧对话，只读取当前会话的记录', { skip: !iso }, async () => {
  const inactive = path.join(projectDir, 'archived.jsonl');
  fs.writeFileSync(inactive, JSON.stringify({ sessionId: 'archived', cwd: plainDir }) + '\n');
  fs.utimesSync(inactive, new Date(0), new Date());
  iso.start(SESSIONS.claude.name, ['/bin/sh'], { cwd: plainDir });
  try {
    const { sessions, transcripts } = await scanActiveSessionsWithTranscripts(null, await listSessions());
    assert.equal(sessions.find(s => s.sessionId === CLAUDE_ID).cwd, wtClaude);
    assert.deepEqual([...transcripts.byConversation.keys()], [CLAUDE_ID]);
    assert.equal(fs.statSync(inactive).atimeMs, 0);
  } finally {
    iso.zmx(['kill', SESSIONS.claude.name]);
  }
});

/** 本地真 ws 服务端 + 真 WsClient。agentBindings：真的对话台账（不给就和没装 hook 的机器一样）。 */
async function startRelay({ agentBindings = null } = {}) {
  const wss = new WebSocket.Server({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const received = [];
  wss.on('connection', (s) => s.on('message', (raw) => received.push(JSON.parse(raw.toString()))));
  const pty = new PtyManager();
  const client = new WsClient({
    url: `ws://127.0.0.1:${wss.address().port}`, machineToken: 't', machineId: 'm-git',
    defaultWorkDir: process.env.HOME, ptyManager: pty, agentBindings,
  });
  client.connect();
  const activeLists = () => received.filter((m) => m.type === 'active_sessions');
  /** 等到最新一份 active_sessions 满足条件，返回按 sessionId 索引的会话表。 */
  const waitForSessions = async (pred, ms = 10_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const last = activeLists().at(-1);
      if (last) {
        const byId = Object.fromEntries(last.sessions.map((s) => [s.sessionId, s]));
        if (pred(byId)) return byId;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`等待超时，最后一份：${JSON.stringify(activeLists().at(-1))}`);
  };
  const close = async () => {
    client.disconnect();
    pty.destroyAll();
    await new Promise((r) => wss.close(r));
  };
  return { client, activeLists, waitForSessions, close };
}

test('active_sessions 的每个会话带 git：链接工作树、主工作区、claude 按启动目录；不在仓库里的不带字段', { skip: !iso }, async () => {
  for (const s of Object.values(SESSIONS)) {
    iso.start(s.name, ['/bin/sh'], { cwd: s.cwd });
  }
  const relay = await startRelay();
  try {
    const byId = await relay.waitForSessions((m) => m[SESSIONS.codex.id]?.git && m[SESSIONS.claude.id]?.git && m[SESSIONS.main.id]?.git);

    // codex：窗格当前目录在工作树的子目录里 → 认到那个工作树
    assert.equal(byId[SESSIONS.codex.id].tool, 'codex');
    assert.deepEqual(byId[SESSIONS.codex.id].git, {
      root: wtCodex, repoRoot: repo, repoName: 'shop', branch: 'codex/checkout-flow', head, linked: true, worktree: 'checkout-flow',
    });
    // claude：窗格在普通目录里，但对话记录的启动目录是 .claude/worktrees 下的工作树
    assert.equal(byId[CLAUDE_ID].tool, 'claude');
    assert.equal(byId[CLAUDE_ID].cwd, wtClaude);
    assert.deepEqual(byId[CLAUDE_ID].git, {
      root: wtClaude, repoRoot: repo, repoName: 'shop', branch: 'worktree-fix-cart', head, linked: true, worktree: 'fix-cart',
    });
    // 同一个仓库的主工作区
    assert.deepEqual(byId[SESSIONS.main.id].git, {
      root: repo, repoRoot: repo, repoName: 'shop', branch: 'main', head, linked: false, worktree: null,
    });
    // 不在 git 里：没有 git 字段（不是 null）
    assert.equal('git' in byId[SESSIONS.plain.id], false);
    // 原有字段不受影响
    for (const s of Object.values(byId)) {
      assert.equal(typeof s.cwd, 'string');
      assert.equal(typeof s.isRunning, 'boolean');
      assert.ok('folderId' in s);
    }

    // 切分支：2.5 秒的状态轮询只读缓存，轮多少次都还是旧分支，也不会多发消息
    git(repo, 'checkout', '-q', '-b', 'release');
    const sentBefore = relay.activeLists().length;
    for (let i = 0; i < 5; i++) await relay.client._pollStatusOnce();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(relay.activeLists().length, sentBefore, '状态轮询不起 git，列表没变就不发');
    assert.equal(relay.activeLists().at(-1).sessions.find((s) => s.sessionId === SESSIONS.main.id).git.branch, 'main');

    // 浏览器要列表（scan_active → 强制全量扫描）：缓存没过期，发出去的仍是缓存里的分支，之后也不补发
    relay.client._handleMessage(JSON.stringify({ type: 'scan_active' }));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(relay.activeLists().length, sentBefore + 1);
    assert.equal(relay.activeLists().at(-1).sessions.find((s) => s.sessionId === SESSIONS.main.id).git.branch, 'main');

    // 60 秒那一轮（这里直接调，不真等一分钟）：作废缓存 → 重新问 git → 补发新分支
    relay.client._pollActiveOnce();
    const after = await relay.waitForSessions((m) => m[SESSIONS.main.id]?.git?.branch === 'release');
    assert.equal(after[SESSIONS.codex.id].git.branch, 'codex/checkout-flow', '别的工作树不受影响');
    assert.equal(after[CLAUDE_ID].git.worktree, 'fix-cart');
  } finally {
    await relay.close();
  }
});

// ── 真机上的常见用法：在主目录里启动 claude，再 cd 进项目 / 进工作树干活 ──────────────
// 会话是手动起名的 zmx 会话，靠对话台账（hook 事件）知道它在跑哪个对话；对话记录每条都带当时的 cwd。

const record = (sessionId, cwd) => `${JSON.stringify({ type: 'assistant', sessionId, cwd, message: { role: 'assistant', content: 'ok' } })}\n`;
const homeDir = path.join(root, 'launch-home');          // 启动目录：不是仓库
const tmpDir = path.join(root, 'tmp-notes');             // 临时 cd 过去的非仓库目录
const wtLate = path.join(root, 'elsewhere', 'late-night');
fs.mkdirSync(homeDir);
fs.mkdirSync(tmpDir);
fs.mkdirSync(path.dirname(wtLate), { recursive: true });
git(repo, 'worktree', 'add', '-q', '-b', 'late-night', wtLate);
fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
const ROAMING = { name: '逛工作树', conv: 'aaaaaaaa-1111-4222-8333-444444444444', cwd: homeDir };
const STAYS = { name: 'stays-home', conv: 'bbbbbbbb-1111-4222-8333-444444444444', cwd: repo };
// 对话记录在 daemon 启动前就在（daemon 的 jsonl 文件列表有 15 秒缓存，刚建的对话要等下一轮全量扫描才被看到）
const transcriptDir = path.join(process.env.HOME, '.claude', 'projects', '-launch-home');
fs.mkdirSync(transcriptDir, { recursive: true });
const roamingFile = path.join(transcriptDir, `${ROAMING.conv}.jsonl`);
// 主目录 → 仓库 → 工作树 → 非仓库目录（最后一条是临时 cd）
fs.writeFileSync(roamingFile, [homeDir, homeDir, repo, path.join(repo, 'docs'), wtLate, wtLate, tmpDir].map((c) => record(ROAMING.conv, c)).join(''));
// 在仓库里启动、之后一直待在非仓库目录：尾部一个仓库目录都没有 → 退回启动目录
fs.writeFileSync(path.join(transcriptDir, `${STAYS.conv}.jsonl`), [tmpDir, tmpDir].map((c) => record(STAYS.conv, c)).join(''));

test('claude 会话按对话记录尾部的 cwd 认仓库：取最近一个在 git 里的目录；启动目录（session.cwd）不变', { skip: !iso }, async () => {
  const repoBranch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
  const ledger = createBindingLedger();
  for (const s of [ROAMING, STAYS]) {
    iso.start(s.name, ['/bin/sh'], { cwd: s.cwd });
    const bound = ledger.recordHookEvent({
      hookEvent: 'UserPromptSubmit', sessionId: s.conv, tmuxSession: s.name, tmuxPane: 'zmx:' + s.name, agent: 'claude', cwd: s.cwd, timestamp: Date.now(),
    });
    assert.equal(bound, true);
  }

  const relay = await startRelay({ agentBindings: ledger });
  try {
    const byId = await relay.waitForSessions((m) => m[ROAMING.name]?.git && m[STAYS.name]?.git);
    assert.deepEqual(byId[ROAMING.name].git, {
      root: wtLate, repoRoot: repo, repoName: 'shop', branch: 'late-night', head, linked: true, worktree: 'late-night',
    });
    assert.equal(byId[ROAMING.name].cwd, homeDir, 'cwd 仍是启动目录（恢复会话、标题都靠它）');
    assert.equal(byId[ROAMING.name].conversationId, ROAMING.conv);
    assert.equal('workDir' in byId[ROAMING.name], false);
    assert.deepEqual(byId[STAYS.name].git, {
      root: repo, repoRoot: repo, repoName: 'shop', branch: repoBranch, head, linked: false, worktree: null,
    });

    // 第一次状态轮询会发现 zmx 会话集合「变了」（还没记过）而全量扫描一轮，先让它过去
    await relay.client._pollStatusOnce();
    await new Promise((r) => setTimeout(r, 300));

    // 会话回到主工作区（记录里追加了新的 cwd）：状态轮询不读文件，标记不变，也不多发
    fs.appendFileSync(roamingFile, [repo, path.join(repo, 'docs')].map((c) => record(ROAMING.conv, c)).join(''));
    const sentBefore = relay.activeLists().length;
    for (let i = 0; i < 5; i++) await relay.client._pollStatusOnce();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(relay.activeLists().length, sentBefore);
    assert.equal(relay.activeLists().at(-1).sessions.find((s) => s.sessionId === ROAMING.name).git.worktree, 'late-night');

    // 60 秒那一轮：重读尾部 → 最近的仓库目录是主工作区的子目录 → 标记变成主工作区
    relay.client._pollActiveOnce();
    const after = await relay.waitForSessions((m) => m[ROAMING.name]?.git?.linked === false);
    assert.deepEqual(after[ROAMING.name].git, {
      root: repo, repoRoot: repo, repoName: 'shop', branch: repoBranch, head, linked: false, worktree: null,
    });
    assert.equal(after[ROAMING.name].cwd, homeDir);

    // 再临时 cd 到非仓库目录：标记留在主工作区，不消失
    fs.appendFileSync(roamingFile, record(ROAMING.conv, tmpDir));
    relay.client._pollActiveOnce();
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(relay.activeLists().at(-1).sessions.find((s) => s.sessionId === ROAMING.name).git.root, repo);

    // 台账说这个会话里现在跑的是 codex：claude 的记录不再作数，只看窗格目录（主目录，不是仓库）→ 标记没了
    assert.equal(ledger.recordHookEvent({
      hookEvent: 'UserPromptSubmit', sessionId: 'cccccccc-1111-4222-8333-444444444444', tmuxSession: ROAMING.name,
      tmuxPane: 'zmx:' + ROAMING.name, agent: 'codex', cwd: homeDir, timestamp: Date.now(),
    }), true);
    relay.client._pollActiveOnce();
    const asCodex = await relay.waitForSessions((m) => m[ROAMING.name] && !('git' in m[ROAMING.name]));
    assert.equal(asCodex[STAYS.name].git.root, repo, '别的会话不受影响');
  } finally {
    await relay.close();
  }
});
