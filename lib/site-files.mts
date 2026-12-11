// lib/site-files.mts
// 「直接浏览 HTML 看板」在开发机这一侧的部分（docs/project-docs.md 第 11 节）：relay 把浏览器对
// /preview/<凭据>/<路径> 的 HTTP 请求翻成下面这几条 WebSocket 消息，这里按项目根读文件、分块回传。
//
//   site_root  {requestId, path, cwd?}                  → site_root_result {requestId, root, rel, kind} | {requestId, error, code}
//   site_open  {streamId, root, path, offset, preload, known[]}
//                                                       → site_meta {streamId, size, mtime, etag, mime, served, offset, data?, eof?}
//                                                         | {streamId, notModified: true, …} | {streamId, redirect: true} | {streamId, error, code}
//   site_pull  {streamId, offset, length}               → site_chunk {streamId, offset, data, eof} | {streamId, offset, error, code}
//   site_close {streamId}                               → （不回）
//   site_stat  {requestId, root, paths[]}               → site_stats {requestId, etags: {路径: etag | null}}
//
// 路径怎么判（与文档面板同一套，见 lib/project-docs.js）：只读项目根里面的（解析软链接之后仍在根内）、
// 不在 fileAccess 黑名单里的、不是点文件 / 私钥一类的普通文件；目录找 index.html，不列目录。
// 大文件按块读：打开一次文件句柄，relay 按需拉块（流控 = relay 拉的节奏），不整个读进内存。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import projectDocs from './project-docs.js';
import fileAccess from './file-access.js';

const { resolveProjectRoot, resolveInsideRoot, privatePathReason, ProjectDocsError } = projectDocs;
const { realPathDeep, isWithin, isBlockedPath } = fileAccess;

/** 这台 daemon 支持直接浏览：register 的 capabilities 里声明，relay 据此决定能不能给这台机器发预览凭据。 */
export const CAPABILITY = 'site/1';
export const RELAY_TYPES: ReadonlySet<string> = new Set(['site_root', 'site_open', 'site_pull', 'site_close', 'site_stat']);

/** 一块最多多大（原始字节；base64 之后约 342KB 一条消息）。与迁移的文件块同一个量级。 */
export const CHUNK_BYTES = 256 * 1024;
/** 单个文件的默认上限（MB），可在 config.json 的 fileAccess.maxSiteFileMB 改。视频、大数据文件靠它挡住 */
export const DEFAULT_MAX_SITE_FILE_MB = 512;
/** 同时开着的文件句柄上限；超了回 busy（relay 那边另有每台机器的并发上限，正常走不到这里） */
const MAX_OPEN_STREAMS = 64;
/** 一个流多久没被拉过就关掉句柄（relay 断了、浏览器取消了都会走到这里） */
const STREAM_IDLE_MS = 60_000;
/** 一次 site_stat 最多问多少个文件 */
const MAX_STAT_PATHS = 1000;
const INDEX_NAMES = ['index.html', 'index.htm'];

// 扩展名 → Content-Type。文本类一律按 UTF-8（agent 生成的页面常常不写 <meta charset>，按浏览器默认的 windows-1252 解会乱码）。
// 不在表里的按 application/octet-stream（配 nosniff，浏览器只会下载、不会当页面执行）。
const UTF8 = '; charset=utf-8';
const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': `text/html${UTF8}`, '.htm': `text/html${UTF8}`,
  '.css': `text/css${UTF8}`,
  '.js': `text/javascript${UTF8}`, '.mjs': `text/javascript${UTF8}`, '.cjs': `text/javascript${UTF8}`,
  '.json': `application/json${UTF8}`, '.map': `application/json${UTF8}`, '.geojson': `application/geo+json${UTF8}`,
  '.ipynb': `application/json${UTF8}`, '.webmanifest': `application/manifest+json${UTF8}`,
  '.csv': `text/csv${UTF8}`, '.tsv': `text/tab-separated-values${UTF8}`,
  '.txt': `text/plain${UTF8}`, '.log': `text/plain${UTF8}`, '.yaml': `text/plain${UTF8}`, '.yml': `text/plain${UTF8}`,
  '.toml': `text/plain${UTF8}`, '.ndjson': `text/plain${UTF8}`, '.jsonl': `text/plain${UTF8}`,
  // markdown 当纯文本给：被当成页面打开时 relay 另有处理（交给面板的 markdown 渲染），脚本 fetch 拿到的就是原文
  '.md': `text/plain${UTF8}`, '.markdown': `text/plain${UTF8}`, '.mdx': `text/plain${UTF8}`,
  '.xml': `application/xml${UTF8}`, '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.ico': 'image/x-icon', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.ogv': 'video/ogg', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.flac': 'audio/flac',
  '.pdf': 'application/pdf', '.wasm': 'application/wasm',
};

/** 文件名对应的 Content-Type。 */
export function mimeOf(name: string): string {
  return MIME_TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
}

export function siteFileLimit(access: { maxSiteFileMB?: unknown }) {
  const mb = Number(access.maxSiteFileMB) || DEFAULT_MAX_SITE_FILE_MB;
  return { mb, bytes: mb * 1024 * 1024 };
}

/** A replacement changes inode, an in-place rewrite changes ctime even when mtime is restored. */
function etagOf(stat: fs.BigIntStats): string {
  const version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
  return `"${stat.size.toString(16)}-${createHash('sha256').update(version).digest('hex')}"`;
}

/** 发给 relay 的拒绝原因。code 决定 HTTP 状态码（relay 的 site-preview.mts 里有对照表）。 */
export type SiteErrorCode = 'bad_path' | 'forbidden' | 'not_found' | 'not_file' | 'too_large' | 'busy' | 'io';

export class SiteError extends Error {
  code: SiteErrorCode;
  constructor(code: SiteErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** 浏览器给的东西都是外部输入：这里只接受相对项目根、用 / 分隔、没有 . / .. / 空字节 / 反斜杠的路径。 */
function checkRelPath(rel: unknown): string {
  if (typeof rel !== 'string' || rel.length > 4096) throw new SiteError('bad_path', '路径不合法');
  if (rel.startsWith('/') || rel.includes('\0') || rel.includes('\\')) throw new SiteError('bad_path', '路径不合法');
  const parts = rel.split('/');
  // 最后一段可以是空的（目录请求 `board/`），中间不许有空段
  if (parts.slice(0, -1).some((p) => !p) || parts.some((p) => p === '.' || p === '..')) throw new SiteError('bad_path', '路径不合法');
  const hidden = privatePathReason(rel);
  if (hidden) throw new SiteError('forbidden', hidden);
  return rel;
}

/** 项目根本身：必须是绝对路径、存在的目录、不在黑名单里。每个请求都重判（relay 记的根可能已经被删了 / 改成了黑名单）。 */
function checkRoot(root: unknown, access: object): string {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new SiteError('bad_path', '项目根不合法');
  const real = realPathDeep(root);
  if (isBlockedPath(real, access)) throw new SiteError('forbidden', 'Access denied');
  let stat;
  try { stat = fs.statSync(real); } catch { throw new SiteError('not_found', '项目目录不存在'); }
  if (!stat.isDirectory()) throw new SiteError('not_found', '项目目录不存在');
  return real;
}

/** project-docs 的拒绝（根外、黑名单）换成带 code 的拒绝；别的异常原样抛。 */
function insideRoot(root: string, rel: string, access: object): string {
  try {
    return resolveInsideRoot(root, rel, access);
  } catch (e) {
    if (e instanceof ProjectDocsError) throw new SiteError('forbidden', e.message);
    throw e;
  }
}

interface Resolved {
  abs: string;
  stat: fs.BigIntStats;
  served: string;   // 实际提供的文件（相对项目根）：目录请求时是里面的 index.html
}

/**
 * 相对路径 → 要提供的那个文件。软链接解开之后还要在根内、解开后的相对路径同样过点文件 / 私钥规则
 *（`board/data.json → ../.env` 这种）。目录：路径以 / 结尾（或是根本身）时找 index.html；不以 / 结尾时返回 redirect，
 * 由 relay 回 301 补上斜杠 —— 否则页面里的相对引用会按上一级目录去解。
 */
async function resolveServed(realRoot: string, rel: string, access: object): Promise<Resolved | 'redirect'> {
  const abs = insideRoot(realRoot, rel || '.', access);
  const back = path.relative(realRoot, abs).split(path.sep).join('/');
  const hidden = back && privatePathReason(back);
  if (hidden) throw new SiteError('forbidden', hidden);
  let stat: fs.BigIntStats;
  try { stat = await fs.promises.stat(abs, { bigint: true }); } catch { throw new SiteError('not_found', '文件不存在'); }
  if (stat.isDirectory()) {
    if (rel && !rel.endsWith('/')) return 'redirect';
    for (const name of INDEX_NAMES) {
      const found = await resolveServed(realRoot, `${rel}${name}`, access).catch(() => null);
      if (found && found !== 'redirect') return found;
    }
    throw new SiteError('not_found', '目录里没有 index.html（目录浏览请用「目录」Tab）');
  }
  // FIFO / 字符设备：size 是 0，能骗过大小检查，读起来会永远阻塞或读不完（同 ws-client 的 _readFile）
  if (!stat.isFile()) throw new SiteError('not_file', 'Not a regular file');
  return { abs, stat, served: back };
}

/** Resolve a preview root for both grant issuance and the synchronous-to-the-caller show check. */
export async function siteEntry(target: string, cwd: unknown, access: object) {
  if (!path.isAbsolute(target)) throw new SiteError('bad_path', '路径必须是绝对路径');
  const stat = await fs.promises.stat(target);
  const realTarget = realPathDeep(target);
  // Prefer the session's project, including non-git projects. A file outside it uses its own project.
  let root: string | undefined;
  if (typeof cwd === 'string' && path.isAbsolute(cwd)) {
    const fromCwd = (await resolveProjectRoot(cwd)).root;
    if (isWithin(realTarget, realPathDeep(fromCwd))) root = fromCwd;
  }
  if (!root) root = (await resolveProjectRoot(stat.isDirectory() ? target : path.dirname(target))).root;
  const realRoot = checkRoot(root, access);
  // 点文件 / 私钥的具体原因先于黑名单的笼统 Access denied 给出（.env 两边都拦）
  const asked = path.relative(realRoot, realTarget).split(path.sep).join('/');
  const hidden = isWithin(realTarget, realRoot) && asked && privatePathReason(asked);
  if (hidden) throw new SiteError('forbidden', hidden);
  const rel = path.relative(realRoot, insideRoot(realRoot, realTarget, access)).split(path.sep).join('/');
  const kind = stat.isDirectory() ? 'dir' : 'file';
  return { root: realRoot, rel: kind === 'dir' && rel ? `${rel}/` : rel, kind };
}

interface OpenStream {
  handle: fs.promises.FileHandle;
  size: number;
  timer: ReturnType<typeof setTimeout> | null;
}

type Send = (msg: Record<string, unknown>) => void;

export interface SiteServer {
  /** relay 发来的 site_* 消息（RELAY_TYPES 里的）。异常全在里面接住、按各自的回执类型回报 */
  handle(msg: Record<string, unknown>): void;
  /** 与 relay 的连接断了：所有打开的句柄都关掉（relay 那头的请求已经全部失败了） */
  closeAll(): void;
  /** 当前开着的流（测试用） */
  openCount(): number;
}

/**
 * @param send 发回 relay（ws-client 的 _send）
 * @param getAccess 现读 config.fileAccess（黑名单、maxSiteFileMB 改了不用重启 daemon）
 */
export function createSiteServer({ send, getAccess }: { send: Send, getAccess: () => Record<string, unknown> }): SiteServer {
  const streams = new Map<string, OpenStream | symbol>();

  async function closeStream(id: string) {
    const s = streams.get(id);
    if (!s) return;
    streams.delete(id);
    if (typeof s === 'symbol') return;
    if (s.timer) clearTimeout(s.timer);
    await s.handle.close().catch(() => {});
  }

  function touch(id: string, s: OpenStream) {
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => { closeStream(id); }, STREAM_IDLE_MS);
    s.timer.unref?.();
  }

  async function readChunk(s: OpenStream, offset: number, length: number) {
    const want = Math.max(0, Math.min(length, CHUNK_BYTES, s.size - offset));
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await s.handle.read(buf, got, want - got, offset + got);
      if (!bytesRead) break;   // 文件在读的过程中被截短了：少给，relay 按长度不符断开这次响应
      got += bytesRead;
    }
    return { data: buf.subarray(0, got).toString('base64'), eof: offset + got >= s.size };
  }

  const errorFields = (e: unknown) => (e instanceof SiteError
    ? { error: e.message, code: e.code }
    : { error: (e as Error)?.message || String(e), code: 'io' as const });

  async function onRoot(msg: Record<string, unknown>) {
    const reply = (extra: object) => send({ type: 'site_root_result', requestId: msg.requestId, ...extra });
    try {
      const target = msg.path;
      if (typeof target !== 'string') throw new SiteError('bad_path', '路径必须是绝对路径');
      reply(await siteEntry(target, msg.cwd, getAccess()));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      reply(errorFields(code === 'ENOENT' || code === 'ENOTDIR' ? new SiteError('not_found', '文件不存在') : e));
    }
  }

  async function onOpen(msg: Record<string, unknown>) {
    const id = msg.streamId;
    if (typeof id !== 'string' || !id) return;
    const reply = (extra: object) => send({ type: 'site_meta', streamId: id, ...extra });
    if (streams.has(id)) { reply({ error: '流编号重复', code: 'bad_path' }); return; }
    if (streams.size >= MAX_OPEN_STREAMS) { reply({ error: '这台开发机同时打开的预览文件太多', code: 'busy' }); return; }
    const request = Symbol();
    streams.set(id, request);
    let owner: OpenStream | symbol = request;
    let handle: fs.promises.FileHandle | undefined;
    try {
      const access = getAccess();
      const realRoot = checkRoot(msg.root, access);
      const rel = checkRelPath(msg.path);
      const found = await resolveServed(realRoot, rel, access);
      if (streams.get(id) !== request) return;
      if (found === 'redirect') { reply({ redirect: true }); return; }
      const { served } = found;
      handle = await fs.promises.open(found.abs, 'r');
      const version = await handle.stat({ bigint: true });
      if (streams.get(id) !== request) return;
      const stat = { size: Number(version.size), mtimeMs: Number(version.mtimeNs) / 1e6 };
      const limit = siteFileLimit(access);
      if (stat.size > limit.bytes) {
        throw new SiteError('too_large', `文件太大（${Math.ceil(stat.size / 1024 / 1024)}MB，上限 ${limit.mb}MB）`);
      }
      const meta = {
        size: stat.size, mtime: Math.round(stat.mtimeMs), etag: etagOf(version), mime: mimeOf(served), served,
      };
      const known = Array.isArray(msg.known) ? msg.known : [];
      // 浏览器手里那份没变，relay 回 304。
      if (known.includes(meta.etag)) { reply({ ...meta, notModified: true }); return; }
      const s: OpenStream = { handle, size: stat.size, timer: null };
      streams.set(id, s);
      owner = s;
      handle = undefined;
      touch(id, s);
      const offset = Number.isInteger(msg.offset) && (msg.offset as number) >= 0 ? (msg.offset as number) : 0;
      // 顺手带上第一块：小文件一个来回就够了（多数看板资源都在 256KB 以内）
      if (msg.preload && offset < stat.size) {
        const first = await readChunk(s, offset, CHUNK_BYTES);
        if (streams.get(id) === s) reply({ ...meta, offset, ...first });
      } else {
        reply({ ...meta, offset, eof: offset >= stat.size });
      }
    } catch (e) {
      if (streams.get(id) === owner) {
        await closeStream(id);
        reply(errorFields(e));
      }
    } finally {
      if (streams.get(id) === request) streams.delete(id);
      if (handle) await handle.close();
    }
  }

  async function onPull(msg: Record<string, unknown>) {
    const id = msg.streamId;
    const { offset, length } = msg;
    if (typeof id !== 'string') return;
    const reply = (extra: object) => send({ type: 'site_chunk', streamId: id, offset, ...extra });
    const s = streams.get(id);
    try {
      if (!s || typeof s === 'symbol') throw new SiteError('not_found', '这次读取还未打开或已经结束');
      if (!Number.isInteger(offset) || (offset as number) < 0 || !Number.isInteger(length) || (length as number) <= 0) {
        throw new SiteError('bad_path', '块的位置不合法');
      }
      touch(id, s);
      reply(await readChunk(s, offset as number, length as number));
    } catch (e) {
      await closeStream(id);
      reply(errorFields(e));
    }
  }

  async function onStat(msg: Record<string, unknown>) {
    const reply = (extra: object) => send({ type: 'site_stats', requestId: msg.requestId, ...extra });
    try {
      const access = getAccess();
      const realRoot = checkRoot(msg.root, access);
      const paths = Array.isArray(msg.paths) ? msg.paths.slice(0, MAX_STAT_PATHS) : [];
      const etags: Record<string, string | null> = {};
      for (const p of paths) {
        if (typeof p !== 'string') continue;
        try {
          const found = await resolveServed(realRoot, checkRelPath(p), access);
          etags[p] = null;
          if (found === 'redirect' || found.stat.size > siteFileLimit(access).bytes) continue;
          etags[p] = etagOf(found.stat);
        } catch {
          etags[p] = null;   // 被删了 / 改成了不让看：都算「变了」
        }
      }
      reply({ etags });
    } catch (e) {
      reply(errorFields(e));
    }
  }

  return {
    handle(msg) {
      if (msg.type === 'site_root') onRoot(msg);
      else if (msg.type === 'site_open') onOpen(msg);
      else if (msg.type === 'site_pull') onPull(msg);
      else if (msg.type === 'site_close' && typeof msg.streamId === 'string') closeStream(msg.streamId);
      else if (msg.type === 'site_stat') onStat(msg);
    },
    closeAll() {
      for (const id of [...streams.keys()]) closeStream(id);
    },
    openCount: () => streams.size,
  };
}
