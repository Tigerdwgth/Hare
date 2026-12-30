// tests/project-docs.test.js
// lib/project-docs.js：全部跑在真实临时目录、真实 git 仓库（含链接工作树）上，不造假文件系统、不造假 git。
// HOME 指到临时目录：黑名单是按 ~ 算的，要在里面真建一个 ~/.ssh。本文件改了 HOME，所以单独成文件。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-pdocs-')));
process.env.HOME = path.join(TMP, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });

const docs = require('../lib/project-docs');

const hasGit = spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;
const skipGit = hasGit ? false : '本机没有 git';

/** 在 dir 里跑 git；用户级 / 系统级配置一律不读（提交身份、全局忽略规则都不能来自这台机器）。 */
function git(dir, ...args) {
  const r = spawnSync('git', args, {
    cwd: dir, encoding: 'utf8',
    env: {
      ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
  return r.stdout;
}

function write(root, rel, content = `# ${rel}\n`) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
  return abs;
}

function project(name) {
  const root = path.join(TMP, name);
  fs.mkdirSync(root, { recursive: true });
  return root;
}

const paths = (list) => list.map((d) => d.path);

after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('project roots retain their filesystem case identity', t => {
  const root = project('Case');
  const sibling = path.join(TMP, 'case');
  if (fs.existsSync(sibling)) return t.skip('volume folds case');
  fs.mkdirSync(sibling);
  const { isWithin } = require('../lib/file-access');
  assert.equal(isWithin(fs.realpathSync(sibling), fs.realpathSync(root)), false);
});

// ── 类型与上限 ────────────────────────────────────────────────

test('文档类型按扩展名判，大小写不敏感', () => {
  assert.equal(docs.docKindOf('README.md'), 'md');
  assert.equal(docs.docKindOf('a/b/Guide.MARKDOWN'), 'md');
  assert.equal(docs.docKindOf('page.mdx'), 'md');
  assert.equal(docs.docKindOf('report.html'), 'html');
  assert.equal(docs.docKindOf('old.HTM'), 'html');
  assert.equal(docs.docKindOf('notes.txt'), null);
  assert.equal(docs.docKindOf('md'), null);
});

test('read_file 的上限按类型取：markdown / html 各有各的，其它文件还是原来的 100KB，都能在配置里改', () => {
  assert.deepEqual(docs.readLimitFor('/p/a.txt'), { bytes: 100 * 1024, kb: 100 });
  assert.deepEqual(docs.readLimitFor('/p/a.md'), { bytes: 2048 * 1024, kb: 2048 });
  assert.deepEqual(docs.readLimitFor('/p/a.html'), { bytes: 8192 * 1024, kb: 8192 });
  const access = { maxFileSizeKB: 10, maxDocSizeKB: 20, maxHtmlSizeKB: 30 };
  assert.equal(docs.readLimitFor('/p/a.log', access).kb, 10);
  assert.equal(docs.readLimitFor('/p/a.md', access).kb, 20);
  assert.equal(docs.readLimitFor('/p/a.htm', access).kb, 30);
});

// ── 扫描 ──────────────────────────────────────────────────────

test('核心文档：根目录置顶的几篇按固定顺序在前，其余根目录文档按名字排，再是各文档目录与 agent 目录', () => {
  const root = project('order');
  for (const f of ['zeta.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'LESSONS_LEARNED.md', 'AGENTS.md', 'CLAUDE.md', 'README.md', 'alpha.md', 'index.html']) write(root, f);
  write(root, 'notes.txt', 'x');
  write(root, 'src/README.md');                 // 不在约定俗成的目录里：由 listProjectDocs 补
  write(root, 'docs/guide.md');
  write(root, 'docs/api/v1.md');
  write(root, 'docs/report.html', '<h1>r</h1>');
  write(root, 'spec/login.md');
  write(root, 'plans/q4.md');
  write(root, '.claude/commands/ship.md');
  write(root, '.claude/page.html', '<p>x</p>');  // agent 目录只列 markdown
  write(root, '.claude/settings.json', '{}');
  write(root, '.codex/prompts/review.md');

  const { docs: list, capsHit } = docs.scanProjectDocs(root);
  assert.deepEqual(paths(list), [
    'README.md', 'CLAUDE.md', 'AGENTS.md', 'LESSONS_LEARNED.md', 'CHANGELOG.md', 'CONTRIBUTING.md',
    'alpha.md', 'index.html', 'zeta.md',
    'docs/guide.md', 'docs/report.html', 'docs/api/v1.md',
    'spec/login.md', 'plans/q4.md',
    '.claude/commands/ship.md', '.codex/prompts/review.md',
  ]);
  assert.deepEqual(capsHit, []);
  const by = Object.fromEntries(list.map((d) => [d.path, d]));
  assert.deepEqual([by['README.md'].group, by['README.md'].pinned, by['README.md'].kind], ['core', true, 'md']);
  assert.deepEqual([by['alpha.md'].group, by['alpha.md'].pinned], ['core', false]);
  assert.deepEqual([by['index.html'].kind, by['docs/report.html'].kind], ['html', 'html']);
  assert.equal(by['docs/api/v1.md'].group, 'docs');
  assert.equal(by['.claude/commands/ship.md'].group, '.claude');
  // 大小与修改时间来自真实文件
  const stat = fs.statSync(path.join(root, 'docs/guide.md'));
  assert.equal(by['docs/guide.md'].size, stat.size);
  assert.equal(by['docs/guide.md'].mtime, Math.round(stat.mtimeMs));
});

test('依赖、构建产物、点开头的目录与文件、.claude/worktrees 都不进去', () => {
  const root = project('skips');
  write(root, 'README.md');
  write(root, '.hidden.md');
  write(root, 'docs/ok.md');
  write(root, 'docs/node_modules/pkg/README.md');
  write(root, 'docs/build/out.md');
  write(root, 'docs/dist/index.html', '<p/>');
  write(root, 'docs/.vitepress/cache.md');
  write(root, 'docs/.draft.md');
  write(root, 'docs/worktrees/keep.md');               // 只有 .claude 下的 worktrees 是整份工作树
  write(root, '.claude/worktrees/feature/README.md');
  write(root, '.claude/worktrees/feature/docs/a.md');
  write(root, '.claude/agents/reviewer.md');
  write(root, '.git/description.md');
  assert.deepEqual(paths(docs.scanProjectDocs(root).docs), [
    'README.md', 'docs/ok.md', 'docs/worktrees/keep.md', '.claude/agents/reviewer.md',
  ]);
});

test('被 git 忽略也列的看板：常见的看板 / 报告目录里往下 3 层以内的 html；其它顶层目录的入口页', () => {
  const root = project('sites');
  write(root, 'README.md');
  write(root, 'docs/guide.md');
  write(root, 'dashboard/index.html', '<p/>');
  write(root, 'dashboard/notes.md');                       // 看板目录只收 html
  write(root, 'dashboard/app.js', '1');
  write(root, 'reports/2026/q4/summary.html', '<p/>');      // 第 3 层：收
  write(root, 'reports/2026/q4/raw/deep.html', '<p/>');     // 第 4 层：不收，也不报「太深」
  write(root, 'out/index.html', '<p/>');                   // out/ 在文档目录里是构建产物，放在根下时是导出的看板
  write(root, 'site/node_modules/x/index.html', '<p/>');
  write(root, 'site/.cache/page.html', '<p/>');
  write(root, 'experiment_viz/index.html', '<p/>');         // 名字不在清单里：只看入口页
  write(root, 'experiment_viz/other.html', '<p/>');
  write(root, 'tooling/index.htm', '<p/>');
  write(root, 'src/main.js', '1');
  write(root, 'dist/index.html', '<p/>');                  // 构建产物目录：不收
  write(root, '.cache/index.html', '<p/>');
  const { docs: list, capsHit } = docs.scanProjectDocs(root);
  assert.deepEqual(paths(list), [
    'README.md', 'docs/guide.md',
    'dashboard/index.html', 'reports/2026/q4/summary.html', 'out/index.html',
    'experiment_viz/index.html', 'tooling/index.htm',
  ]);
  assert.deepEqual(capsHit, []);
  const by = Object.fromEntries(list.map((d) => [d.path, d]));
  assert.deepEqual([by['reports/2026/q4/summary.html'].group, by['reports/2026/q4/summary.html'].kind], ['reports', 'html']);
  assert.equal(by['experiment_viz/index.html'].group, 'experiment_viz');
  assert.ok(docs.SITE_DIRS.includes('dashboard') && docs.SITE_DIRS.includes('out'));
});

test('不提供的路径：点文件 / 点目录、私钥 / 证书一类的文件；清单扫描与直接浏览用的是同一份判据', () => {
  for (const p of ['.env', '.env.local', 'board/.env', '.git/config', 'a/.ssh/x', 'keys/id_rsa', 'keys/id_ed25519.pub', 'tls/server.pem',
    'tls/site.key', 'vault.kdbx', 'cert.p12']) {
    assert.ok(docs.privatePathReason(p), p);
  }
  for (const p of ['board/index.html', 'node_modules/chart.js/dist/chart.js', 'data/ids.csv', 'docs/keynote.md', 'rsa/notes.md']) {
    assert.equal(docs.privatePathReason(p), null, p);
  }
  assert.match(docs.privatePathReason('.git/HEAD'), /点文件/);
  assert.match(docs.privatePathReason('k/id_rsa'), /私钥/);
});

test('软链接：指向文档的照常列出；指向黑名单目录里的文件不列；链接目录不跟进去', () => {
  const root = project('links');
  write(root, 'CLAUDE.md', '# 规矩\n');
  fs.symlinkSync('CLAUDE.md', path.join(root, 'AGENTS.md'));
  fs.mkdirSync(path.join(process.env.HOME, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(process.env.HOME, '.ssh', 'notes.md'), 'SECRET');
  fs.symlinkSync(path.join(process.env.HOME, '.ssh', 'notes.md'), path.join(root, 'leak.md'));
  fs.symlinkSync(path.join(root, 'nowhere.md'), path.join(root, 'dangling.md'));
  const outside = project('links-outside');
  write(outside, 'far.md');
  fs.mkdirSync(path.join(root, 'docs'));
  fs.symlinkSync(outside, path.join(root, 'docs', 'linked'));
  write(root, 'docs/near.md');

  const list = docs.scanProjectDocs(root).docs;
  assert.deepEqual(paths(list), ['CLAUDE.md', 'AGENTS.md', 'docs/near.md']);
  assert.equal(list[1].size, fs.statSync(path.join(root, 'CLAUDE.md')).size, '软链接报的是目标文件的大小');
});

test('项目根在黑名单里：整个拒绝，不列文件名', async () => {
  const root = path.join(process.env.HOME, '.ssh');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'README.md'), 'x');
  await assert.rejects(docs.listProjectDocs({ root, git: false }), /Access denied/);
  await assert.rejects(docs.listProjectDocs({ root: path.join(TMP, 'no-such-dir'), git: false }), /ENOENT/);
});

test('上限：到了就停，并在 capsHit 里说清楚是哪条', () => {
  const root = project('caps');
  write(root, 'README.md');
  for (let i = 0; i < 12; i++) write(root, `docs/p${String(i).padStart(2, '0')}.md`);
  write(root, 'docs/sub/deep.md');

  const few = docs.scanProjectDocs(root, { limits: { maxDocs: 5 } });
  assert.deepEqual(paths(few.docs), ['README.md', 'docs/p00.md', 'docs/p01.md', 'docs/p02.md', 'docs/p03.md']);
  assert.deepEqual(few.capsHit, [{ cap: 'maxDocs', limit: 5 }]);
  assert.equal(few.limits.maxDocs, 5);

  // 刚好等于上限不算超
  const exact = docs.scanProjectDocs(root, { limits: { maxDocs: 14 } });
  assert.equal(exact.docs.length, 14);
  assert.deepEqual(exact.capsHit, []);

  const scanned = docs.scanProjectDocs(root, { limits: { maxEntries: 6 } });
  assert.deepEqual(scanned.capsHit, [{ cap: 'maxEntries', limit: 6 }]);
  assert.ok(scanned.docs.length < 14);
});

test('目录再深也进去', () => {
  const root = project('depth');
  write(root, 'docs/a/b/c/d/e/f/g/l8.md');
  const r = docs.scanProjectDocs(root);
  assert.deepEqual([paths(r.docs), r.capsHit], [['docs/a/b/c/d/e/f/g/l8.md'], []]);
});

// ── 约定俗成的目录之外 ────────────────────────────────────────

const ELSEWHERE = ['README.md', 'docs/guide.md', 'reports/round.md', 'reports/2026/q4/raw/deep.html', 'out/page.html', '20261210_具身智能/论文 资料.md', 'packages/app/README.md', 'packages/app/notes/later.html', '.claude/agents/a.md'];
const NOT_DOCUMENTS = ['node_modules/x/README.md', 'packages/app/node_modules/y/README.md', 'packages/app/dist/index.html', 'third_party/lib/README.md', 'packages/.cache/a.md', 'src/main.js', 'src/keys/server.pem'];

test('项目里别处的 markdown / html 也都列，按顶层目录分组；依赖、构建产物、环境和另一个仓库不进去', async () => {
  const root = project('elsewhere');
  for (const f of [...ELSEWHERE, ...NOT_DOCUMENTS, 'py/env/README.md', 'py/conda/README.md', 'clones/other/README.md']) write(root, f);
  write(root, 'py/env/pyvenv.cfg'); write(root, 'py/conda/conda-meta/history'); write(root, 'clones/other/.git/HEAD');
  const outside = project('elsewhere-outside');
  write(outside, 'far.md');
  fs.symlinkSync(outside, path.join(root, 'packages', 'linked'));
  const blocked = project('elsewhere/private');
  write(blocked, 'secret.md');
  const r = await docs.listProjectDocs({ root, git: false, access: { blockedDirs: [path.relative(process.env.HOME, blocked)] } });
  assert.deepEqual([paths(r.docs), r.capsHit], [[
    'README.md', 'docs/guide.md', 'reports/round.md', 'reports/2026/q4/raw/deep.html', 'out/page.html',
    '20261210_具身智能/论文 资料.md', 'packages/app/README.md', 'packages/app/notes/later.html', '.claude/agents/a.md',
  ], []]);
  assert.deepEqual(r.docs.slice(5, 8).map((d) => [d.group, d.kind]), [['20261210_具身智能', 'md'], ['packages', 'md'], ['packages', 'html']]);
});

test('在 git 仓库里：提交过的、新写的都列；被忽略的只列看板和 agent 目录里的', { skip: skipGit }, async () => {
  const root = project('elsewhere-git');
  for (const f of [...ELSEWHERE, ...NOT_DOCUMENTS, 'engine-docs/manual.md', 'dashboard/index.html', 'gone/away.md']) write(root, f);
  write(root, '.gitignore', 'node_modules\nengine-docs\ndashboard\n');
  git(root, 'init', '-q', '-b', 'main'); git(root, 'add', '-A'); git(root, 'commit', '-q', '-m', 'init');
  write(root, 'ideas/新想法.md');
  fs.rmSync(path.join(root, 'gone'), { recursive: true });
  const r = await docs.listProjectDocs({ root, git: true });
  assert.equal(r.gitError, undefined);
  assert.deepEqual(new Set(paths(r.docs)), new Set([...ELSEWHERE, 'dashboard/index.html', 'ideas/新想法.md']));
  assert.deepEqual(['ideas/新想法.md', 'packages/app/README.md', 'dashboard/index.html'].map((f) => r.docs.find((d) => d.path === f).git), ['untracked', 'clean', 'ignored']);
});

test('太多时留下根目录的和最近改过的，照样按目录排；看不完的说明白', async () => {
  const root = project('many');
  write(root, 'README.md');
  for (let i = 0; i < 6; i++) {
    write(root, `docs/p${i}.md`);
    fs.utimesSync(path.join(root, `docs/p${i}.md`), 1000 + i, 1000 + i);
  }
  write(root, 'zeta/just-written.md');
  fs.utimesSync(path.join(root, 'README.md'), 1, 1);
  const r = await docs.listProjectDocs({ root, git: false, limits: { maxDocs: 4 } });
  assert.deepEqual([paths(r.docs), r.capsHit], [['README.md', 'docs/p4.md', 'docs/p5.md', 'zeta/just-written.md'], [{ cap: 'maxDocs', limit: 4 }]]);
  const some = await docs.listProjectDocs({ root, git: false, limits: { maxEntries: 5 } });
  assert.deepEqual(some.capsHit, [{ cap: 'maxEntries', limit: 5 }]);
});

test('主目录和它的上级：只列最上面一层，不往下走', async () => {
  const home = process.env.HOME;
  write(home, 'notes.md'); write(home, 'work/a.md'); write(home, 'docs/b.md'); write(home, '.claude/jobs/c.md');
  const above = await docs.listProjectDocs({ root: path.dirname(home), git: false });
  assert.deepEqual([paths((await docs.listProjectDocs({ root: home, git: false })).docs), above.docs.filter((d) => d.path.includes('/'))], [['notes.md'], []]);
});

test('有没有文档：约定俗成的目录之外的也算', () => {
  const root = project('has');
  write(root, 'src/main.js');
  assert.equal(docs.hasDocument(root, { maxEntries: 100 }), false);
  write(root, 'src/deep/er/plan.html');
  assert.equal(docs.hasDocument(root, { maxEntries: 100 }), true);
  assert.equal(docs.hasDocument(root, { maxEntries: 2 }), false, '看完这么多就停');
});

test('读不了的目录：报出来，其它目录照常列', { skip: process.getuid?.() === 0 ? 'root 不受目录权限限制' : false }, () => {
  const root = project('unreadable');
  write(root, 'docs/ok.md');
  write(root, 'docs/locked/secret.md');
  fs.chmodSync(path.join(root, 'docs/locked'), 0o000);
  try {
    const r = docs.scanProjectDocs(root);
    assert.deepEqual(paths(r.docs), ['docs/ok.md']);
    assert.deepEqual(r.capsHit, [{ cap: 'unreadable', dirs: ['docs/locked'], dirCount: 1 }]);
  } finally {
    fs.chmodSync(path.join(root, 'docs/locked'), 0o755);
  }
});

// ── git 状态 ──────────────────────────────────────────────────

test('git status 输出解析：未跟踪 / 已暂存的新文件 / 改动 / 忽略 / 改名', () => {
  const out = ['?? docs/new.md', 'A  docs/staged.md', ' M README.md', 'MM docs/both.md', '!! docs/ignored.md', 'R  docs/renamed.md', 'docs/old name.md', 'D  gone.md', ''].join('\0');
  assert.deepEqual([...docs.parseGitStatus(out)], [
    ['docs/new.md', 'untracked'], ['docs/staged.md', 'added'], ['README.md', 'modified'], ['docs/both.md', 'modified'],
    ['docs/ignored.md', 'ignored'], ['docs/renamed.md', 'modified'], ['gone.md', 'modified'],
  ]);
  assert.equal(docs.parseGitStatus('').size, 0);
});

test('真实仓库：干净 / 改过没提交 / 新文件 / 已暂存的新文件 / 被忽略，名字里带空格和中文也对得上', { skip: skipGit }, async () => {
  const root = project('repo');
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'README.md');
  write(root, 'CLAUDE.md');
  write(root, 'docs/设计 说明.md');
  write(root, 'docs/stable.md');
  write(root, '.gitignore', 'docs/private/\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');

  fs.appendFileSync(path.join(root, 'CLAUDE.md'), '\n改了一行\n');
  fs.appendFileSync(path.join(root, 'docs/设计 说明.md'), '\n改了\n');
  write(root, 'docs/draft.md');
  write(root, 'docs/new-dir/inner.md');
  write(root, 'docs/staged.html', '<p>s</p>');
  git(root, 'add', 'docs/staged.html');
  write(root, 'docs/private/secret.md');

  const r = await docs.listProjectDocs({ root, git: true });
  assert.equal(r.git, true);
  assert.equal(r.gitError, undefined);
  assert.deepEqual(Object.fromEntries(r.docs.map((d) => [d.path, d.git])), {
    'README.md': 'clean',
    'CLAUDE.md': 'modified',
    'docs/draft.md': 'untracked',
    'docs/stable.md': 'clean',
    'docs/staged.html': 'added',
    'docs/设计 说明.md': 'modified',
    'docs/new-dir/inner.md': 'untracked',
    'docs/private/secret.md': 'ignored',
  });
  // 查状态不留锁、不改工作区
  assert.equal(fs.existsSync(path.join(root, '.git', 'index.lock')), false);
});

test('标题：Markdown 正文开头的第一个标题、HTML 的 <title>；改了重读，没改不重读', async () => {
  const { firstHeading, pageTitle } = require('../lib/doc-heading.mts');
  for (const [text, title] of [
    ['# 大纲\n', '大纲'], ['\uFEFF前言。\r\n\r\n## 第二稿 ##\r\n', '第二稿'],
    ['---\ntitle: x\n# 注释\n---\n# 正文', '正文'], ['```sh\n# 不是标题\n```\n# 用 `hare` **看** [文档](a.md)', '用 hare 看 文档'],
    ['~~~~\n~~~\n# 还在代码里\n~~~~\n### <a id="x"></a>到这里', '到这里'], ['    # 缩进的代码\n#没有空格\n#\n# ', undefined], ['', undefined],
    ['# ' + '长'.repeat(200), '长'.repeat(120)],
  ]) assert.equal(firstHeading(text), title, text);
  for (const [text, title] of [
    ['<!doctype html><html><head><TITLE lang="zh">\n 销量 &amp; 毛利\n&#x4e00;&#26376; </TITLE>', '销量 & 毛利 一月'], ['<!-- <title>旧的</title> --><title>新的</title>', '新的'],
    ['<title></title>', undefined], ['<title>被切断的标', undefined], ['<h1>没有</h1>', undefined], ['<title>&#x110000; &nosuch;</title>', '&#x110000; &nosuch;'],
  ]) assert.equal(pageTitle(text), title, text);

  const root = project('titles');
  write(root, 'README.md', '# 商店\n'); write(root, 'docs/plan.md', '没有标题\n'); write(root, 'docs/page.html', '<h1># x</h1>'); write(root, 'docs/board.html', '<title>周报看板</title>');
  write(root, 'docs/late.md', `${'字'.repeat(1300)}\n\n${'x'.repeat(185)}\n# 太靠后被切断的标题\n`);
  const titles = async () => Object.fromEntries((await docs.listProjectDocs({ root, git: false })).docs.map(d => [d.path, d.title]));
  assert.deepEqual(await titles(), { 'README.md': '商店', 'docs/board.html': '周报看板', 'docs/late.md': undefined, 'docs/page.html': undefined, 'docs/plan.md': undefined });
  const file = path.join(root, 'README.md'), { mtime } = fs.statSync(file);
  fs.writeFileSync(file, '# 书店\n'); fs.utimesSync(file, mtime, mtime);   // 同样大小、同样时间：不重读
  assert.equal((await titles())['README.md'], '商店');
  write(root, 'README.md', '# 旧书店\n');
  assert.equal((await titles())['README.md'], '旧书店');
});

test('不在仓库里：照常列出，文档上没有 git 字段', async () => {
  const root = project('plain');
  write(root, 'README.md');
  write(root, 'docs/a.md');
  const r = await docs.listProjectDocs({ root, git: false });
  assert.deepEqual(paths(r.docs), ['README.md', 'docs/a.md']);
  assert.ok(r.docs.every((d) => !('git' in d)));
  assert.equal(r.git, false);
});

test('git 出错时把原因带回去，文档照常列出', { skip: skipGit }, async () => {
  const root = project('not-a-repo');
  write(root, 'README.md');
  // 明明不是仓库却按仓库问：git status 会失败
  const r = await docs.listProjectDocs({ root, git: true });
  assert.deepEqual(paths(r.docs), ['README.md']);
  assert.match(r.gitError.error, /not a git repository/i);
  assert.strictEqual(r.gitError.code, 'project_docs_git_error');
  assert.ok(!('git' in r.docs[0]));
});

test('项目根由会话目录现算：仓库里取工作区顶层，链接工作树取它自己的顶层，不在仓库里就是目录本身', { skip: skipGit }, async () => {
  const main = project('wt-main');
  git(main, 'init', '-q', '-b', 'main');
  write(main, 'README.md', '# 主工作区\n');
  write(main, 'docs/shared.md');
  write(main, 'src/deep/x.js', '1\n');
  git(main, 'add', '-A');
  git(main, 'commit', '-q', '-m', 'init');
  const linked = path.join(TMP, 'wt-linked');
  git(main, 'worktree', 'add', '-q', '-b', 'feature', linked);
  write(linked, 'docs/only-in-worktree.md');
  fs.appendFileSync(path.join(linked, 'README.md'), '\n工作树里改的\n');

  assert.deepEqual(await docs.resolveProjectRoot(path.join(main, 'src', 'deep')), { root: main, git: true });
  const inLinked = await docs.resolveProjectRoot(path.join(linked, 'docs'));
  assert.deepEqual(inLinked, { root: linked, git: true });

  const listed = await docs.listProjectDocs(inLinked);
  assert.deepEqual(Object.fromEntries(listed.docs.map((d) => [d.path, d.git])), {
    'README.md': 'modified', 'docs/only-in-worktree.md': 'untracked', 'docs/shared.md': 'clean',
  });
  // 主工作区看不到工作树里的新文档，README 也还是干净的
  const mainListed = await docs.listProjectDocs(await docs.resolveProjectRoot(main));
  assert.deepEqual(Object.fromEntries(mainListed.docs.map((d) => [d.path, d.git])), { 'README.md': 'clean', 'docs/shared.md': 'clean' });

  const plain = project('wt-plain');
  assert.deepEqual(await docs.resolveProjectRoot(plain), { root: plain, git: false });
  await assert.rejects(docs.resolveProjectRoot('relative/dir'), /绝对路径/);
  await assert.rejects(docs.resolveProjectRoot(undefined), /绝对路径/);
});

// ── 读资源 ────────────────────────────────────────────────────

let assetRoot;
before(() => {
  assetRoot = project('assets');
  write(assetRoot, 'docs/img/logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]));
  write(assetRoot, 'docs/style.css', 'body { color: red; }\n');
  write(assetRoot, 'docs/app.js', 'window.x = "中文";\n');
  write(assetRoot, 'docs/diagram.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>');
  write(assetRoot, 'docs/data.bin', 'x');
  write(assetRoot, 'docs/big.png', Buffer.alloc(3 * 1024));
});

test('读资源：内容回 base64，带 MIME、大小与修改时间；相对、绝对路径都行', () => {
  const png = docs.readProjectAsset({ root: assetRoot, path: 'docs/img/logo.png' });
  assert.equal(png.mime, 'image/png');
  assert.deepEqual([...Buffer.from(png.data, 'base64')], [0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
  assert.equal(png.size, 8);
  assert.equal(png.mtime, Math.round(fs.statSync(path.join(assetRoot, 'docs/img/logo.png')).mtimeMs));

  const css = docs.readProjectAsset({ root: assetRoot, path: path.join(assetRoot, 'docs/style.css') });
  assert.equal(css.mime, 'text/css;charset=utf-8');
  assert.equal(Buffer.from(css.data, 'base64').toString('utf8'), 'body { color: red; }\n');
  const js = docs.readProjectAsset({ root: assetRoot, path: 'docs/app.js' });
  assert.equal(js.mime, 'text/javascript;charset=utf-8');
  assert.equal(Buffer.from(js.data, 'base64').toString('utf8'), 'window.x = "中文";\n');
  assert.equal(docs.readProjectAsset({ root: assetRoot, path: 'docs/diagram.svg' }).mime, 'image/svg+xml');
});

test('读资源：根外的（.. / 绝对路径 / 指向外面的软链接）、黑名单里的、类型不支持的、超限的、不是普通文件的，各有明确原因', () => {
  const outside = project('assets-outside');
  write(outside, 'secret.png', 'S');
  fs.symlinkSync(path.join(outside, 'secret.png'), path.join(assetRoot, 'docs', 'link.png'));
  fs.mkdirSync(path.join(assetRoot, 'docs', 'dir.png'));
  const read = (p, access) => () => docs.readProjectAsset({ root: assetRoot, path: p, access });

  assert.throws(read('../assets-outside/secret.png'), /不在项目目录内/);
  assert.throws(read(path.join(outside, 'secret.png')), /不在项目目录内/);
  assert.throws(read('docs/link.png'), /不在项目目录内/);
  assert.throws(read('docs/data.bin'), /不支持的资源类型：\.bin/);
  assert.throws(read('docs/README'), /不支持的资源类型：无扩展名/);
  assert.throws(read('docs/missing.png'), /文件不存在/);
  assert.throws(read('docs/dir.png'), /Not a regular file/);
  assert.throws(read('docs/big.png', { maxAssetSizeKB: 2 }), /文件太大（3KB，上限 2KB）/);
  assert.equal(docs.readProjectAsset({ root: assetRoot, path: 'docs/big.png', access: { maxAssetSizeKB: 3 } }).size, 3 * 1024);
  assert.throws(read(''), /没有给文件路径/);
  assert.throws(read(undefined), /没有给文件路径/);
  for (const fn of [read('../x.png'), read('docs/data.bin')]) {
    assert.throws(fn, (e) => e instanceof docs.ProjectDocsError);
  }

  // 项目根就是家目录时，黑名单目录里的图片照样不给
  fs.mkdirSync(path.join(process.env.HOME, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(process.env.HOME, '.ssh', 'key.png'), 'K');
  assert.throws(() => docs.readProjectAsset({ root: process.env.HOME, path: '.ssh/key.png' }), /Access denied/);
});

test('清单哈希与合并扫描（project-docs-list.mts）：同一项目根第二次带 hash 只回 unchanged；缓存期内共用一次扫描；改文件或 git 状态后整份', { skip: skipGit }, async () => {
  const { ProjectDocsLister, LIST_CACHE_MS } = require('../lib/project-docs-list.mts');
  const root = project('hashed');
  git(root, 'init', '-q', '-b', 'main');
  write(root, 'README.md');
  write(root, 'docs/plan.md');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  let now = 1_000_000;
  const lister = new ProjectDocsLister({ now: () => now });
  const req = (knownHash) => lister.list({ root, git: true, access: {}, knownHash });

  // 两个观众同时问：共用一次扫描（同一份清单对象），都拿到整份和同一个 hash
  const [a, b] = await Promise.all([req(), req()]);
  assert.match(a.hash, /^[0-9a-f]{64}$/);
  assert.equal(b.hash, a.hash);
  assert.equal(a.docs, b.docs, '同一次扫描的结果');
  assert.deepEqual(paths(a.docs), ['README.md', 'docs/plan.md']);
  assert.equal(a.requestId, undefined);
  // 带着 hash 再问：没变只回 unchanged
  assert.deepEqual(await req(a.hash), { unchanged: true, hash: a.hash });
  // 过了缓存期重新扫描，没变还是同一个 hash
  now += LIST_CACHE_MS;
  const rescanned = await req(a.hash);
  assert.deepEqual(rescanned, { unchanged: true, hash: a.hash });
  // 不带 hash（FeishuSync 只为取项目根）：总是整份
  assert.deepEqual(paths((await req()).docs), ['README.md', 'docs/plan.md']);

  // 改了文件：缓存期内仍是那份（合并扫描的代价，最多晚 5 秒），过期后整份、hash 变了
  fs.appendFileSync(path.join(root, 'docs/plan.md'), '\n多一行\n');
  assert.deepEqual(await req(a.hash), { unchanged: true, hash: a.hash });
  now += LIST_CACHE_MS;
  const edited = await req(a.hash);
  assert.notEqual(edited.hash, a.hash);
  assert.equal(edited.docs.find((d) => d.path === 'docs/plan.md').git, 'modified');

  // 只有 git 状态变了（提交，文件内容与修改时间不动）：整份
  git(root, 'commit', '-q', '-am', 'edit');
  now += LIST_CACHE_MS;
  const committed = await req(edited.hash);
  assert.notEqual(committed.hash, edited.hash);
  assert.equal(committed.docs.find((d) => d.path === 'docs/plan.md').git, 'clean');

  // 扫一遍要很久的目录留得更久：扫了 2 秒，40 秒内不重扫
  const clock = [0, 2_000], slow = new ProjectDocsLister({ now: () => clock.length > 1 ? clock.shift() : clock[0] });
  const before = await slow.list({ root, git: true, access: {} });
  write(root, 'docs/new.md');
  clock[0] = 41_999;
  assert.equal((await slow.list({ root, git: true, access: {} })).hash, before.hash);
  clock[0] = 42_000;
  assert.notEqual((await slow.list({ root, git: true, access: {} })).hash, before.hash);

  // 扫描失败不留缓存：目录建好后同一时刻再问就能列出来
  const later = path.join(TMP, 'not-yet');
  await assert.rejects(lister.list({ root: later, git: false, access: {} }));
  write(later, 'README.md');
  assert.deepEqual(paths((await lister.list({ root: later, git: false, access: {} })).docs), ['README.md']);
});
