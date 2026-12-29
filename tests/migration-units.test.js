// tests/migration-units.test.js
// agent 对话迁移（docs/machine-load-and-migration.md 第 5 节）的纯函数与真 git 环节：编码 / 参数过滤 / 远端归一化 / 凭据识别 / 恢复命令，
// 以及真 git 仓库上的 inspect → pack → probe → apply → rollback（各在独立临时目录，不碰用户仓库）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const agents = require('../lib/migration/agents');
const gitSync = require('../lib/migration/git-sync');

function git(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@x' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

test('encodeClaudeProject：非字母数字一律换成 -（与 Claude Code 实测一致）；超过 200 字符返回 null', () => {
  assert.equal(agents.encodeClaudeProject('/Users/a/work/proj.x/src'), '-Users-a-work-proj-x-src');
  assert.equal(agents.encodeClaudeProject('/home/u/中文 目录'), '-home-u------');
  assert.equal(agents.encodeClaudeProject(`/${'a'.repeat(250)}`), null);
});

test('keptLaunchArgs：沿用模型 / 权限类参数，丢掉恢复参数与首轮 prompt；路径参数按映射换、换不了丢掉', () => {
  const map = (p) => (p.startsWith('/src/repo') ? `{repo}${p.slice('/src/repo'.length)}` : null);
  assert.deepEqual(agents.keptLaunchArgs('claude', 'claude --dangerously-skip-permissions --model opus --resume abc --add-dir /src/repo/lib --add-dir /etc hello', map),
    { args: ['--dangerously-skip-permissions', '--model', 'opus', '--add-dir', '{repo}/lib'], dropped: ['--add-dir /etc'] });
  assert.deepEqual(agents.keptLaunchArgs('codex', 'codex --full-auto -m gpt-5 -c model_reasoning_effort=high resume -C /x id', map),
    { args: ['--full-auto', '-m', 'gpt-5', '-c', 'model_reasoning_effort=high'], dropped: [] });
  assert.deepEqual(agents.keptLaunchArgs('opencode', 'opencode --model deepseek/x -s ses_1 --prompt hi --print-logs'),
    { args: ['--model', 'deepseek/x'], dropped: ['--print-logs'] });
});

test('resumeArgvs / resumeCommandLine：三家官方恢复命令；opencode 带首轮时先 run -s 再开 TUI；带 cwd 时先 cd，含空格与中文的参数加引号', () => {
  assert.deepEqual(agents.resumeArgvs('claude', 'u1', { prompt: 'p', extraArgs: ['--model', 'opus'] }), [['claude', '--model', 'opus', '--resume', 'u1', 'p']]);
  assert.deepEqual(agents.resumeArgvs('codex', 'u2', { cwd: '/w', prompt: 'p' }), [['codex', '--no-daemon', 'resume', '-C', '/w', 'u2', 'p']]);
  assert.deepEqual(agents.resumeArgvs('opencode', 'ses_1', { prompt: 'p', extraArgs: ['--model', 'x/y'] }),
    [['opencode', 'run', '--model', 'x/y', '--session', 'ses_1', 'p'], ['opencode', '--model', 'x/y', '--session', 'ses_1']]);
  assert.deepEqual(agents.resumeArgvs('opencode', 'ses_1'), [['opencode', '--session', 'ses_1']]);
  assert.equal(agents.resumeCommandLine('claude', 'u1', { cwd: '/a b', prompt: '迁移 说明' }), "cd '/a b' && claude --resume u1 '迁移 说明'");
  assert.equal(agents.resumeCommandLine('opencode', 'ses_1', { cwd: '/w', prompt: '说明' }), "cd '/w' && opencode run --session ses_1 '说明' && opencode --session ses_1");
});

test('normalizeRemote：ssh / scp / https 写法归一；本地路径取绝对路径', () => {
  const same = ['git@github.com:Org/Repo.git', 'ssh://git@github.com/Org/Repo', 'https://github.com/org/repo.git', 'https://github.com/org/repo/'];
  for (const u of same) assert.equal(gitSync.normalizeRemote(u), 'github.com/org/repo', u);
  assert.equal(gitSync.normalizeRemote('/tmp/x/origin.git/'), '/tmp/x/origin.git');
  assert.equal(gitSync.normalizeRemote(''), null);
});

test('credentialReason：.env*（样例除外）、密钥证书、SSH 私钥、凭据 json、凭据配置、凭据目录', () => {
  for (const f of ['.env', '.env.local', 'deploy.pem', 'a/b/server.key', 'id_ed25519', 'credentials.json', 'service-account-prod.json', '.npmrc', '.aws/config', 'x/.ssh/known_hosts']) {
    assert.ok(gitSync.credentialReason(f), f);
  }
  for (const f of ['.env.example', 'notes.txt', 'src/auth.js', 'keys.md']) assert.equal(gitSync.credentialReason(f), null, f);
});

test('真 git：inspect → pack → probe（工作区扫描找到另一份 clone）→ apply 新 worktree → rollback 只删本次新建的', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vmig-unit-')));
  try {
    const origin = path.join(dir, 'origin.git');
    git(dir, ['init', '--bare', '-b', 'main', origin]);
    const src = path.join(dir, 'src-machine', 'proj');
    git(dir, ['clone', origin, src]);
    fs.mkdirSync(path.join(src, 'pkg'));
    fs.writeFileSync(path.join(src, '.gitignore'), '*.log\n');
    fs.writeFileSync(path.join(src, 'pkg', 'a.txt'), 'a\n');
    fs.writeFileSync(path.join(src, 'bin.dat'), Buffer.from([0, 1, 2, 255]));
    git(src, ['add', '-A']);
    git(src, ['commit', '-m', 'init']);
    git(src, ['push', 'origin', 'HEAD:main']);
    const ws = path.join(dir, 'dst-ws');
    fs.mkdirSync(ws);
    const dst = path.join(ws, 'other-name');
    git(dir, ['clone', origin, dst]);
    // 源机：未推送提交 + 二进制改动 + 未跟踪 + 被忽略 + 凭据样式
    fs.writeFileSync(path.join(src, 'pkg', 'b.txt'), 'b\n');
    git(src, ['add', '-A']);
    git(src, ['commit', '-m', 'local']);
    fs.writeFileSync(path.join(src, 'bin.dat'), Buffer.from([9, 9, 0, 1]));
    fs.writeFileSync(path.join(src, 'pkg', 'new.txt'), 'new\n');
    fs.writeFileSync(path.join(src, 'run.log'), 'ignored\n');
    fs.writeFileSync(path.join(src, '.env.local'), 'X=1\n');

    const info = await gitSync.inspectRepo(path.join(src, 'pkg'));
    assert.equal(info.relCwd, 'pkg');
    assert.equal(info.unpushed, 1);
    assert.equal(info.dirty, 1);
    assert.deepEqual(info.untracked.map((u) => u.rel), ['pkg/new.txt']);
    assert.deepEqual(info.skipped.map((s) => s.path), ['.env.local']);
    assert.deepEqual(gitSync.repoBlockers(info), []);
    const out = path.join(dir, 'out');
    fs.mkdirSync(out);
    const packed = await gitSync.packRepo(info, out);
    assert.deepEqual(packed.map((p) => p.kind).sort(), ['bundle', 'patch', 'untracked']);

    const probe = await gitSync.probeTarget({
      origin: info.origin, sourceRoot: path.join(dir, 'not-here'), relCwd: info.relCwd, branch: info.branch, head: info.head,
      hasLocalChanges: true, workspaceRoots: [ws], short: 'abcd1234',
    });
    assert.deepEqual(probe.blockers, []);
    assert.equal(probe.how, 'workspace');
    assert.equal(probe.repo, fs.realpathSync(dst));
    assert.equal(probe.mode, 'worktree');

    const recorded = {};
    const by = (k) => packed.find((p) => p.kind === k);
    const res = await gitSync.applyRepo({
      probe, src: { head: info.head, relCwd: info.relCwd, origin: info.origin },
      files: { bundle: by('bundle').abs, patch: by('patch').abs, untracked: packed.filter((p) => p.kind === 'untracked').map((u) => ({ rel: u.rel, file: u.abs, mode: u.mode })) },
      record: (p) => Object.assign(recorded, p),
    });
    assert.equal(res.branch, 'hare/migrate/abcd1234');
    assert.equal(res.targetCwd, path.join(res.worktree, 'pkg'));
    assert.equal(fs.readFileSync(path.join(res.worktree, 'pkg', 'b.txt'), 'utf8'), 'b\n');
    assert.deepEqual([...fs.readFileSync(path.join(res.worktree, 'bin.dat'))], [9, 9, 0, 1], '二进制改动经 --binary 补丁还原');
    assert.equal(fs.readFileSync(path.join(res.worktree, 'pkg', 'new.txt'), 'utf8'), 'new\n');
    assert.ok(!fs.existsSync(path.join(res.worktree, 'run.log')));
    assert.ok(!fs.existsSync(path.join(res.worktree, '.env.local')));
    assert.equal(git(dst, ['status', '--porcelain']), '', '目标机原工作区不动');

    const left = await gitSync.rollbackRepo(recorded);
    assert.deepEqual(left, []);
    assert.ok(!fs.existsSync(res.worktree));
    assert.equal(git(dst, ['branch', '--list', 'hare/*']), '');
    assert.ok(fs.existsSync(path.join(dst, '.git')), '已有仓库保留');

    // 没有本地改动、目标已有同分支同提交的干净仓库 → 直接复用
    const clean = await gitSync.probeTarget({
      origin: info.origin, sourceRoot: path.join(dir, 'not-here'), relCwd: '', branch: 'main', head: git(dst, ['rev-parse', 'HEAD']),
      hasLocalChanges: false, workspaceRoots: [ws], short: 'abcd1234',
    });
    assert.equal(clean.mode, 'reuse');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('journal：迁移 id 白名单（拒绝路径穿越）；超过 30 天的归档与 journal 被清理', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vmig-jh-'));
  const saved = process.env.HARE_HOME;
  process.env.HARE_HOME = home;
  try {
    const journal = require('../lib/migration/journal');
    assert.throws(() => journal.checkId('../etc'));
    assert.throws(() => journal.checkId('mg-A'));
    journal.checkId('mg-abc123');
    journal.update('mg-old111', { role: 'source' });
    // update 每次写 updatedAt = 现在；模拟 31 天前写的 journal
    const oldFile = path.join(journal.dirOf('mg-old111'), 'journal.json');
    fs.writeFileSync(oldFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(oldFile, 'utf8')), updatedAt: Date.now() - 31 * 86400_000 }));
    journal.update('mg-new111', { role: 'source', createdAt: Date.now() });
    fs.mkdirSync(path.join(journal.archiveRoot(), 'mg-old222'), { recursive: true });
    fs.writeFileSync(path.join(journal.archiveRoot(), 'mg-old222', 'manifest.json'), JSON.stringify({ archivedAt: 1 }));
    const removed = journal.purgeOld();
    assert.deepEqual(removed.sort(), ['mg-old111', 'mg-old222']);
    assert.ok(journal.load('mg-new111'));
    assert.equal(fs.statSync(path.join(journal.dirOf('mg-new111'), 'journal.json')).mode & 0o777, 0o600);
  } finally {
    if (saved === undefined) delete process.env.HARE_HOME; else process.env.HARE_HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('clone rollback preserves a checkout path claimed or replaced by another process', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-clone-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const origin = path.join(dir, 'origin.git');
  git(dir, ['init', '--bare', '-b', 'main', origin]);
  const clonePath = path.join(dir, 'checkout');
  const runApply = (state) => gitSync.applyRepo({
    probe: { mode: 'clone', clonePath, repo: clonePath }, src: { origin, head: 'abcdef' },
    files: { untracked: [] }, record: patch => Object.assign(state, patch),
  });
  const marker = path.join(clonePath, 'notes');
  fs.mkdirSync(clonePath);
  fs.writeFileSync(marker, 'independent work');
  const collision = {};
  await assert.rejects(runApply(collision));
  await gitSync.rollbackRepo(collision);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'independent work');

  fs.renameSync(clonePath, path.join(dir, 'saved'));
  const acquired = {};
  await assert.rejects(runApply(acquired), /HEAD/);
  fs.renameSync(clonePath, path.join(dir, 'old-checkout'));
  fs.renameSync(path.join(dir, 'saved'), clonePath);
  const left = await gitSync.rollbackRepo(acquired);
  assert.ok(left.some(line => line.includes(clonePath)));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'independent work');

  fs.renameSync(clonePath, path.join(dir, 'independent'));
  const seed = path.join(dir, 'seed');
  git(dir, ['clone', origin, seed]);
  git(seed, ['commit', '--allow-empty', '-m', 'seed']);
  git(seed, ['push', 'origin', 'main']);
  const complete = {};
  await gitSync.applyRepo({
    probe: { mode: 'clone', repo: clonePath, clonePath, branchName: 'hare/migrate/demo', worktree: path.join(dir, 'worktree') },
    src: { origin, head: git(seed, ['rev-parse', 'HEAD']) }, files: { untracked: [] },
    record: patch => Object.assign(complete, patch),
  });
  const rollingBack = gitSync.rollbackRepo(complete);
  fs.renameSync(clonePath, path.join(dir, 'displaced'));
  fs.renameSync(path.join(dir, 'independent'), clonePath);
  assert.ok((await rollingBack).some(line => line.includes(clonePath)));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'independent work');
});

test('archive and unarchive retries preserve every mapped transcript', async (t) => {
  const { archiveConversation } = require('../lib/migration/prepare');
  const journal = require('../lib/migration/journal');
  const cli = require('../lib/migration/cli');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-archive-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.HARE_HOME;
  process.env.HARE_HOME = dir;
  t.after(() => { if (previous === undefined) delete process.env.HARE_HOME; else process.env.HARE_HOME = previous; });
  const id = 'mg-archive1';
  const primary = path.join(dir, 'primary.jsonl');
  const sidecar = path.join(dir, 'sidecar.jsonl');
  const source = { agent: 'claude', conversationId: 'sample', manifest: [primary, sidecar].map(abs => ({ abs, kind: 'conversation', base: 'project' })) };
  fs.writeFileSync(primary, 'primary');
  fs.writeFileSync(sidecar, 'sidecar');
  const archive = journal.archiveDirOf(id);
  const occupied = path.join(archive, 'files', '1-sidecar.jsonl');
  fs.mkdirSync(occupied, { recursive: true });
  assert.throws(() => archiveConversation(source, id));
  assert.equal(fs.existsSync(primary), false);
  fs.rmdirSync(occupied);
  const retried = archiveConversation(source, id);
  assert.equal(retried.archived, 2);
  fs.writeFileSync(sidecar, 'different file');
  assert.equal(await cli.run('unarchive', [id]), 1);
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'different file');
  fs.unlinkSync(sidecar);
  assert.equal(await cli.run('unarchive', [id]), 0);
  assert.equal(fs.readFileSync(primary, 'utf8'), 'primary');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'sidecar');

  // A pre-upgrade retry wrote only the sidecar into manifest.json.
  // The source journal still records both original paths.
  journal.update(id, { ...source, role: 'source' });
  archiveConversation(source, id);
  const manifestFile = path.join(archive, 'manifest.json');
  const legacy = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  delete legacy.version;
  legacy.items.shift();
  fs.writeFileSync(manifestFile, JSON.stringify(legacy));
  assert.equal(await cli.run('unarchive', [id]), 0);
  assert.equal(fs.readFileSync(primary, 'utf8'), 'primary');
  assert.equal(fs.readFileSync(sidecar, 'utf8'), 'sidecar');
});

test('migration publishes a credential-free HTTPS origin from the source repository', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-origin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['remote', 'add', 'origin', 'https://alice:example@relay.example.com:8443/work.git?demo=value#demo']);
  const info = await gitSync.inspectRepo(dir);
  assert.equal(info.origin, 'https://relay.example.com:8443/work.git');
});

test('Claude sidecar traversal errors block migration and identify the directory', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-sidecars-'));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  t.after(() => { if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous; });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = 'conversation-1';
  const project = path.join(dir, 'projects', 'work');
  const sidecars = path.join(project, id);
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, id + '.jsonl'), '{}\n');
  assert.deepEqual(agents.locateConversation('claude', id).blockers, []);
  fs.writeFileSync(sidecars, 'not a directory');
  assert.ok(agents.locateConversation('claude', id).blockers.some(line => line.includes(sidecars)));
  if (process.getuid?.() !== 0) {
    fs.unlinkSync(sidecars);
    fs.mkdirSync(sidecars, { mode: 0 });
    try {
      assert.ok(agents.locateConversation('claude', id).blockers.some(line => line.includes(sidecars)));
    } finally {
      fs.chmodSync(sidecars, 0o700);
    }
  }
});

test('git 查不出本地改动时（超时、报错）规划直接失败，不当成「没有改动」', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-gitfail-'));
  const savedPath = process.env.PATH;
  t.after(() => { process.env.PATH = savedPath; fs.rmSync(root, { recursive: true, force: true }); });
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'init']);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'new\n');
  const real = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\n[ "$1" = "$FAIL_GIT" ] && { echo "fatal: $1 broke" >&2; exit 128; }\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`;
  t.after(() => { delete process.env.FAIL_GIT; });
  const ok = await gitSync.inspectRepo(repo);
  assert.deepEqual([ok.unpushed, ok.dirty, ok.untracked.map(u => u.rel)], [1, 1, ['new.txt']]);
  for (const sub of ['rev-list', 'diff', 'ls-files']) {
    process.env.FAIL_GIT = sub;
    await assert.rejects(gitSync.inspectRepo(repo), new RegExp(`git ${sub}.*fatal: ${sub} broke`));
  }
});

/** 目标机一侧：真的 attachMigration，send 出去的消息记在 sent 里；journal 落在临时 HARE_HOME。 */
function migrationTarget(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mig-recv-'));
  const saved = process.env.HARE_HOME;
  process.env.HARE_HOME = home;
  const sent = [];
  const client = { _sendIfOpen: (m) => { sent.push(m); return true; }, attachMigration() {}, _defaultWorkDir: home };
  const hub = require('../lib/migration').attachMigration(client);
  t.after(() => {
    hub.close();
    if (saved === undefined) delete process.env.HARE_HOME; else process.env.HARE_HOME = saved;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const until = async (find, what) => {
    for (const end = Date.now() + 5000; Date.now() < end;) {
      const hit = sent.find(find);
      if (hit) return hit;
      await new Promise(r => setTimeout(r, 5));
    }
    throw new Error(`超时：${what}`);
  };
  return {
    sent, hub,
    step: (migrationId, step, args = {}) => hub.handleRelayMessage({ type: 'migrate_step', migrationId, step, args }),
    chunk: (migrationId, fileId, data) => hub.handleRelayMessage({ type: 'migrate_chunk', migrationId, fileId, offset: 0, data: data.toString('base64') }),
    pulled: (migrationId, fileId) => until(m => m.type === 'migrate_pull' && m.migrationId === migrationId && m.fileId === fileId, `拉 ${migrationId} ${fileId}`),
    result: (migrationId, step) => until(m => m.type === 'migrate_result' && m.migrationId === migrationId && m.step === step, `${migrationId} ${step} 的结果`),
  };
}

const sha256 = (buf) => require('node:crypto').createHash('sha256').update(buf).digest('hex');
const manifestOf = (...files) => files.map((buf, i) => ({ id: `f${i + 1}`, rel: `${i + 1}.bin`, size: buf.length, sha256: sha256(buf) }));

test('两个迁移同时迁进一台机器：回滚一个，另一个照常收完', async (t) => {
  const m = migrationTarget(t);
  const [a, b] = [Buffer.from('content a'), Buffer.from('content b')];
  m.step('mg-aaaaaaaa', 'receive', { manifest: manifestOf(a) });
  m.step('mg-bbbbbbbb', 'receive', { manifest: manifestOf(b) });
  await m.pulled('mg-bbbbbbbb', 'f1');
  m.step('mg-bbbbbbbb', 'rollback');
  const stopped = await m.result('mg-bbbbbbbb', 'receive');
  assert.equal(stopped.ok, false);
  assert.match(stopped.error.message, /迁移已回滚/);
  m.chunk('mg-aaaaaaaa', 'f1', a);
  assert.equal((await m.result('mg-aaaaaaaa', 'receive')).ok, true);
});

test('回滚正好落在两个文件之间（在校验上一个）：不再拉下一个文件；之后同一个迁移重收不受影响', async (t) => {
  const m = migrationTarget(t);
  const [one, two] = [Buffer.alloc(200 * 1024, 7), Buffer.from('two')];
  m.step('mg-cccccccc', 'receive', { manifest: manifestOf(one, two) });
  await m.pulled('mg-cccccccc', 'f1');
  m.chunk('mg-cccccccc', 'f1', one);   // 这一块写完就收齐了，接下来是异步的 sha256
  m.step('mg-cccccccc', 'rollback');
  const r = await m.result('mg-cccccccc', 'receive');
  assert.equal(r.ok, false);
  assert.match(r.error.message, /迁移已回滚/);
  assert.equal(m.sent.some(x => x.type === 'migrate_pull' && x.fileId === 'f2'), false);

  m.sent.length = 0;
  m.step('mg-cccccccc', 'receive', { manifest: manifestOf(two) });
  await m.pulled('mg-cccccccc', 'f1');
  m.chunk('mg-cccccccc', 'f1', two);
  assert.equal((await m.result('mg-cccccccc', 'receive')).ok, true);
});

test('接收时写盘失败：立刻报出写哪个文件、什么原因，不等 60 秒超时', async (t) => {
  const m = migrationTarget(t);
  const data = Buffer.from('content');
  // 暂存文件的位置上放一个 FIFO：按偏移写它会被系统拒绝（ESPIPE），和盘满走同一条抛错路径
  const fifo = path.join(require('../lib/migration/journal').subdir('mg-dddddddd', 'in'), 'f1');
  assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
  const reader = fs.openSync(fifo, fs.constants.O_RDWR);
  t.after(() => fs.closeSync(reader));
  m.step('mg-dddddddd', 'receive', { manifest: manifestOf(data) });
  await m.pulled('mg-dddddddd', 'f1');
  m.chunk('mg-dddddddd', 'f1', data);
  const r = await m.result('mg-dddddddd', 'receive');
  assert.equal(r.ok, false);
  assert.match(r.error.message, /写入 1\.bin 失败：ESPIPE/);
});
