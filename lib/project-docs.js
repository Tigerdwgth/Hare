// lib/project-docs.js
// 「项目文档」面板在开发机这一侧的全部逻辑（docs/project-docs.md）：
//   - 一个项目里有哪些 markdown / html：根目录和约定俗成的文档目录排在前面，其余目录里的也都列，怎么列、列多少；
//   - 每篇文档在 git 里的状态（没提交过 / 改过没提交 / 干净）；
//   - 文档正文、文档引用的图片 / 样式 / 脚本各自的大小上限，以及「只许读项目根里面的」这条限制。
// 这里的函数都不碰 WebSocket：ws-client.js 只负责收消息、调它们、把结果发回去。
const fs = require('node:fs');
const os = require('node:os');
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
// 递归时跳过的目录名：依赖、构建产物、别人的代码、虚拟环境；点开头的目录另行一律跳过
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'target', 'coverage', 'vendor', 'third_party',
  '__pycache__', 'venv', 'site-packages', '_build', '_site',
]);
// `claude --worktree` 把整份工作树放在 .claude/worktrees/ 下：那是另一个项目根，不是这个项目的文档
const SKIP_PATHS = new Set(['.claude/worktrees']);
// HTML 看板 / 报告常放的目录：里面的 html 往下 SITE_MAX_DEPTH 层以内，被 git 忽略的也列（导出的看板常常不进 git，docs/project-docs.md 2 节）。
const SITE_DIRS = [
  'dashboard', 'dashboards', 'board', 'boards', 'report', 'reports', 'site', 'out', 'output', 'outputs',
  'results', 'viz', 'charts', 'html', 'preview', 'notebooks',
];
const SITE_MAX_DEPTH = 3;
// 其余顶层目录的入口页同样被忽略了也列（名字不在上面那份清单里的看板目录，比如 experiment_viz/index.html）
const INDEX_NAMES = ['index.html', 'index.htm'];
// Python 虚拟环境、conda 环境不一定叫 venv：看里面有没有这两样
const ENVIRONMENT_MARKS = ['pyvenv.cfg', 'conda-meta'];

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
  maxDocs: 1000,       // 最多列多少篇；超过时留根目录的和最近改过的
  maxEntries: 50000,   // 最多看多少个目录项（文档目录、其余目录各算各的；堆了几万张图时，到这里就停）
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
const MAX_REPORTED_DIRS = 5;   // 「读不了」的目录最多报几个名字
const SLICE_MS = 8;            // 清单在 daemon 里扫，终端的输入输出走同一个线程：每忙这么久让一次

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
 * 扫出约定俗成的位置上的文档（不碰 git）。别处的由 documentsBelow / gitDocuments 找，合在一起见 listProjectDocs。
 * 顺序固定：根目录置顶的几篇 → 根目录其它文档 → 各文档目录（按 DOC_DIRS 的顺序）→ 看板目录 → 其余目录的入口页 → agent 目录。
 * 到上限就停，停在哪条上限记进 capsHit，绝不悄悄截断。
 *
 * @param {string} root 项目根（绝对路径）
 * @param {{ access?: object, limits?: Partial<Record<keyof typeof DEFAULT_LIMITS, number>>, rootOnly?: boolean }} [opts] rootOnly：不进任何目录
 * @returns {{ docs: Array<{ path: string, kind: 'md'|'html', group: string, pinned: boolean, size: number, mtime: number }>,
 *   capsHit: Array<{ cap: 'maxDocs'|'maxEntries'|'unreadable', limit?: number, dirs?: string[], dirCount?: number }>,
 *   limits: object }}
 *   path 是相对 root 的路径（一律用 / 分隔）；group 是 'core'（根目录）或顶层目录名
 */
function scanProjectDocs(root, opts) {
  const steps = scanSteps(root, opts);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/** 同上，每看完一个目录停一下。 */
function* scanSteps(root, { access = {}, limits: limitOverrides = {}, rootOnly = false } = {}) {
  const limits = { ...DEFAULT_LIMITS, ...limitOverrides };
  const docs = [];
  const unreadable = [];
  let scanned = 0;
  let docsFull = false;
  let entriesFull = false;

  const readDir = (abs) => {
    if (isBlockedPath(realPathDeep(abs), access)) return [];
    return fs.readdirSync(abs, { withFileTypes: true });
  };

  const statDocFile = (abs, entry) => (entry.isFile() || entry.isSymbolicLink() ? statDocument(abs, access) : null);

  const add = (rel, kind, group, stat, pinned = false) => {
    if (docs.length >= limits.maxDocs) { docsFull = true; return; }
    docs.push({ path: rel, kind, group, pinned, size: stat.size, mtime: Math.round(stat.mtimeMs) });
  };

  function* walk(rel, group, kinds, depth, maxDepth = Infinity) {
    if (docsFull || entriesFull || depth > maxDepth) return;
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
    yield;
    for (const dir of dirs) yield* walk(dir, group, kinds, depth + 1, maxDepth);
  }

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

  const topDirs = new Map(rootEntries.filter((e) => e.isDirectory() && !rootOnly).map((e) => [e.name, e]));
  const bothKinds = new Set(['md', 'html']);
  const markdownOnly = new Set(['md']);
  const htmlOnly = new Set(['html']);
  for (const dir of DOC_DIRS) if (topDirs.has(dir)) yield* walk(dir, dir, bothKinds, 1);
  for (const dir of SITE_DIRS) if (topDirs.has(dir)) yield* walk(dir, dir, htmlOnly, 1, SITE_MAX_DEPTH);
  // 名字不在清单里的顶层目录：入口页（一个目录只看 index.html / index.htm，不往下走）
  const listed = new Set([...DOC_DIRS, ...SITE_DIRS, ...AGENT_DIRS]);
  for (const name of [...topDirs.keys()].sort(byName)) {
    if (docsFull || listed.has(name) || SKIP_DIRS.has(name) || privatePathReason(name)) continue;
    for (const index of INDEX_NAMES) {
      const rel = `${name}/${index}`;
      const stat = statDocument(path.join(root, rel), access);
      if (stat) { add(rel, 'html', name, stat); break; }
    }
  }
  for (const dir of AGENT_DIRS) if (topDirs.has(dir)) yield* walk(dir, dir, markdownOnly, 1);

  const capsHit = [];
  if (docsFull) capsHit.push({ cap: 'maxDocs', limit: limits.maxDocs });
  if (entriesFull) capsHit.push({ cap: 'maxEntries', limit: limits.maxEntries });
  if (unreadable.length) capsHit.push({ cap: 'unreadable', dirs: unreadable.slice(0, MAX_REPORTED_DIRS), dirCount: unreadable.length });
  return { docs, capsHit, limits };
}

/** 软链接指向的文件也算（AGENTS.md → CLAUDE.md 很常见）；指向黑名单里的不算。返回 stat 或 null。 */
function statDocument(abs, access) {
  let stat;
  try { stat = fs.statSync(abs); } catch { return null; }   // 不存在 / 悬空的软链接
  return stat.isFile() && !isBlockedPath(realPathDeep(abs), access) ? stat : null;
}

/**
 * 整个目录里的 markdown / html，一层一层往下找，先找到的离根近。每看完一个目录交还一次（交的是 null），调用方可以在那里歇一下。
 * 自己带 .git 的目录是另一个项目，不进去：和在 git 仓库里时一样。
 * @param {string} root
 * @param {{ access?: object, maxEntries: number }} opts
 * @param {{ full?: boolean, unreadable: string[] }} report 有没有看完、哪些目录读不了
 * @returns {Generator<string | null>} 相对 root 的路径
 */
function* documentsBelow(root, { access = {}, maxEntries }, report) {
  const queue = [''];
  let seen = 0;
  for (const dir of queue) {
    const abs = path.join(root, dir);
    if (isBlockedPath(realPathDeep(abs), access)) continue;
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { report.unreadable.push(dir); continue; }
    if (dir && entries.some((e) => e.name === '.git' || ENVIRONMENT_MARKS.includes(e.name))) continue;
    for (const entry of entries) {
      if (++seen > maxEntries) { report.full = true; return; }
      if (privatePathReason(entry.name)) continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) queue.push(rel); }
      else if (docKindOf(entry.name)) yield rel;
    }
    yield null;
  }
}

/** 项目里有没有文档。只看开头的一些目录项，找到一篇就停。 */
function hasDocument(root, { access = {}, maxEntries }) {
  if (scanProjectDocs(root, { access, limits: { maxDocs: 1, maxEntries } }).docs.length) return true;
  for (const rel of documentsBelow(root, { access, maxEntries }, { unreadable: [] })) {
    if (rel && statDocument(path.join(root, rel), access)) return true;
  }
  return false;
}

/** 仓库里的 markdown / html：提交过的和新写的都有，被忽略的没有（常常是别人的资料、生成的东西）。 */
async function gitDocuments(root) {
  const patterns = [...MARKDOWN_EXTENSIONS, ...HTML_EXTENSIONS].map((ext) => `:(top,icase,glob)**/*${ext}`);
  const r = await run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...patterns],
    { cwd: root, timeout: GIT_STATUS_TIMEOUT_MS, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
  if (r.code !== 0) return { error: failText(r) };
  return { files: [...new Set(r.stdout.split('\0'))].filter((file) => file && !privatePathReason(file) && !file.split('/').slice(0, -1).some((dir) => SKIP_DIRS.has(dir))) };
}

/** 每忙 SLICE_MS 就把线程让出来一次。 */
function breather() {
  let since = performance.now();
  return async () => {
    if (performance.now() - since < SLICE_MS) return;
    await new Promise(setImmediate);
    since = performance.now();
  };
}

/** 同一组里：先列这一层的文件，再列下面的目录，各按名字。 */
function byPlace(a, b) {
  const left = a.split('/'), right = b.split('/');
  for (let i = 0; ; i++) {
    const leftFile = i === left.length - 1, rightFile = i === right.length - 1;
    if (leftFile !== rightFile) return leftFile ? -1 : 1;
    const order = byName(left[i], right[i]);
    if (order || leftFile) return order;
  }
}

/** 主目录和它的上级不是一个项目：往下找会走遍所有项目、下载和系统资料库。 */
const holdsHome = (root) => isWithin(realPathDeep(os.homedir()), realPathDeep(root));

/** 约定俗成的位置之外的文档，补进 scan。 */
async function addElsewhere(root, git, access, scan, pause) {
  const report = { unreadable: [] }, listed = new Set(scan.docs.map((d) => d.path));
  let files = [], error;
  if (git) ({ files = [], error } = await gitDocuments(root));
  else {
    for (const rel of documentsBelow(root, { access, maxEntries: scan.limits.maxEntries }, report)) {
      if (rel) files.push(rel); else await pause();
    }
  }
  for (const rel of files) {
    if (listed.has(rel)) continue;
    const stat = statDocument(path.join(root, rel), access);
    if (stat) scan.docs.push({ path: rel, kind: docKindOf(rel), group: rel.includes('/') ? rel.split('/')[0] : 'core', pinned: false, size: stat.size, mtime: Math.round(stat.mtimeMs) });
    await pause();
  }
  if (report.full && !scan.capsHit.some((c) => c.cap === 'maxEntries')) scan.capsHit.push({ cap: 'maxEntries', limit: scan.limits.maxEntries });
  const known = scan.capsHit.find((c) => c.cap === 'unreadable'), dirs = report.unreadable;
  if (dirs.length && !known) scan.capsHit.push({ cap: 'unreadable', dirs: dirs.slice(0, MAX_REPORTED_DIRS), dirCount: dirs.length });
  return error;
}

/** 组的先后：根目录、文档目录、看板目录、其余目录按名字、agent 目录；根目录里保持原来的先后。 */
function inOrder(docs) {
  const named = ['core', ...DOC_DIRS, ...SITE_DIRS], rank = (group) => {
    const at = named.indexOf(group);
    return at >= 0 ? at : named.length + (AGENT_DIRS.includes(group) ? 1 : 0);
  };
  return docs.sort((a, b) => rank(a.group) - rank(b.group) || byName(a.group, b.group) || (a.group === 'core' ? 0 : byPlace(a.path, b.path)));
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
 * 列出一个项目里的 markdown / html，带上每篇的标题和 git 状态。
 * 超过 maxDocs 篇时留下根目录的和最近改过的：刚写好的那篇不能因为目录名排在后面就看不到。
 * @param {{ root: string, git: boolean, access?: object, limits?: object }} opts
 * @returns {Promise<{ root: string, git: boolean, docs: object[], capsHit: object[], limits: object, gitError?: { error: string, code: string, params: object } }>}
 *   docs[].git：'untracked' / 'added' / 'modified' / 'ignored' / 'clean'；不在仓库里或 git 出错时没有这个字段
 */
async function listProjectDocs({ root, git, access = {}, limits }) {
  if (isBlockedPath(realPathDeep(root), access)) throw new ProjectDocsError('access_denied', 'Access denied');
  if (!fs.statSync(root).isDirectory()) throw new ProjectDocsError('not_a_directory', '不是目录');
  const { maxDocs } = { ...DEFAULT_LIMITS, ...limits }, pause = breather(), rootOnly = holdsHome(root);
  const steps = scanSteps(root, { access, limits: { ...limits, maxDocs: Infinity }, rootOnly });
  let step = steps.next();
  while (!step.done) { await pause(); step = steps.next(); }
  const scan = step.value;
  scan.limits.maxDocs = maxDocs;
  const listError = rootOnly ? undefined : await addElsewhere(root, git, access, scan, pause);
  if (scan.docs.length > maxDocs) {
    const recent = scan.docs.toSorted((a, b) => (b.group === 'core') - (a.group === 'core') || b.mtime - a.mtime);
    scan.docs = recent.slice(0, maxDocs);
    scan.capsHit.unshift({ cap: 'maxDocs', limit: maxDocs });
  }
  scan.docs = inOrder(scan.docs);
  await addTitles(root, scan.docs);
  const result = { root, git, ...scan };
  if (!git) return result;
  if (listError) return { ...result, gitError: { error: listError, code: 'project_docs_git_error', params: { detail: listError } } };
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
  scanProjectDocs, hasDocument, parseGitStatus, gitStatesFor, resolveProjectRoot, listProjectDocs, readProjectAsset,
  ProjectDocsError,
  DOC_DIRS, AGENT_DIRS, SITE_DIRS, SITE_MAX_DEPTH, SKIP_DIRS, SKIP_PATHS, DEFAULT_LIMITS, ASSET_TYPES,
  DEFAULT_MAX_FILE_KB, DEFAULT_MAX_DOC_KB, DEFAULT_MAX_HTML_KB, DEFAULT_MAX_ASSET_KB,
};
