// tests/git-info.test.js
// lib/git-info.js：真 git、真仓库、真链接工作树（git worktree add），不替换任何东西。
// 缓存的断言也是黑盒的：在仓库里真的切一次分支，看什么时候才读到新分支 —— 没读到就说明没有重新起 git。
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { gitInfoForCwd, firstGitInfo, peekGitInfo, invalidateGitInfo, probeGitInfo, GIT_INFO_TTL_MS } = require('../lib/git-info');

// realpath：macOS 的临时目录在 /var 下，git 打印的是 /private/var
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-gitinfo-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));

// 测试机的全局 git 配置不可知：身份、签名、默认分支都在命令行上钉死
const GIT_FLAGS = ['-c', 'user.name=hare-test', '-c', 'user.email=hare-test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'];
const git = (cwd, ...args) => execFileSync('git', [...GIT_FLAGS, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 建一个在 main 分支上、有一个提交的仓库。 */
function makeRepo(name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');   // 不用 init -b（git 2.28 才有）
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
  git(dir, 'add', 'README.md');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
const shortHead = (dir) => git(dir, 'rev-parse', 'HEAD').slice(0, 7);

test('主工作区：顶层目录与子目录给出同一份信息', async () => {
  const repo = makeRepo('alpha');
  const sub = path.join(repo, 'packages', 'server');
  fs.mkdirSync(sub, { recursive: true });
  const expected = {
    root: repo, repoRoot: repo, repoName: 'alpha', branch: 'main', head: shortHead(repo), linked: false, worktree: null,
  };
  assert.deepEqual(await gitInfoForCwd(repo), expected);
  assert.deepEqual(await gitInfoForCwd(sub), expected);
  assert.match(expected.head, /^[0-9a-f]{7}$/);
});

test('链接工作树：linked、工作树名、主仓库路径；分支名带斜杠照原样；工作树里的子目录也认得', async () => {
  const repo = makeRepo('beta');
  // 工作树放在仓库外面的任意位置（不是 .claude/worktrees 这类约定路径）
  const wt = path.join(base, 'elsewhere', 'wt-login');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/login', wt);
  const sub = path.join(wt, 'src');
  fs.mkdirSync(sub);
  const expected = {
    root: wt, repoRoot: repo, repoName: 'beta', branch: 'feat/login', head: shortHead(repo), linked: true, worktree: 'wt-login',
  };
  assert.deepEqual(await gitInfoForCwd(wt), expected);
  assert.deepEqual(await gitInfoForCwd(sub), expected);
  // 同一个仓库的主工作区仍是 main、不是链接工作树
  const main = await gitInfoForCwd(repo);
  assert.equal(main.linked, false);
  assert.equal(main.branch, 'main');
  assert.equal(main.repoRoot, expected.repoRoot);
});

test('`claude --worktree` 式的位置（<仓库>/.claude/worktrees/<名字>）：按 git 认，不按路径认', async () => {
  const repo = makeRepo('gamma');
  const wt = path.join(repo, '.claude', 'worktrees', 'fix-bug');
  git(repo, 'worktree', 'add', '-q', '-b', 'worktree-fix-bug', wt);
  const info = await gitInfoForCwd(wt);
  assert.deepEqual(
    { root: info.root, repoRoot: info.repoRoot, repoName: info.repoName, branch: info.branch, linked: info.linked, worktree: info.worktree },
    { root: wt, repoRoot: repo, repoName: 'gamma', branch: 'worktree-fix-bug', linked: true, worktree: 'fix-bug' },
  );
  // 同样在 .claude 下面、但只是主工作区里的普通子目录：不是链接工作树
  const plain = path.join(repo, '.claude', 'notes');
  fs.mkdirSync(plain, { recursive: true });
  const plainInfo = await gitInfoForCwd(plain);
  assert.equal(plainInfo.linked, false);
  assert.equal(plainInfo.worktree, null);
  assert.equal(plainInfo.root, repo);
});

test('分离头指针：branch 为 null，head 是短提交号（主工作区与链接工作树都一样）', async () => {
  const repo = makeRepo('delta');
  const wt = path.join(base, 'delta-detached');
  git(repo, 'worktree', 'add', '-q', '--detach', wt);
  const linked = await gitInfoForCwd(wt);
  assert.equal(linked.branch, null);
  assert.equal(linked.head, shortHead(repo));
  assert.equal(linked.linked, true);
  assert.equal(linked.worktree, 'delta-detached');

  git(repo, 'checkout', '-q', '--detach');
  const main = await gitInfoForCwd(repo, { maxAgeMs: 0 });
  assert.equal(main.branch, null);
  assert.equal(main.head, shortHead(repo));
  assert.equal(main.linked, false);
});

test('分支与标签同名时仍给出分支名本身', async () => {
  const repo = makeRepo('epsilon');
  git(repo, 'checkout', '-q', '-b', 'v1');
  git(repo, 'tag', 'v1');
  assert.equal((await gitInfoForCwd(repo)).branch, 'v1');
});

test('还没有任何提交的仓库：有分支名，head 为 null', async () => {
  const dir = path.join(base, 'unborn');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
  assert.deepEqual(await gitInfoForCwd(dir), {
    root: dir, repoRoot: dir, repoName: 'unborn', branch: 'trunk', head: null, linked: false, worktree: null,
  });
});

test('不在 git 工作区里 → null：普通目录、.git 目录里面、裸仓库、不存在的目录、空串与相对路径', async () => {
  const plain = path.join(base, 'plain', 'deep');
  fs.mkdirSync(plain, { recursive: true });
  assert.equal(await gitInfoForCwd(plain), null);

  const repo = makeRepo('zeta');
  assert.equal(await gitInfoForCwd(path.join(repo, '.git')), null);

  const bare = path.join(base, 'bare.git');
  git(base, 'clone', '-q', '--bare', repo, bare);
  assert.equal(await gitInfoForCwd(bare), null);

  assert.equal(await gitInfoForCwd(path.join(base, 'no-such-dir')), null);
  // 空 cwd 交给 execFile 会落到本进程的目录（这个仓库自己），那是错的答案
  assert.equal(await gitInfoForCwd(''), null);
  assert.equal(await gitInfoForCwd('.'), null);
  assert.equal(await gitInfoForCwd(undefined), null);
});

test('裸仓库上开的工作树：repoRoot 是裸仓库目录，repoName 去掉 .git 后缀', async () => {
  const src = makeRepo('eta');
  const bare = path.join(base, 'eta-central.git');
  git(base, 'clone', '-q', '--bare', src, bare);
  const wt = path.join(base, 'eta-wt');
  git(bare, 'worktree', 'add', '-q', '-b', 'topic', wt);
  assert.deepEqual(await gitInfoForCwd(wt), {
    root: wt, repoRoot: bare, repoName: 'eta-central', branch: 'topic', head: shortHead(src), linked: true, worktree: 'eta-wt',
  });
});

test('缓存：有效期内不重新问 git；作废后重新问；peek 只读缓存', async () => {
  const repo = makeRepo('theta');
  assert.equal(peekGitInfo(repo), undefined, '还没查过：undefined（与「不是仓库」的 null 区分开）');
  const first = await gitInfoForCwd(repo);
  assert.equal(first.branch, 'main');
  assert.equal(peekGitInfo(repo), first);
  assert.ok(Object.isFrozen(first), '缓存里的对象多处共用，不许改');

  git(repo, 'checkout', '-q', '-b', 'feature-x');
  // 分支已经变了，但缓存没过期：拿到的还是同一个对象（没有起 git）
  assert.equal(await gitInfoForCwd(repo), first);
  assert.equal(peekGitInfo(repo), first);

  invalidateGitInfo(repo);
  assert.equal(peekGitInfo(repo), first, '作废后旧结果仍可 peek（刷新期间标记不闪没）');
  const second = await gitInfoForCwd(repo);
  assert.equal(second.branch, 'feature-x');
  assert.equal(peekGitInfo(repo), second);
});

test('缓存：到了有效期自己过期（maxAgeMs），默认有效期 20 秒', async () => {
  assert.equal(GIT_INFO_TTL_MS, 20_000);
  const repo = makeRepo('iota');
  assert.equal((await gitInfoForCwd(repo)).branch, 'main');
  git(repo, 'checkout', '-q', '-b', 'later');
  await sleep(60);
  assert.equal((await gitInfoForCwd(repo, { maxAgeMs: 10_000 })).branch, 'main', '10 秒内的结果还算新');
  assert.equal((await gitInfoForCwd(repo, { maxAgeMs: 30 })).branch, 'later', '已经超过 30 毫秒：重新问');
});

test('缓存：不带参数的作废对所有目录生效；非仓库的 null 也缓存', async () => {
  const a = makeRepo('kappa-a');
  const b = makeRepo('kappa-b');
  const plain = path.join(base, 'kappa-plain');
  fs.mkdirSync(plain);
  await Promise.all([gitInfoForCwd(a), gitInfoForCwd(b), gitInfoForCwd(plain)]);
  assert.equal(peekGitInfo(plain), null);

  git(a, 'checkout', '-q', '-b', 'a2');
  git(b, 'checkout', '-q', '-b', 'b2');
  git(plain, 'init', '-q');
  git(plain, 'symbolic-ref', 'HEAD', 'refs/heads/fresh');
  assert.equal((await gitInfoForCwd(a)).branch, 'main');
  assert.equal(await gitInfoForCwd(plain), null, '刚 git init 的目录在缓存有效期内仍是 null');

  invalidateGitInfo();
  assert.equal((await gitInfoForCwd(a)).branch, 'a2');
  assert.equal((await gitInfoForCwd(b)).branch, 'b2');
  assert.equal((await gitInfoForCwd(plain)).branch, 'fresh');
});

test('并发：同一个目录的同时调用共用一次查询', async () => {
  const repo = makeRepo('lambda');
  const p1 = gitInfoForCwd(repo);
  const p2 = gitInfoForCwd(repo);
  assert.equal(p1, p2, '第二次调用拿到的是同一个进行中的 Promise');
  assert.equal(await p1, await p2);
});

test('查询途中被作废：那次结果不写缓存，下一次调用重新问', async () => {
  const repo = makeRepo('mu');
  const inFlight = gitInfoForCwd(repo);
  invalidateGitInfo(repo);
  assert.equal((await inFlight).branch, 'main', '调用方照常拿到结果');
  assert.equal(peekGitInfo(repo), undefined, '但它可能早于作废的那次改动，不进缓存');
  git(repo, 'checkout', '-q', '-b', 'after');
  assert.equal((await gitInfoForCwd(repo)).branch, 'after');
});

test('probeGitInfo 不走缓存', async () => {
  const repo = makeRepo('nu');
  assert.equal((await probeGitInfo(repo)).branch, 'main');
  git(repo, 'checkout', '-q', '-b', 'now');
  assert.equal((await probeGitInfo(repo)).branch, 'now');
  assert.equal(peekGitInfo(repo), undefined);
});

test('firstGitInfo：按顺序取第一个在 git 工作区里的；问到就停；都不在为 null', async () => {
  const repo = makeRepo('xi');
  const wt = path.join(base, 'xi-wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'xi-topic', wt);
  const plain = path.join(base, 'xi-plain');
  const later = path.join(base, 'xi-later');
  fs.mkdirSync(plain);
  fs.mkdirSync(later);

  // 最近的目录不是仓库（临时 cd 出去了）→ 跳过它，取到后面的工作树，而不是更早的主工作区
  const info = await firstGitInfo([plain, path.join(base, 'xi-gone'), wt, repo]);
  assert.equal(info.worktree, 'xi-wt');
  assert.equal(info.branch, 'xi-topic');
  // 排在命中之后的目录没有被问过
  assert.equal(peekGitInfo(repo), undefined);
  assert.equal(peekGitInfo(plain), null);

  assert.equal((await firstGitInfo([repo, wt])).linked, false, '顺序就是优先级');
  assert.equal(await firstGitInfo([plain, later, '']), null);
  assert.equal(await firstGitInfo([]), null);
});
