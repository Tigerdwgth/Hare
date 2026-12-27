// lib/project-docs-list.mts
// 项目文档清单（docs/project-docs.md 第 5、6 节）在 daemon 这一侧的两件省事的事：
//   - 没变就不重发：面板每 10 秒问一次清单，回执带上清单的哈希；下次请求带着它（knownHash）来，清单没变只回 { unchanged, hash }。
//   - 合并扫描：同一个项目根的清单留 LIST_CACHE_MS，几个观众（几个标签页、几个人）同时在看时只扫一次目录、只起一次 git status。
//     几万个文件的目录扫一遍要一两秒，就留得更久：扫描最多占 1/COST_SHARE 的时间。
// 扫描本身（哪些文件算文档、git 状态）在 project-docs.js。
import crypto from 'node:crypto';
import projectDocs from './project-docs.js';

/** 同一个项目根的清单留多久（比面板的 10 秒轮询短：一个人在看时每次都是新扫的，几个人在看时合并成一次）。 */
export const LIST_CACHE_MS = 5_000;
const COST_SHARE = 20;

export type Listing = Awaited<ReturnType<typeof projectDocs.listProjectDocs>>;
export type ListReply = (Listing & { hash: string }) | { unchanged: true; hash: string };

interface ListRequest {
  root: string;
  git: boolean;
  access: Record<string, unknown>;
  /** 浏览器上次拿到的清单的 hash；和这次的一样只回 unchanged。 */
  knownHash?: string;
}

interface Entry { until: number; result: Promise<{ listing: Listing; hash: string }> }

export class ProjectDocsLister {
  readonly #ttlMs: number;
  readonly #now: () => number;
  /** 项目根 + 访问规则 → 这一份清单（进行中的也在这里，后来的请求等同一次扫描） */
  readonly #cache = new Map<string, Entry>();

  constructor({ ttlMs = LIST_CACHE_MS, now = Date.now }: { ttlMs?: number; now?: () => number } = {}) {
    this.#ttlMs = ttlMs;
    this.#now = now;
  }

  async list({ root, git, access, knownHash }: ListRequest): Promise<ListReply> {
    const now = this.#now();
    for (const [key, e] of this.#cache) if (now >= e.until) this.#cache.delete(key);
    const key = `${root}\0${JSON.stringify(access)}`;
    let entry = this.#cache.get(key);
    if (!entry) {
      const result = projectDocs.listProjectDocs({ root, git, access }).then((listing) => {
        const done = this.#now();
        created.until = Math.max(created.until, done + (done - now) * COST_SHARE);
        return { listing, hash: hashOf(listing) };
      });
      const created: Entry = { until: now + this.#ttlMs, result };
      entry = created;
      this.#cache.set(key, created);
      // 失败的不留：下一个请求重新扫
      result.catch(() => { if (this.#cache.get(key) === created) this.#cache.delete(key); });
    }
    const { listing, hash } = await entry.result;
    return knownHash === hash ? { unchanged: true, hash } : { ...listing, hash };
  }
}

function hashOf(listing: Listing): string {
  return crypto.createHash('sha256').update(JSON.stringify(listing)).digest('hex');
}
