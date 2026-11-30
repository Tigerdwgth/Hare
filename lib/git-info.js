// lib/git-info.js
// 一个目录属于哪个 git 仓库、哪个分支、是不是链接工作树（git worktree add 出来的那种）。
// 侧栏会话行上的「仓库 / 分支 / 工作树」标记（docs/git-worktree-display.md）与项目文档面板都用它。
//
// 工作树可能在任何位置（`claude --worktree` 放在 <仓库>/.claude/worktrees/<名字>，Codex 应用放在它自己的目录），
// 所以一律问 git，不按路径猜：git-dir 与 git-common-dir 不是同一个目录 = 链接工作树。
//
// 开销：正常情况每个目录只起一次 `git rev-parse`（还没有任何提交的仓库多一次 `git symbolic-ref` 取分支名）。
// 结果按目录缓存；daemon 只在全量扫描时问，2.5 秒的状态轮询用它存下的每个会话的结果，绝不起 git。
// 一律异步 execFile + 超时：daemon 的事件循环还要转终端输出，不能被同步 git 卡住。
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('./migration/proc');

const GIT_INFO_TTL_MS = 20_000;   // 缓存有效期：短时间内的多次全量扫描（浏览器连上、改名、分组）共用一次结果
const GIT_TIMEOUT_MS = 3_000;     // 仓库在卡住的网络盘上时，到点杀掉 git，按「不是仓库」处理
const SHORT_SHA_LENGTH = 7;
const MAX_ENTRIES = 512;          // 缓存条目上限：daemon 常驻几周，一次性工作树的目录会越积越多，满了丢最早的
const BRANCH_REF_PREFIX = 'refs/heads/';

// cwd → { value, settled, at, pending }
//   value    上一次的结果（null = 不在 git 工作区里）
//   settled  有没有出过结果
//   at       这份结果对应的 git 启动时刻；作废后为 -Infinity
//   pending  正在跑的那次查询；作废时置空，那次查询回来后不再写缓存
const cache = new Map();

const gitRun = (cwd, args) => run('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 });

/** 主工作区的顶层目录：公共 git 目录叫 .git 时取它的上一级；裸仓库没有主工作区，就是仓库目录本身。 */
function mainRootOf(commonDir) {
  return path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
}

/**
 * 不走缓存，直接问 git。
 * @param {string} cwd 绝对路径
 * @returns {Promise<null | Readonly<{ root: string, repoRoot: string, repoName: string, branch: string|null,
 *   head: string|null, linked: boolean, worktree: string|null }>>}
 *   null：不在 git 工作区里（不是仓库、在 .git 目录里面、裸仓库、目录不存在、没装 git、git 超时）
 */
async function probeGitInfo(cwd) {
  // 参数按顺序生效：先打印三个路径，再打印 HEAD 的完整提交号，最后 --symbolic-full-name 让第二个 HEAD 打印成引用全名
  //（分离头指针时就是字面的 HEAD）。不用 --path-format=absolute（git 2.31 才有，开发机上有更老的 git），相对路径自己按 cwd 解。
  const r = await gitRun(cwd, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir', 'HEAD', '--symbolic-full-name', 'HEAD']);
  const [root, gitDir, commonDir, sha, ref] = String(r.stdout).split('\n');
  if (!commonDir) return null;

  let branch = null;
  let head = null;
  if (r.code === 0) {
    head = sha.slice(0, SHORT_SHA_LENGTH);
    if (ref.startsWith(BRANCH_REF_PREFIX)) branch = ref.slice(BRANCH_REF_PREFIX.length);
  } else {
    // 三个路径都出来了但 HEAD 解不出：仓库还没有任何提交。分支名只能问 symbolic-ref。
    const unborn = await gitRun(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
    branch = String(unborn.stdout).trim() || null;
  }

  let realGitDir;
  let realCommonDir;
  try {
    [realGitDir, realCommonDir] = await Promise.all([
      fs.promises.realpath(path.resolve(cwd, gitDir)),
      fs.promises.realpath(path.resolve(cwd, commonDir)),
    ]);
  } catch {
    return null;   // git 刚答完工作树就被删了（一次性工作树常这样）
  }
  const linked = realGitDir !== realCommonDir;
  const repoRoot = linked ? mainRootOf(realCommonDir) : root;
  return Object.freeze({
    root,
    repoRoot,
    repoName: path.basename(repoRoot).replace(/\.git$/, ''),
    branch,
    head,
    linked,
    worktree: linked ? path.basename(root) : null,
  });
}

/**
 * cwd 所在 git 工作区的信息（带缓存）。同一个 cwd 的并发调用共用一次 git。
 * @param {string} cwd 绝对路径；空串 / 相对路径一律 null（execFile 的 cwd 为空时会落到 daemon 自己的目录，答案是错的）
 * @param {{ maxAgeMs?: number }} [opts] 缓存结果最多允许多旧，默认 20 秒
 * @returns {Promise<null | Readonly<{ root, repoRoot, repoName, branch, head, linked, worktree }>>}
 *   root      这个工作区的顶层目录
 *   repoRoot  主工作区的顶层目录（裸仓库没有主工作区，为裸仓库目录本身）
 *   repoName  repoRoot 的末段（裸仓库去掉 .git 后缀）
 *   branch    分支名；分离头指针时为 null
 *   head      短提交号；仓库还没有提交时为 null
 *   linked    是不是链接工作树
 *   worktree  链接工作树的名字（root 的末段）；主工作区为 null
 */
function gitInfoForCwd(cwd, { maxAgeMs = GIT_INFO_TTL_MS } = {}) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return Promise.resolve(null);
  let entry = cache.get(cwd);
  if (entry?.pending) return entry.pending;
  if (entry?.settled && Date.now() - entry.at <= maxAgeMs) return Promise.resolve(entry.value);
  if (!entry) {
    if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value);
    entry = { value: null, settled: false, at: -Infinity, pending: null };
    cache.set(cwd, entry);
  }
  const startedAt = Date.now();
  const pending = probeGitInfo(cwd).then((value) => {
    // 查询途中缓存被作废（pending 已不是这一次）：结果照常还给调用方，但不写缓存，下一次调用重新查
    if (entry.pending === pending) {
      entry.value = value;
      entry.settled = true;
      entry.at = startedAt;
      entry.pending = null;
    }
    return value;
  });
  entry.pending = pending;
  return pending;
}

/**
 * 按顺序一个个问，返回第一个落在 git 工作区里的结果；一个都不在返回 null。问到就停，后面的不再起 git。
 * 会话「现在在哪个仓库」用它：候选目录按从新到旧排（lib/transcript-cwds.js），临时 cd 到非仓库目录不会让结果变成 null。
 * @param {string[]} cwds
 */
async function firstGitInfo(cwds) {
  for (const cwd of cwds) {
    const info = await gitInfoForCwd(cwd);
    if (info) return info;
  }
  return null;
}

/**
 * 只读缓存，绝不起 git。过期 / 已作废的结果照样返回，免得刷新期间标记闪没。
 * @returns {undefined | null | object} undefined：这个 cwd 还没有出过结果
 */
function peekGitInfo(cwd) {
  const entry = cache.get(cwd);
  return entry?.settled ? entry.value : undefined;
}

/**
 * 作废缓存：下一次 gitInfoForCwd 重新问 git（上一次的结果仍可 peek）。daemon 每 60 秒的全量扫描调它，
 * 所以切分支、新建 / 删除工作树最迟一分钟后显示出来。
 * @param {string} [cwd] 不给就作废全部
 */
function invalidateGitInfo(cwd) {
  const entries = cwd === undefined ? cache.values() : [cache.get(cwd)].filter(Boolean);
  for (const entry of entries) {
    entry.at = -Infinity;
    entry.pending = null;
  }
}

module.exports = { gitInfoForCwd, firstGitInfo, peekGitInfo, invalidateGitInfo, probeGitInfo, GIT_INFO_TTL_MS };
