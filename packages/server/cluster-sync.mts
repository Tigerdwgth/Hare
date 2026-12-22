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

/** relay 的数据文件（与 users.db 同目录）。jwt-secret 是虚拟的：内容是主当前用的密钥（可能来自环境变量）。 */
export const SYNCED_FILES: readonly string[] = [
  'users.db', 'jwt-secret', 'tasks.jsonl', 'migrations.jsonl', 'project-folders.json', 'session-shows.json',
  'doc-annotations.json', 'spawned-workers.json', 'account-quota.json', 'session-status.json',
  // 加入集群的开发机名单（cluster-members.mts）：每台并进自己的节点表
  'cluster-members.json',
];
/** 数据目录里每台 relay 各自的文件：不同步。 */
export const LOCAL_FILES: readonly string[] = ['cluster.json', 'cluster-state.json', 'traffic.jsonl'];

export interface ManifestEntry { name: string; size: number; sha256: string }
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
      if (h) files.push({ name, size: h.size, sha256: h.sha256 });
    }
    return { term, files, hash: sha(Buffer.from(JSON.stringify({ term, files }))) };
  }

  /** 文件内容（gzip）。不在白名单或已经不存在返回 null。 */
  read(name: string): { body: Buffer; sha256: string } | null {
    if (!SYNCED_FILES.includes(name)) return null;
    let raw: Buffer;
    if (name === 'jwt-secret') raw = Buffer.from(this.#jwtSecret());
    else {
      try { raw = fs.readFileSync(path.join(this.#dir, name)); } catch { return null; }
    }
    return { body: zlib.gzipSync(raw), sha256: sha(raw) };
  }
}

/** 原子替换（先写临时文件再改名），权限 0600：数据文件里有账号与密钥。 */
function writeAtomic(file: string, data: Buffer): void {
  const tmp = `${file}.cluster-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export type FetchFile = (name: string) => Promise<{ body: Buffer; sha256: string }>;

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
      if (this.#hasher.hash(file)?.sha256 === entry.sha256) continue;
      const got = await fetchFile(entry.name);
      const raw = zlib.gunzipSync(got.body);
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

/** 让位前把本地数据文件留一份（网络隔开期间自己当主写下的东西，接下来会被新主的数据覆盖）。 */
export function backupDataFiles(dataDir: string, now = new Date()): string | null {
  const present = SYNCED_FILES.filter((n) => n !== 'jwt-secret' && fs.existsSync(path.join(dataDir, n)));
  if (!present.length) return null;
  const dest = path.join(dataDir, 'cluster-backup', now.toISOString().replace(/[:.]/g, '-'));
  fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const name of present) fs.copyFileSync(path.join(dataDir, name), path.join(dest, name));
  return dest;
}
