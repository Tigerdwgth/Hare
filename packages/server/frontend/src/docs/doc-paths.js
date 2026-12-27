// 项目文档面板的纯函数：文档类型、文档里的链接 / 图片地址怎么解、清单怎么分组、时间与大小怎么显示。
// 没有 React 依赖，桌面版与手机版共用。
import { parentDir } from '../path-utils';
import { t, formatRelativeTime as formatRelative, formatBytes } from '../i18n';

const MARKDOWN_EXTENSIONS = ['.md', '.markdown', '.mdx'];
const HTML_EXTENSIONS = ['.html', '.htm'];

/** 按扩展名判文档类型：'md' / 'html'，都不是返回 null（与开发机侧 lib/project-docs.js 的 docKindOf 同一份规则）。 */
export function docKindOf(path) {
  const name = String(path || '').toLowerCase();
  if (MARKDOWN_EXTENSIONS.some(ext => name.endsWith(ext))) return 'md';
  if (HTML_EXTENSIONS.some(ext => name.endsWith(ext))) return 'html';
  return null;
}

/** 把 `a/./b/../c` 这类路径理顺。绝对路径保持绝对，`..` 不会越过根。 */
export function normalizePath(path) {
  const absolute = path.startsWith('/');
  const out = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { out.pop(); continue; }
    out.push(part);
  }
  return (absolute ? '/' : '') + out.join('/');
}

/** root 下的相对路径 → 绝对路径。 */
export function docAbsPath(root, relPath) {
  return normalizePath(`${root}/${relPath}`);
}

/** 绝对路径在 root 里面时显示成相对路径，否则原样。 */
export function displayPath(path, root) {
  if (root && path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  return path;
}

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

export function decodePart(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

/**
 * 文档里写的一个地址（链接的 href、图片的 src）指向哪里。
 *   - `#标题`                → { type: 'anchor', hash }
 *   - 带协议的 / `//` 开头的  → { type: 'external', url }
 *   - 其余都当成开发机上的文件：相对文档所在目录解；`/` 开头的先看是不是已经在项目根里（agent 常写绝对路径），
 *     不是就按「相对项目根」解（GitHub 上 `/docs/a.md` 的含义）。结果 { type: 'file', path, hash, kind }，
 *     kind 是 'md' / 'html'（能在面板里打开）或 null（别的文件）
 * @param {string} href
 * @param {{ docPath: string, root?: string }} ctx docPath 是当前文档的绝对路径
 */
export function resolveDocHref(href, { docPath, root }) {
  const raw = String(href || '').trim();
  if (!raw) return { type: 'anchor', hash: '' };
  if (raw.startsWith('#')) return { type: 'anchor', hash: decodePart(raw.slice(1)) };
  if (SCHEME.test(raw) || raw.startsWith('//')) return { type: 'external', url: raw };
  const hashAt = raw.indexOf('#');
  const hash = hashAt === -1 ? '' : decodePart(raw.slice(hashAt + 1));
  const withoutHash = hashAt === -1 ? raw : raw.slice(0, hashAt);
  const queryAt = withoutHash.indexOf('?');
  const file = decodePart(queryAt === -1 ? withoutHash : withoutHash.slice(0, queryAt));
  let path;
  if (!file) path = docPath;
  else if (!file.startsWith('/')) path = normalizePath(`${parentDir(docPath)}/${file}`);
  else if (!root || file === root || file.startsWith(`${root}/`)) path = normalizePath(file);
  else path = normalizePath(`${root}${file}`);
  return { type: 'file', path, hash, kind: docKindOf(path), ...(queryAt !== -1 && { search: withoutHash.slice(queryAt) }) };
}

const DAY = 24 * 60 * 60_000;

/** 修改时间显示成「刚刚 / 3 分钟前 / 2 小时前 / 5 天前」（按当前界面语言），超过 30 天给日期（两种语言都是 2026-01-05）。 */
export function formatRelativeTime(mtime, now = Date.now()) {
  if (now - mtime < 30 * DAY) return formatRelative(mtime, { now });
  const d = new Date(mtime);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatSize(bytes) {
  return formatBytes(bytes);
}

// git 状态 → 清单上的标记。clean（干净）不标。label 是取值时按当前界面语言取词的 getter
const gitMark = (key, tone) => ({ get label() { return t(key); }, tone });
export const GIT_MARKS = {
  modified: gitMark('docs.gitModified', 'warning'),
  untracked: gitMark('docs.gitNew', 'success'),
  added: gitMark('docs.gitNew', 'success'),
  ignored: gitMark('docs.gitIgnored', 'muted'),
};

/** 分组标题：根目录那组叫「核心」，其余是目录名。 */
export function groupLabel(group) {
  return group === 'core' ? t('docs.groupCore') : `${group}/`;
}

/**
 * 清单按组收拢（顺序沿用开发机给的：核心 → docs/ → 其它目录），可按路径或标题过滤。
 * @param {Array<{ path: string, group: string }>} docs
 * @param {string} [filter] 不区分大小写的路径或标题子串
 * @returns {Array<{ key: string, label: string, docs: object[] }>} 过滤后没有文档的组不出现
 */
export function groupDocs(docs, filter = '') {
  const needle = filter.trim().toLowerCase();
  const groups = new Map();
  for (const doc of docs) {
    if (needle && !`${doc.path}\n${doc.title ?? ''}`.toLowerCase().includes(needle)) continue;
    if (!groups.has(doc.group)) groups.set(doc.group, { key: doc.group, label: groupLabel(doc.group), docs: [] });
    groups.get(doc.group).docs.push(doc);
  }
  return [...groups.values()];
}

/** 文档在自己那组里显示的名字：核心组是文件名，目录组去掉开头的目录名。 */
export function docLabel(doc) {
  return doc.group === 'core' ? doc.path : doc.path.slice(doc.group.length + 1);
}

/** 文档的标题，跟在它后面的文件名照旧是 docLabel。没有标题，或标题说的就是文件名时没有。 */
export function docTitle(doc) {
  const plain = text => text.toLowerCase().replace(/\.[a-z]+$/, '').replace(/[\s_-]+/g, ' ');
  return doc.title && ![doc.path, docLabel(doc), doc.path.split('/').pop()].map(plain).includes(plain(doc.title)) ? doc.title : undefined;
}

/**
 * 清单到了上限 / 有目录读不了时给用户看的话（开发机回执里的 capsHit）。
 * @returns {string[]}
 */
export function describeCaps(capsHit = []) {
  return capsHit.map((c) => {
    const more = c.dirCount > (c.dirs?.length || 0) ? t('docs.capsMoreDirs', { count: c.dirCount }) : '';
    const dirs = () => c.dirs.join(t('common.listSeparator'));
    if (c.cap === 'maxDocs') return t('docs.capsMaxDocs', { limit: c.limit });
    if (c.cap === 'maxDepth') return t('docs.capsMaxDepth', { limit: c.limit, dirs: dirs(), more });
    if (c.cap === 'maxEntries') return t('docs.capsMaxEntries', { limit: c.limit });
    return t('docs.capsUnreadable', { dirs: dirs(), more });
  });
}
