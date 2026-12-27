// lib/project-docs.js
// 「项目文档」面板在开发机这一侧的全部逻辑（docs/project-docs.md）：
//   - 一个项目里哪些文件算核心文档（根目录的 markdown / html + 约定俗成的文档目录），怎么列、列多少；
//   - 每篇文档在 git 里的状态（没提交过 / 改过没提交 / 干净）；
//   - 文档正文、文档引用的图片 / 样式 / 脚本各自的大小上限，以及「只许读项目根里面的」这条限制。
// 这里的函数都不碰 WebSocket：ws-client.js 只负责收消息、调它们、把结果发回去。
const fs = require('node:fs');
const path = require('node:path');
// 私钥 / 证书 / 密码库一类的文件：直接浏览时不提供（点文件另有一条规则，见 privatePathReason）
const { realPathDeep, isWithin, isBlockedPath, PRIVATE_EXTENSIONS, PRIVATE_NAMES } = require('./file-access');
const { run, failText } = require('./migration/proc');
const { gitInfoForCwd } = require('./git-info');
const { DaemonError } = require('./daemon-errors.mts');
const { addTitles } = require('./doc-titles.mts');

const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx']);
const HTML_EXTENSIONS = new Set(['.html', '.htm']);

// 约定俗成的文档目录：只认项目根下的这几个名字，递归进去
const DOC_DIRS = ['docs', 'doc', 'spec', 'specs', 'design', 'rfcs', 'adr', 'plans'];
// agent 自己的目录：只列里面的 markdown（命令、子代理、技能、计划），html 不列
const AGENT_DIRS = ['.claude', '.codex'];
// 递归时跳过的目录名：依赖、构建产物、虚拟环境；点开头的目录另行一律跳过
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'target', 'coverage', 'vendor',
  '__pycache__', 'venv', 'site-packages', '_build', '_site',
]);
// `claude --worktree` 把整份工作树放在 .claude/worktrees/ 下：那是另一个项目根，不是这个项目的文档
const SKIP_PATHS = new Set(['.claude/worktrees']);
// HTML 看板 / 报告常放的目录：只认项目根下的这几个名字，往下最多 SITE_MAX_DEPTH 层，只列 html（docs/project-docs.md 2 节）。
// out/ 虽然在 SKIP_DIRS 里（那是「文档目录里面的构建产物」），放在项目根下时常常就是导出的看板，所以这里单独收
const SITE_DIRS = [
  'dashboard', 'dashboards', 'board', 'boards', 'report', 'reports', 'site', 'out', 'output', 'outputs',
  'results', 'viz', 'charts', 'html', 'preview', 'notebooks',
];
const SITE_MAX_DEPTH = 3;
// 其余顶层目录：只看它下面有没有入口页（名字不在上面那份清单里的看板目录，比如 experiment_viz/index.html）
const INDEX_NAMES = ['index.html', 'index.htm'];


// 根目录里排在最前面的几篇（按这个顺序）；其余根目录文档按名字排在后面
const PINNED_PATTERNS = [
  /^readme(\..+)?$/i,
  /^claude\.md$/i,
  /^agents\.md$/i,
  /^lessons_learned\.md$/i,
  /^changelog(\..+)?$/i,
  /^contributing(\..+)?$/i,
];

const DEFAULT_LIMITS = Object.freeze({
  maxDocs: 400,        // 最多列多少篇
  maxDepth: 6,         // 文档目录往下最多走几层（docs/ 自己算第 1 层）
  maxEntries: 20000,   // 最多看多少个目录项（文档目录里堆了几万张图时，到这里就停）
});

// 正文与附属资源的默认上限（KB）。都可以在 config.json 的 fileAccess 里改
const DEFAULT_MAX_FILE_KB = 100;     // 其它文本文件（read_file 原有的上限）
const DEFAULT_MAX_DOC_KB = 2048;     // markdown 正文
const DEFAULT_MAX_HTML_KB = 8192;    // html 正文（报告类 html 常常上 MB）
const DEFAULT_MAX_ASSET_KB = 5120;   // 文档引用的单个图片 / 样式 / 脚本

// 文档能引用的资源类型 → MIME。不在表里的扩展名一律不给读。内容一律 base64 传（浏览器直接拼成 data: URL）
const ASSET_TYPES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.css': 'text/css;charset=utf-8',
  '.js': 'text/javascript;charset=utf-8',
  '.mjs': 'text/javascript;charset=utf-8',
});

const GIT_STATUS_TIMEOUT_MS = 5000;
const MAX_REPORTED_DIRS = 5;   // 「太深没进去」的目录最多报几个名字

/** 带给浏览器看的拒绝原因。message 直接显示在面板上；code / params 给新前端按语言渲染（docs/i18n.md 第 5 节）。 */
class ProjectDocsError extends DaemonError {
  constructor(code, message, params) {
    super(code, message, params);
    this.name = 'ProjectDocsError';
  }
}

/** 按扩展名判文档类型：'md' / 'html'，都不是返回 null。 */
function docKindOf(name) {
  const ext = path.extname(String(name)).toLowerCase();
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'md';
  if (HTML_EXTENSIONS.has(ext)) return 'html';
  return null;
}

/** 文档能引用的资源的 MIME；不支持的扩展名返回 null。 */
function assetTypeOf(name) {
  return ASSET_TYPES[path.extname(String(name)).toLowerCase()] || null;
}

/**
 * read_file 读这个文件时的大小上限：markdown、html 各有各的，其它文件沿用原来的 maxFileSizeKB。
 * @param {string} filePath
 * @param {object} access config.fileAccess
 * @returns {{ bytes: number, kb: number }}
 */
function readLimitFor(filePath, access = {}) {
  const kind = docKindOf(filePath);
  let kb = access.maxFileSizeKB || DEFAULT_MAX_FILE_KB;
  if (kind === 'md') kb = access.maxDocSizeKB || DEFAULT_MAX_DOC_KB;
  if (kind === 'html') kb = access.maxHtmlSizeKB || DEFAULT_MAX_HTML_KB;
  return { bytes: kb * 1024, kb };
}

/**
 * 项目里一个相对路径能不能被「直接浏览」提供出去：点文件 / 点目录（`.env*`、`.git/`、`.npmrc`……）一律不给，
 * 私钥 / 证书一类的文件也不给。清单扫描跳过点开头的项、直接浏览拒绝这些路径，用的都是这一份判据。
 * @param {string} rel 相对项目根、用 / 分隔的路径
 * @returns {string|null} 不提供的原因；可以提供时返回 null
 */
function privatePathReason(rel) {
  for (const part of String(rel).split('/')) {
    if (!part) continue;
    if (part.startsWith('.')) return '点文件 / 点目录不提供（.env、.git 之类）';
    if (PRIVATE_NAMES.test(part) || PRIVATE_EXTENSIONS.has(path.extname(part).toLowerCase())) return '私钥 / 证书类文件不提供';
  }
  return null;
}

/**
 * 项目根里的一个文件（相对路径或绝对路径）→ 解析过软链接的真实路径。
 * 解析之后再判：项目里一条指向外面的软链接不能把根外的文件带出来；落在黑名单里的同样拒绝。
 * 文档引用的资源（readProjectAsset）与直接浏览（site-files.mts）共用这一步。
 * @returns {string} 真实路径（不保证存在）
 * @throws {ProjectDocsError}
 */
function resolveInsideRoot(root, filePath, access = {}) {
  const result = checkProjectPath(root, filePath, access);
  if (result instanceof ProjectDocsError) throw result;
  return result;
}

function checkProjectPath(root, filePath, access = {}) {
  const resolved = realPathDeep(path.resolve(root, filePath));
  if (!isWithin(resolved, realPathDeep(root))) return new ProjectDocsError('not_in_project_root', '不在项目目录内');
  if (isBlockedPath(resolved, access)) return new ProjectDocsError('access_denied', 'Access denied');
  return resolved;
}

/** 根目录文档的置顶名次；不在置顶名单里返回 -1。 */
function pinnedRank(name) {
  return PINNED_PATTERNS.findIndex((re) => re.test(name));
}

const byName = (a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }) || (a < b ? -1 : a > b ? 1 : 0);

/**
 * 扫出项目里的核心文档（不碰 git）。
 * 顺序固定：根目录置顶的几篇 → 根目录其它文档 → 各文档目录（按 DOC_DIRS 的顺序）→ agent 目录。
 * 到上限就停，停在哪条上限记进 capsHit，绝不悄悄截断。
 *
 * @param {string} root 项目根（绝对路径）
 * @param {{ access?: object, limits?: Partial<Record<keyof typeof DEFAULT_LIMITS, number>> }} [opts]
 * @returns {{ docs: Array<{ path: string, kind: 'md'|'html', group: string, pinned: boolean, size: number, mtime: number }>,
 *   capsHit: Array<{ cap: 'maxDocs'|'maxDepth'|'maxEntries'|'unreadable', limit?: number, dirs?: string[], dirCount?: number }>,
 *   limits: object }}
 *   path 是相对 root 的路径（一律用 / 分隔）；group 是 'core'（根目录）或顶层目录名
 */
function scanProjectDocs(root, { access = {}, limits: limitOverrides = {} } = {}) {
  const limits = { ...DEFAULT_LIMITS, ...limitOverrides };
  const docs = [];
  const tooDeep = [];
  const unreadable = [];
  let scanned = 0;
  let docsFull = false;
  let entriesFull = false;

  const readDir = (abs) => {
    if (isBlockedPath(realPathDeep(abs), access)) return [];
    return fs.readdirSync(abs, { withFileTypes: true });
  };

  /** 软链接指向的文件也算（AGENTS.md → CLAUDE.md 很常见）；指向黑名单里的不算。返回 stat 或 null。 */
  const statFile = (abs) => {
    let stat;
    try { stat = fs.statSync(abs); } catch { return null; }   // 不存在 / 悬空的软链接
    if (!stat.isFile()) return null;
    if (isBlockedPath(realPathDeep(abs), access)) return null;
    return stat;
  };
  const statDocFile = (abs, entry) => (entry.isFile() || entry.isSymbolicLink() ? statFile(abs) : null);

  const add = (rel, kind, group, stat, pinned = false) => {
    if (docs.length >= limits.maxDocs) { docsFull = true; return; }
    docs.push({ path: rel, kind, group, pinned, size: stat.size, mtime: Math.round(stat.mtimeMs) });
  };

  // maxDepth：文档目录用清单的上限（太深的报出来）；看板目录用 SITE_MAX_DEPTH（更深的不算入口，不报）
  const walk = (rel, group, kinds, depth, maxDepth = limits.maxDepth, reportDeep = true) => {
    if (docsFull || entriesFull) return;
    if (depth > maxDepth) { if (reportDeep) tooDeep.push(rel); return; }
    let entries;
    try {
      entries = readDir(path.join(root, rel)).sort((a, b) => byName(a.name, b.name));
    } catch {
      unreadable.push(rel);   // 没权限 / 扫到一半被删：报出来，其它目录照常列
      return;
    }
    const dirs = [];
    for (const entry of entries) {
      if (docsFull) return;
      if (++scanned > limits.maxEntries) { entriesFull = true; return; }
      if (privatePathReason(entry.name)) continue;
      const childRel = `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !SKIP_PATHS.has(childRel)) dirs.push(childRel);
        continue;
      }
      const kind = docKindOf(entry.name);
      if (!kind || !kinds.has(kind)) continue;
      const stat = statDocFile(path.join(root, childRel), entry);
      if (stat) add(childRel, kind, group, stat);
    }
    // 先列完这一层的文件再往下走：到上限时留下的是靠近顶层的文档
    for (const dir of dirs) walk(dir, group, kinds, depth + 1, maxDepth, reportDeep);
  };

  // 根目录：只看这一层
  const rootEntries = readDir(root);
  const rootDocs = [];
  for (const entry of rootEntries) {
    if (++scanned > limits.maxEntries) { entriesFull = true; break; }
    const kind = docKindOf(entry.name);
    if (!kind || privatePathReason(entry.name)) continue;
    const stat = statDocFile(path.join(root, entry.name), entry);
    if (stat) rootDocs.push({ name: entry.name, kind, stat, rank: pinnedRank(entry.name) });
  }
  rootDocs.sort((a, b) => {
    if ((a.rank === -1) !== (b.rank === -1)) return a.rank === -1 ? 1 : -1;
    return a.rank - b.rank || byName(a.name, b.name);
  });
  for (const d of rootDocs) add(d.name, d.kind, 'core', d.stat, d.rank !== -1);

  const topDirs = new Map(rootEntries.filter((e) => e.isDirectory()).map((e) => [e.name, e]));
  const bothKinds = new Set(['md', 'html']);
  const markdownOnly = new Set(['md']);
  const htmlOnly = new Set(['html']);
  for (const dir of DOC_DIRS) if (topDirs.has(dir)) walk(dir, dir, bothKinds, 1);
  for (const dir of SITE_DIRS) if (topDirs.has(dir)) walk(dir, dir, htmlOnly, 1, SITE_MAX_DEPTH, false);
  // 名字不在清单里的顶层目录：有入口页就把入口页列出来（一个目录只看 index.html / index.htm，不往下走）
  const listed = new Set([...DOC_DIRS, ...SITE_DIRS, ...AGENT_DIRS]);
  for (const name of [...topDirs.keys()].sort(byName)) {
    if (docsFull || listed.has(name) || SKIP_DIRS.has(name) || privatePathReason(name)) continue;
    for (const index of INDEX_NAMES) {
      const rel = `${name}/${index}`;
      const stat = statFile(path.join(root, rel));
      if (stat) { add(rel, 'html', name, stat); break; }
    }
  }
  for (const dir of AGENT_DIRS) if (topDirs.has(dir)) walk(dir, dir, markdownOnly, 1);

  const capsHit = [];
  if (docsFull) capsHit.push({ cap: 'maxDocs', limit: limits.maxDocs });
  if (tooDeep.length) capsHit.push({ cap: 'maxDepth', limit: limits.maxDepth, dirs: tooDeep.slice(0, MAX_REPORTED_DIRS), dirCount: tooDeep.length });
  if (entriesFull) capsHit.push({ cap: 'maxEntries', limit: limits.maxEntries });
  if (unreadable.length) capsHit.push({ cap: 'unreadable', dirs: unreadable.slice(0, MAX_REPORTED_DIRS), dirCount: unreadable.length });
  return { docs, capsHit, limits };
}

/**
 * 解析 `git status --porcelain=v1 -z` 的输出。
 * @param {string} stdout
 * @returns {Map<string, 'untracked'|'added'|'modified'|'ignored'>} 相对仓库顶层的路径 → 状态；没出现的就是干净的
 */
function parseGitStatus(stdout) {
  const states = new Map();
  const records = String(stdout).split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (record.length < 4) continue;
    const x = record[0];
    const y = record[1];
    const file = record.slice(3);
    // 改名 / 复制的记录后面紧跟一条「原路径」，不是独立的状态
    if (x === 'R' || x === 'C') i++;
    if (x === '?' && y === '?') states.set(file, 'untracked');
    else if (x === '!' && y === '!') states.set(file, 'ignored');
    else if (x === 'A') states.set(file, 'added');
    else states.set(file, 'modified');
  }
  return states;
}

/**
 * 这些文件在 git 里的状态。只起一次 git，只问列出来的这些路径。
 * GIT_OPTIONAL_LOCKS=0：面板在后台定时刷新，不能为了刷新索引去抢 index.lock（agent 正在同一个仓库里提交）。
 *
 * @param {string} root 工作区顶层目录（git 输出的路径就是相对它的）
 * @param {string[]} relPaths 相对 root 的路径
 * @returns {Promise<{ states: Map<string, string> } | { error: string }>}
 */
async function gitStatesFor(root, relPaths) {
  if (!relPaths.length) return { states: new Map() };
  const r = await run('git', [
    '--literal-pathspecs', 'status', '--porcelain=v1', '-z',
    // --untracked-files=all 加不带模式的 --ignored：新目录、被忽略目录里的文件逐个列出来（否则只报目录名，对不上文档路径）
    '--untracked-files=all', '--ignored', '--', ...relPaths,
  ], { cwd: root, timeout: GIT_STATUS_TIMEOUT_MS, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  if (r.code !== 0) return { error: failText(r) };
  return { states: parseGitStatus(r.stdout) };
}

/**
 * 浏览器给的是会话所在目录：在 git 工作区里就取这个工作区的顶层目录（会话在链接工作树里时，
 * 看到的是那棵工作树自己的文档），不在仓库里就是这个目录本身。
 * @param {string} cwd 绝对路径
 * @returns {Promise<{ root: string, git: boolean }>}
 */
async function resolveProjectRoot(cwd) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) throw new ProjectDocsError('path_not_absolute', '目录必须是绝对路径');
  const info = await gitInfoForCwd(cwd);
  return info ? { root: info.root, git: true } : { root: path.resolve(cwd), git: false };
}

/**
 * 列出一个项目的核心文档，带上每篇的标题（正文开头的第一个标题）和 git 状态。
 * @param {{ root: string, git: boolean, access?: object, limits?: object }} opts
 * @returns {Promise<{ root: string, git: boolean, docs: object[], capsHit: object[], limits: object, gitError?: { error: string, code: string, params: object } }>}
 *   docs[].git：'untracked' / 'added' / 'modified' / 'ignored' / 'clean'；不在仓库里或 git 出错时没有这个字段
 */
async function listProjectDocs({ root, git, access = {}, limits }) {
  if (isBlockedPath(realPathDeep(root), access)) throw new ProjectDocsError('access_denied', 'Access denied');
  if (!fs.statSync(root).isDirectory()) throw new ProjectDocsError('not_a_directory', '不是目录');
  const scan = scanProjectDocs(root, { access, limits });
  await addTitles(root, scan.docs);
  const result = { root, git, ...scan };
  if (!git) return result;
  const status = await gitStatesFor(root, scan.docs.map((d) => d.path));
  if (status.error) return { ...result, gitError: { error: status.error, code: 'project_docs_git_error', params: { detail: status.error } } };
  for (const doc of scan.docs) doc.git = status.states.get(doc.path) || 'clean';
  return result;
}

/**
 * 读文档引用的一个资源（图片 / 样式 / 脚本）。只读项目根里面的、类型在 ASSET_TYPES 里的、不超上限的普通文件。
 * @param {{ root: string, path: string, access?: object, knownMtime?: number }} opts path 可以是绝对路径，也可以相对 root；
 *   knownMtime 是浏览器手里那份的修改时间，没变就只回 unchanged
 * @returns {{ mime: string, size: number, mtime: number, data: string } | { mime: string, size: number, mtime: number, unchanged: true }} data 是 base64
 * @throws {ProjectDocsError} 被拒绝的原因（直接给用户看）
 */
function readProjectAsset({ root, path: assetPath, access = {}, knownMtime = undefined }) {
  if (typeof assetPath !== 'string' || !assetPath) throw new ProjectDocsError('missing_asset_path', '没有给文件路径');
  const mime = assetTypeOf(assetPath);
  if (!mime) {
    const ext = path.extname(assetPath) || '无扩展名';
    throw new ProjectDocsError('unsupported_asset_type', `不支持的资源类型：${ext}`, { ext });
  }
  const resolved = resolveInsideRoot(root, assetPath, access);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new ProjectDocsError('file_not_found', '文件不存在');
  }
  if (!stat.isFile()) throw new ProjectDocsError('not_regular_file', 'Not a regular file');
  const maxKB = access.maxAssetSizeKB || DEFAULT_MAX_ASSET_KB;
  if (stat.size > maxKB * 1024) {
    const sizeKb = Math.ceil(stat.size / 1024);
    throw new ProjectDocsError('file_too_large', `文件太大（${sizeKb}KB，上限 ${maxKB}KB）`, { size: sizeKb, limit: maxKB });
  }
  const mtime = Math.round(stat.mtimeMs);
  if (knownMtime === mtime) return { mime, size: stat.size, mtime, unchanged: true };
  return { mime, size: stat.size, mtime, data: fs.readFileSync(resolved).toString('base64') };
}

module.exports = {
  docKindOf, assetTypeOf, readLimitFor, pinnedRank, privatePathReason, resolveInsideRoot, checkProjectPath,
  scanProjectDocs, parseGitStatus, gitStatesFor, resolveProjectRoot, listProjectDocs, readProjectAsset,
  ProjectDocsError,
  DOC_DIRS, AGENT_DIRS, SITE_DIRS, SITE_MAX_DEPTH, SKIP_DIRS, SKIP_PATHS, DEFAULT_LIMITS, ASSET_TYPES,
  DEFAULT_MAX_FILE_KB, DEFAULT_MAX_DOC_KB, DEFAULT_MAX_HTML_KB, DEFAULT_MAX_ASSET_KB,
};
