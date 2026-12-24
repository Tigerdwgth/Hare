// packages/server/cluster-sync.mts
// 多入口 relay（docs/multi-relay.md 第 4 节）：主把数据目录里的数据文件同步给其他节点。
//
// 只有主写数据，所以同步是单向的整文件复制：跟随者每轮取一次主的清单（文件名、大小、sha256），
// 和本地不一样的文件整份取回、原子替换；主那边没有了的文件本地也删掉。跟随者自己不载入这些文件，
// 接任时才由正常的启动流程读进来。
//
// 同步哪些文件是白名单（SYNCED_FILES）：数据目录可能就是代码目录（旧部署 DB_PATH 默认在 packages/server/ 下），
// 不能按扩展名全拿。relay 新增数据文件时必须加进来，tests/cluster-e2e.test.mts 会核对主的数据目录里没有漏掉的。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { CLOCK_FILE, LAST_STATE_FILE, STATE_FILE } from './cluster-store.mts';

/** relay 的数据文件（与 users.db 同目录）。jwt-secret 是虚拟的：内容是主当前用的密钥（可能来自环境变量）。 */
export const SYNCED_FILES: readonly string[] = [
  'users.db', 'jwt-secret', 'tasks.jsonl', 'migrations.jsonl', 'project-folders.json', 'session-shows.json',
  'doc-annotations.json', 'spawned-workers.json', 'account-quota.json', 'session-status.json',
  // 加入集群的开发机名单（cluster-members.mts）：每台并进自己的节点表
  'cluster-members.json',
];
/**
 * 只追加的日志（append-log.js）：平时只在末尾加行，压实或截掉残行时才整份重写。跟随者带上本地的大小与哈希来取，
 * 主那边的前 size 字节和它一样时只回新增的部分（见 LeaderFiles.read），否则回整份。
 */
export const APPEND_ONLY_FILES: readonly string[] = ['tasks.jsonl', 'migrations.jsonl'];
/** 数据目录里每台 relay 各自的文件：不同步。 */
export const LOCAL_FILES: readonly string[] = ['cluster.json', STATE_FILE, LAST_STATE_FILE, CLOCK_FILE, 'traffic.jsonl'];

export interface ManifestEntry { name: string; size: number; sha256: string; appendOnly?: true }
/** hash：term + files 的哈希。主在 /api/cluster/status 里也报它，跟随者看它没变就不取清单（旧主没有这个字段）。 */
export interface Manifest { term: number; files: ManifestEntry[]; hash?: string }

interface Cached { size: number; mtimeMs: number; sha256: string }

/** 按（大小, 修改时间）缓存哈希：文件没变就不重算。 */
export class FileHasher {
  #cache = new Map<string, Cached>();

  hash(file: string): Cached | null {
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { this.#cache.delete(file); return null; }
    if (!st.isFile()) return null;
    const hit = this.#cache.get(file);
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit;
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const entry = { size: st.size, mtimeMs: st.mtimeMs, sha256 };
    this.#cache.set(file, entry);
    return entry;
  }
}

function sha(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** 主这边：清单与文件内容。jwtSecret 是主当前用的密钥（auth.js 的 jwtSecret()）。 */
export class LeaderFiles {
  readonly #dir: string;
  readonly #jwtSecret: () => string;
  readonly #hasher = new FileHasher();
  /** 文件名 → 最新一份整份内容的压缩结果 */
  readonly #gzip = new Map<string, { body: Buffer; sha256: string }>();
  /** 文件名 → 最新一份增量（整份哈希 @ 起点）的压缩结果：几台跟随者同一轮取的增量通常是同一段 */
  readonly #tails = new Map<string, { key: string; body: Buffer }>();

  constructor(dataDir: string, jwtSecret: () => string) {
    this.#dir = dataDir;
    this.#jwtSecret = jwtSecret;
  }

  /** 每个文件的哈希按（大小, 修改时间）缓存（FileHasher），文件没变时这里只有 stat。 */
  manifest(term: number): Manifest {
    const files: ManifestEntry[] = [];
    for (const name of SYNCED_FILES) {
      if (name === 'jwt-secret') {
        const buf = Buffer.from(this.#jwtSecret());
        files.push({ name, size: buf.length, sha256: sha(buf) });
        continue;
      }
      const h = this.#hasher.hash(path.join(this.#dir, name));
      if (h) files.push({ name, size: h.size, sha256: h.sha256, ...(APPEND_ONLY_FILES.includes(name) && { appendOnly: true as const }) });
    }
    return { term, files, hash: sha(Buffer.from(JSON.stringify({ term, files }))) };
  }

  /**
   * 文件内容（gzip）。不在白名单或已经不存在返回 null。sha256 总是整份文件的哈希。
   * 压缩结果按文件缓存最新一份（几台跟随者取同一份内容只压一次；users.db 几百 KB 压一次要阻塞近 10 ms）。
   * since：跟随者本地已有的前缀（只对 APPEND_ONLY_FILES）。主这边前 size 字节的哈希对得上时只回后面新增的部分，
   * 并带 from = size；对不上（压实过、截过）或本地比主还长，回整份。
   */
  read(name: string, since: Since | null = null): FileBody | null {
    if (!SYNCED_FILES.includes(name)) return null;
    if (name === 'jwt-secret') {
      const raw = Buffer.from(this.#jwtSecret());
      return { body: zlib.gzipSync(raw), sha256: sha(raw) };
    }
    const file = path.join(this.#dir, name);
    if (since && APPEND_ONLY_FILES.includes(name)) {
      const raw = readOrNull(file);
      if (!raw) return null;
      const sha256 = sha(raw);
      if (since.size >= raw.length || sha(raw.subarray(0, since.size)) !== since.prefix) return this.#full(name, raw, sha256);
      const key = `${sha256}@${since.size}`;
      let tail = this.#tails.get(name);
      if (tail?.key !== key) {
        tail = { key, body: zlib.gzipSync(raw.subarray(since.size)) };
        this.#tails.set(name, tail);
      }
      return { body: tail.body, sha256, from: since.size };
    }
    // 文件没变（大小、修改时间同上次）时连读都不用读
    const cached = this.#gzip.get(name);
    if (cached && this.#hasher.hash(file)?.sha256 === cached.sha256) return { ...cached };
    const raw = readOrNull(file);
    return raw && this.#full(name, raw, sha(raw));
  }

  #full(name: string, raw: Buffer, sha256: string): FileBody {
    let hit = this.#gzip.get(name);
    if (hit?.sha256 !== sha256) {
      hit = { body: zlib.gzipSync(raw), sha256 };
      this.#gzip.set(name, hit);
    }
    return { ...hit };
  }
}

function readOrNull(file: string): Buffer | null {
  try { return fs.readFileSync(file); } catch { return null; }
}

/** 原子替换（先写临时文件再改名），权限 0600：数据文件里有账号与密钥。 */
function writeAtomic(file: string, data: Buffer): void {
  const tmp = `${file}.cluster-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 跟随者本地已有的前缀：大小与这段内容的 sha256。 */
export interface Since { size: number; prefix: string }
/** 取回的文件：body 是 gzip；from 有值时 body 只是 from 字节之后的部分（旧版主不回 from，总是整份）。 */
export interface FileBody { body: Buffer; sha256: string; from?: number }

export type FetchFile = (name: string, since?: Since) => Promise<FileBody>;

/** 跟随者这边：按主的清单把本地数据目录对齐。返回这一轮改了哪些文件。 */
export class FollowerFiles {
  readonly #dir: string;
  readonly #hasher = new FileHasher();

  constructor(dataDir: string) {
    this.#dir = dataDir;
  }

  async apply(manifest: Manifest, fetchFile: FetchFile): Promise<string[]> {
    const changed: string[] = [];
    const wanted = new Set<string>();
    for (const entry of manifest.files) {
      if (!SYNCED_FILES.includes(entry.name)) continue;
      wanted.add(entry.name);
      const file = path.join(this.#dir, entry.name);
      const local = this.#hasher.hash(file);
      if (local?.sha256 === entry.sha256) continue;
      // 只追加的日志、本地比主短：带上本地内容去取，多半只回新增的几行
      const base = entry.appendOnly && local && local.size < entry.size ? readOrNull(file) : null;
      const got = await fetchFile(entry.name, base ? { size: base.length, prefix: sha(base) } : undefined);
      const body = zlib.gunzipSync(got.body);
      if (got.from !== undefined && got.from !== base?.length) throw new Error(`${entry.name} 增量的起点不对`);
      const raw = got.from === undefined ? body : Buffer.concat([base!, body]);
      // 取清单和取文件之间主又写了一次：这一轮按取到的内容写，下一轮清单会再对齐
      if (sha(raw) !== got.sha256) throw new Error(`${entry.name} 传输中损坏`);
      writeAtomic(file, raw);
      changed.push(entry.name);
    }
    for (const name of SYNCED_FILES) {
      if (wanted.has(name)) continue;
      const file = path.join(this.#dir, name);
      if (fs.existsSync(file)) { fs.rmSync(file); changed.push(name); }
    }
    return changed;
  }
}

/**
 * 覆盖之前把本地数据文件留一份（让位，或改跟一台没有这些改动的主）：cluster-backup/<时间>/。
 * 先攒在 .partial 里，齐了才改名：中途失败（磁盘满、文件读不了）不留半份，再试多少次都不占地方。
 * 错误信息里不带目标路径，同一个原因每次都一样（cluster.mts 靠这个不重复记日志）。
 */
export function backupDataFiles(dataDir: string, now = new Date()): string | null {
  const present = SYNCED_FILES.filter((n) => n !== 'jwt-secret' && fs.existsSync(path.join(dataDir, n)));
  if (!present.length) return null;
  const root = path.join(dataDir, 'cluster-backup');
  const partial = path.join(root, '.partial');
  let step = '建目录';
  try {
    fs.rmSync(partial, { recursive: true, force: true });
    fs.mkdirSync(partial, { recursive: true, mode: 0o700 });
    for (const name of present) { step = name; fs.copyFileSync(path.join(dataDir, name), path.join(partial, name)); }
    step = '改名';
    const dest = path.join(root, now.toISOString().replace(/[:.]/g, '-'));
    fs.renameSync(partial, dest);
    return dest;
  } catch (error) {
    fs.rmSync(partial, { recursive: true, force: true });
    throw new Error(`备份本机数据失败（${step}）：${(error as NodeJS.ErrnoException).code}`);
  }
}
