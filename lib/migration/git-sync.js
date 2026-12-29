// lib/migration/git-sync.js
// 迁移时的代码同步（docs/machine-load-and-migration.md 5.3 节，第 11 节已拍板第 3 条）：只支持 git 仓库。
//
// 源机带上的工作状态：
//   未推送的提交      `git bundle create <f> HEAD --not --remotes`，目标机从 bundle fetch
//   未提交的改动      `git diff --binary HEAD`（含已暂存与未暂存），目标机 `git apply --binary`
//   未跟踪且未被忽略  逐个文件带上（总量上限 50MB）；疑似凭据的（.env、*.pem、id_rsa、credentials.json…）跳过并列出
//   被 .gitignore 忽略的一律不带（.env、权重、数据集多半在这里）
// 目标机：按「同一绝对路径且同一 origin → 工作区根下 3 层以内同一 origin → git clone」找仓库，
// 在仓库旁边新开 worktree（分支 hare/migrate/<短 id>）还原，**不碰目标机已有的工作区**。唯一例外：目标仓库就在同一分支、
// 同一提交、工作区干净，且源机没有任何本地改动 —— 直接用它。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run, mustRun, failText } = require('./proc');

const realOr = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

const UNTRACKED_LIMIT = 50 * 1024 * 1024;
const SCAN_DEPTH = 3;
const SCAN_MAX_REPOS = 300;
const SCAN_CACHE_MS = 10 * 60_000;
const GIT_TIMEOUT_MS = 120_000;
const LS_REMOTE_TIMEOUT_MS = 20_000;
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', '.cache', 'Library']);

// 未跟踪也没被忽略、但看着像凭据的文件：不带，计划里列出来让人知道（设计 5.4：凭据一律不搬）
const CREDENTIAL_PATTERNS = [
  [/^\.env(\.(?!example$|sample$|template$|dist$)[^/]*)?$/i, '环境变量文件'],
  [/\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|gpg)$/i, '密钥 / 证书文件'],
  [/^id_(rsa|dsa|ecdsa|ed25519)$/, 'SSH 私钥'],
  [/^\.?(credentials?|auth|secrets?|token|service[-_]account[^/]*)\.(json|ya?ml|toml|txt)$/i, '凭据文件'],
  [/^\.(npmrc|netrc|pypirc|git-credentials|htpasswd|pgpass)$/, '凭据配置'],
];

function credentialReason(rel) {
  const base = path.posix.basename(rel);
  if (/(^|\/)\.(ssh|aws|gnupg|docker)\//.test(rel)) return '凭据目录';
  for (const [re, reason] of CREDENTIAL_PATTERNS) if (re.test(base)) return reason;
  return null;
}

const git = (cwd, args, opts = {}) => run('git', args, { cwd, timeout: GIT_TIMEOUT_MS, ...opts });
const gitOut = async (cwd, args) => {
  const r = await git(cwd, args);
  return r.code === 0 ? String(r.stdout).trim() : null;
};

/**
 * origin 地址归一化：git@host:a/b.git、ssh://git@host/a/b、https://host/a/b.git 视为同一个；本地路径取绝对路径。
 */
function normalizeRemote(url) {
  if (typeof url !== 'string' || !url.trim()) return null;
  const u = url.trim();
  let out;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(u);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    try {
      const p = new URL(u);
      if (p.protocol === 'file:') return path.resolve(decodeURIComponent(p.pathname)).replace(/\/+$/, '');
      out = `${p.hostname}${p.port ? `:${p.port}` : ''}${p.pathname}`;
    } catch { return u; }
  } else if (scp && !u.startsWith('/') && !u.startsWith('.')) {
    out = `${scp[1]}/${scp[2]}`;
  } else {
    return path.resolve(u).replace(/\/+$/, '');
  }
  return out.toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '');
}

/**
 * 源机：cwd 所在仓库的状态（规划与打包都调；打包时在冻结之后再调一次，拿冻结后的真实状态）。
 * @returns {Promise<null | { root, relCwd, origin, branch, head, unpushed, dirty, untracked: {rel,size,abs}[], skipped: {path,reason}[], untrackedBytes }>}
 *   null = 不是 git 仓库
 */
async function inspectRepo(cwd) {
  const top = await gitOut(cwd, ['rev-parse', '--show-toplevel']);
  if (!top) return null;
  const root = fs.realpathSync(top);
  const relCwd = path.relative(root, fs.realpathSync(cwd)).split(path.sep).join('/');
  const remote = await gitOut(root, ['remote', 'get-url', 'origin']);
  let origin = remote;
  if (remote && /^https?:/i.test(remote)) {
    if (!URL.canParse(remote)) throw new Error('Git origin 的 HTTP 地址无效，无法提取可共享的仓库地址');
    const url = new URL(remote);
    origin = url.origin + url.pathname;
  }
  const head = await gitOut(root, ['rev-parse', '--verify', 'HEAD']);
  const branch = await gitOut(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  // 这三条决定要带走哪些没推上去的东西：失败（仓库太大超时、git 报错）不能当成「没有」，否则迁过去就少了，也没人知道
  const mustGit = async (what, args) => String((await mustRun(what, 'git', args, { cwd: root, timeout: GIT_TIMEOUT_MS })).stdout);
  const unpushed = head ? Number(await mustGit('查未推送的提交（git rev-list）', ['rev-list', '--count', 'HEAD', '--not', '--remotes'])) : 0;
  const diff = head ? await mustGit('查未提交的改动（git diff）', ['diff', '--name-only', 'HEAD']) : '';
  const dirty = diff.split('\n').filter(Boolean).length;
  const listed = await mustGit('查未跟踪的文件（git ls-files）', ['ls-files', '-z', '--others', '--exclude-standard']);
  const untracked = [];
  const skipped = [];
  let untrackedBytes = 0;
  for (const rel of listed.split('\0').filter(Boolean)) {
    const reason = credentialReason(rel);
    if (reason) { skipped.push({ path: rel, reason: `疑似凭据（${reason}），不带` }); continue; }
    const abs = path.join(root, rel);
    let st;
    try { st = fs.lstatSync(abs); } catch { continue; }
    if (!st.isFile()) { skipped.push({ path: rel, reason: st.isSymbolicLink() ? '符号链接，不带' : '不是普通文件，不带' }); continue; }
    untracked.push({ rel, size: st.size, abs, mode: st.mode & 0o777 });
    untrackedBytes += st.size;
  }
  return { root, relCwd, origin, branch, head, unpushed, dirty, untracked, skipped, untrackedBytes };
}

/** 规划阶段：仓库状态 → blockers / warnings。 */
function repoBlockers(info) {
  const blockers = [];
  if (!info) return ['工作目录不是 git 仓库（第一期只支持 git 仓库里的会话迁移）'];
  if (!info.origin) blockers.push('仓库没有 origin 远端，目标机无法获取代码');
  if (!info.head) blockers.push('仓库还没有任何提交');
  if (info.untrackedBytes > UNTRACKED_LIMIT) {
    blockers.push(`未跟踪文件共 ${(info.untrackedBytes / 1048576).toFixed(1)}MB，超过 ${UNTRACKED_LIMIT / 1048576}MB 上限（大文件请加进 .gitignore 或提交）`);
  }
  return blockers;
}

/**
 * 源机打包（冻结之后）：bundle 与补丁写进 outDir；未跟踪文件不复制，条目指向原文件。
 * @returns {Promise<object[]>} 文件条目 { kind:'bundle'|'patch'|'untracked', rel, abs, size, mode }
 */
async function packRepo(info, outDir) {
  const entries = [];
  if (info.unpushed > 0) {
    const file = path.join(outDir, 'repo.bundle');
    await mustRun('git bundle create', 'git', ['bundle', 'create', file, 'HEAD', '--not', '--remotes'], { cwd: info.root, timeout: GIT_TIMEOUT_MS });
    entries.push({ kind: 'bundle', rel: 'repo.bundle', abs: file, size: fs.statSync(file).size, mode: 0o600 });
  }
  if (info.dirty > 0) {
    const r = await mustRun('git diff', 'git', ['diff', '--binary', 'HEAD'], { cwd: info.root, encoding: 'buffer', timeout: GIT_TIMEOUT_MS });
    const file = path.join(outDir, 'changes.patch');
    fs.writeFileSync(file, r.stdout, { mode: 0o600 });
    entries.push({ kind: 'patch', rel: 'changes.patch', abs: file, size: r.stdout.length, mode: 0o600 });
  }
  for (const u of info.untracked) entries.push({ kind: 'untracked', rel: u.rel, abs: u.abs, size: u.size, mode: u.mode });
  return entries;
}

// ── 目标机 ────────────────────────────────────────────────────

const scanCache = new Map();   // roots.join → { at, repos: [{ dir, origin }] }

/** 工作区根下 SCAN_DEPTH 层以内的 git 仓库与它们的 origin（10 分钟缓存）。 */
async function scanWorkspaces(roots, { now = Date.now } = {}) {
  const key = roots.join('\0');
  const hit = scanCache.get(key);
  if (hit && now() - hit.at < SCAN_CACHE_MS) return hit.repos;
  const dirs = [];
  const walk = (dir, depth) => {
    if (dirs.length >= SCAN_MAX_REPOS) return;
    if (fs.existsSync(path.join(dir, '.git'))) { dirs.push(dir); return; }
    if (depth >= SCAN_DEPTH) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), depth + 1);
    }
  };
  for (const root of roots) if (root && fs.existsSync(root)) walk(root, 0);
  const repos = [];
  for (const dir of dirs) repos.push({ dir, origin: normalizeRemote(await gitOut(dir, ['remote', 'get-url', 'origin'])) });
  scanCache.set(key, { at: now(), repos });
  return repos;
}

/** 一个目标仓库的当前状态（复用判断要用）。 */
async function repoState(dir) {
  const status = await gitOut(dir, ['status', '--porcelain']);
  return {
    branch: await gitOut(dir, ['rev-parse', '--abbrev-ref', 'HEAD']),
    head: await gitOut(dir, ['rev-parse', '--verify', 'HEAD']),
    clean: status === '',
  };
}

/**
 * 目标机探测：用哪个仓库、怎么落地。只读（不 fetch、不 clone）。
 * @param {{ origin, sourceRoot, relCwd, branch, head, hasLocalChanges, workspaceRoots: string[], short }} src
 * @returns {Promise<{ blockers, warnings, repo?, mode?, clonePath?, worktree?, branchName?, targetCwd? }>}
 */
async function probeTarget(src) {
  const blockers = [];
  const warnings = [];
  const want = normalizeRemote(src.origin);
  let repo = null;
  let how = null;
  // 「同一绝对路径」只认目标机自己的地盘（HOME 或工作区根之下）：别的账号 / 挂载过来的目录不是这台机器的工作区
  const own = [os.homedir(), ...src.workspaceRoots].filter(Boolean).map(realOr);
  const samePath = realOr(src.sourceRoot);
  if (own.some(r => samePath === r || samePath.startsWith(r + path.sep))
    && fs.existsSync(path.join(src.sourceRoot, '.git'))
    && normalizeRemote(await gitOut(src.sourceRoot, ['remote', 'get-url', 'origin'])) === want) {
    repo = fs.realpathSync(src.sourceRoot);
    how = 'same_path';
  } else {
    const found = (await scanWorkspaces(src.workspaceRoots)).find(r => r.origin === want);
    if (found) { repo = fs.realpathSync(found.dir); how = 'workspace'; }
  }
  let clonePath = null;
  if (!repo) {
    const root = src.workspaceRoots.find(r => r && fs.existsSync(r));
    if (!root) return { blockers: ['目标机没有可用的工作区根目录（migration.workspaceRoots）'], warnings };
    const r = await run('git', ['ls-remote', '--heads', src.origin], { timeout: LS_REMOTE_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (r.code !== 0) return { blockers: [`目标机上没有这个仓库，也无法 clone（git ls-remote 失败：${failText(r)}）`], warnings };
    const name = path.basename(want || 'repo').replace(/\.git$/, '') || 'repo';
    clonePath = uniquePath(path.join(root, name), `-${src.short}`);
  }
  const plan = { blockers, warnings, how: repo ? how : 'clone', repo: repo || clonePath, clonePath };
  if (repo) {
    const st = await repoState(repo);
    if (!src.hasLocalChanges && st.branch === src.branch && st.head === src.head && st.clean) {
      plan.mode = 'reuse';
      plan.targetCwd = path.join(repo, src.relCwd || '');
      return plan;
    }
  }
  plan.mode = repo ? 'worktree' : 'clone';
  const base = plan.repo;
  plan.worktree = uniquePath(`${base}.hare-${src.short}`, '-');
  plan.branchName = `hare/migrate/${src.short}`;
  plan.targetCwd = path.join(plan.worktree, src.relCwd || '');
  return plan;
}

/** 路径已存在就加后缀（suffix 后再加数字），返回一个不存在的路径。 */
function uniquePath(p, suffix) {
  if (!fs.existsSync(p)) return p;
  for (let i = 2; i < 1000; i++) {
    const cand = suffix === '-' ? `${p}-${i}` : `${p}${suffix}${i === 2 ? '' : i}`;
    if (!fs.existsSync(cand)) return cand;
  }
  throw new Error(`找不到可用路径：${p}`);
}

async function uniqueBranch(repo, name) {
  for (let i = 1; i < 1000; i++) {
    const cand = i === 1 ? name : `${name}-${i}`;
    const r = await git(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${cand}`]);
    if (r.code !== 0) return cand;
  }
  throw new Error(`找不到可用分支名：${name}`);
}

/**
 * 目标机落地：clone（按需）→ fetch → bundle → 新开 worktree → 补丁 → 未跟踪文件。
 * 每建一样东西都先记进 journal（record），失败回滚只删 journal 里记下的。
 * @param {{ probe, src: { head, relCwd, origin }, files: { bundle?, patch?, untracked: {rel, file, mode}[] },
 *           record: (patch: object) => void }} opts
 * @returns {Promise<{ targetCwd: string, worktree: string|null, branch: string|null, repo: string }>}
 */
async function applyRepo({ probe, src, files, record }) {
  const warnings = [];
  let repo = probe.repo;
  if (probe.mode === 'clone') {
    fs.mkdirSync(probe.clonePath);
    const st = fs.lstatSync(probe.clonePath, { bigint: true });
    record({ clonedDir: probe.clonePath, clonedIdentity: { dev: String(st.dev), ino: String(st.ino), birth: String(st.birthtimeNs) } });
    await mustRun('git clone', 'git', ['clone', src.origin, probe.clonePath], { timeout: 30 * 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    repo = probe.clonePath;
  } else if (probe.mode !== 'reuse') {
    const f = await git(repo, ['fetch', 'origin'], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
    if (f.code !== 0) warnings.push(`目标仓库 git fetch origin 失败：${failText(f)}`);
  }
  if (files.bundle) {
    await mustRun('git bundle verify', 'git', ['bundle', 'verify', files.bundle], { cwd: repo });
    await mustRun('从 bundle 取未推送的提交', 'git', ['fetch', files.bundle, 'HEAD'], { cwd: repo });
  }
  const has = await git(repo, ['cat-file', '-e', `${src.head}^{commit}`]);
  if (has.code !== 0) throw new Error(`目标仓库里没有源机的 HEAD 提交 ${src.head.slice(0, 12)}（origin 上没有，也不在 bundle 里）`);
  let workdir = repo;
  let branch = null;
  if (probe.mode !== 'reuse') {
    branch = await uniqueBranch(repo, probe.branchName);
    const wt = uniquePath(probe.worktree, '-');
    record({ worktree: wt, branch, repo });
    await mustRun('git worktree add', 'git', ['worktree', 'add', '-b', branch, wt, src.head], { cwd: repo });
    workdir = wt;
  }
  if (files.patch) await mustRun('应用未提交的改动（git apply）', 'git', ['apply', '--binary', '--whitespace=nowarn', files.patch], { cwd: workdir });
  for (const u of files.untracked) {
    const dest = path.join(workdir, ...path.posix.normalize(u.rel).split('/'));
    if (!dest.startsWith(workdir + path.sep)) throw new Error(`非法的未跟踪文件路径：${u.rel}`);
    if (fs.existsSync(dest)) throw new Error(`未跟踪文件在目标里已存在：${u.rel}`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(u.file, dest);
    fs.chmodSync(dest, u.mode || 0o644);
  }
  const targetCwd = path.join(workdir, src.relCwd || '');
  fs.mkdirSync(targetCwd, { recursive: true });
  return { targetCwd, worktree: probe.mode === 'reuse' ? null : workdir, branch, repo, warnings };
}

function cloneWasReplaced(journal) {
  const st = fs.lstatSync(journal.clonedDir, { bigint: true, throwIfNoEntry: false });
  const id = journal.clonedIdentity;
  return st && (!id || String(st.dev) !== id.dev || String(st.ino) !== id.ino || String(st.birthtimeNs) !== id.birth);
}

/** 回滚：只删 journal 里记下的（本次新建的 worktree / 分支 / clone 目录）。返回没删掉的项。 */
async function rollbackRepo(journal) {
  const left = [];
  const conflict = `无法确认 clone 目录仍属于这次迁移，请人工核对：${journal.clonedDir}`;
  if (journal.clonedDir && cloneWasReplaced(journal)) return [conflict];
  if (journal.worktree && fs.existsSync(journal.worktree)) {
    const r = await git(journal.repo, ['worktree', 'remove', '--force', journal.worktree]);
    if (r.code !== 0) {
      fs.rmSync(journal.worktree, { recursive: true, force: true });
      if (!journal.clonedDir) await git(journal.repo, ['worktree', 'prune']);
    }
  }
  if (journal.clonedDir) {
    if (cloneWasReplaced(journal)) return [conflict];
    fs.rmSync(journal.clonedDir, { recursive: true, force: true });
  } else if (journal.branch && journal.repo && fs.existsSync(journal.repo)) {
    const r = await git(journal.repo, ['branch', '-D', journal.branch]);
    if (r.code !== 0 && !/not found/.test(r.stderr)) left.push(`分支 ${journal.branch}：${failText(r)}`);
  }
  return left;
}

module.exports = {
  inspectRepo, repoBlockers, packRepo, probeTarget, applyRepo, rollbackRepo, normalizeRemote, credentialReason,
  scanWorkspaces, UNTRACKED_LIMIT,
};
