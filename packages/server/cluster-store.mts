// packages/server/cluster-store.mts
// 多入口 relay（docs/multi-relay.md 第 3 节）：选主状态怎么落盘。三个文件都在数据目录里，每台各自的，不同步：
//   - cluster-state.json：届数、数据的来历、接任失败的记号。丢了它，这台独自写的数据会输给任何一份有来历的，
//     所以只在内容变了才写，先 fsync 再改名；
//   - cluster-state.last.json：上一次写的那一份。cluster-state.json 读不了、不见了才用它。
//     旧版写的只有届数的 cluster-state.json 是读得了的，不会退回到它；
//   - cluster-clock.json：当主时每秒记的时钟。丢了只是认不出自己刚停过，不 fsync。
import fs from 'node:fs';
import path from 'node:path';
import type { ClusterState } from './cluster-state.mts';
import { parseState } from './cluster-state.mts';

export const STATE_FILE = 'cluster-state.json';
export const LAST_STATE_FILE = 'cluster-state.last.json';
export const CLOCK_FILE = 'cluster-clock.json';

type Loaded = { raw: Record<string, unknown> } | { missing: true } | { broken: string };

export class StateStore {
  readonly #dir: string;
  readonly #log: (line: string) => void;
  /** 盘上 cluster-state.json 的内容；读不了或没有时是 null */
  #written: string | null = null;
  #error: string | null = null;

  constructor(dir: string, log: (line: string) => void) {
    this.#dir = dir;
    this.#log = log;
  }

  #path(name: string): string { return path.join(this.#dir, name); }

  #read(name: string): Loaded {
    let text: string;
    try {
      text = fs.readFileSync(this.#path(name), 'utf8');
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { missing: true } : { broken: (error as Error).message };
    }
    try {
      const raw = JSON.parse(text);
      if (Number.isSafeInteger(raw?.term) && raw.term >= 0) return { raw };
    } catch { /* 空的、写到一半的 */ }
    return { broken: `${text.length} 字节，不是完整的状态` };
  }

  load(self: string): ClusterState {
    const main = this.#read(STATE_FILE);
    let clock: unknown;
    try { clock = JSON.parse(fs.readFileSync(this.#path(CLOCK_FILE), 'utf8')); } catch { /* 没当过主，或正好没写完 */ }
    if ('raw' in main) {
      this.#written = JSON.stringify(main.raw);
      return parseState({ ...main.raw, led: clock }, self);
    }
    const last = this.#read(LAST_STATE_FILE);
    if ('missing' in main && 'missing' in last) return parseState(null, self);
    const why = 'missing' in main ? '不见了' : `读不了（${main.broken}）`;
    if (!('raw' in last)) {
      this.#log(`${STATE_FILE} ${why}，也没有能用的上一份：不知道本机的数据是谁写的、有多新，别的节点有来历就以它们的为准`);
      return parseState(null, self);
    }
    this.#log(`${STATE_FILE} ${why}：用上一份 ${LAST_STATE_FILE}`);
    return parseState({ ...last.raw, led: clock }, self);
  }

  #replace(name: string, text: string, durable: boolean): void {
    const tmp = `${this.#path(name)}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${text}\n`, { mode: 0o600, flush: durable });
    // 上一份只留读得了的
    if (name === STATE_FILE && this.#written !== null) {
      fs.renameSync(this.#path(STATE_FILE), this.#path(LAST_STATE_FILE));
      this.#written = null;
    }
    fs.renameSync(tmp, this.#path(name));
  }

  /** 返回 cluster-state.json 写成了没有（没变不用写也算）。写不了只记一次原因。 */
  save({ led, ...state }: ClusterState): boolean {
    const text = JSON.stringify(state);
    try {
      if (text !== this.#written) {
        this.#replace(STATE_FILE, text, true);
        this.#written = text;
        if (this.#error) this.#log(`${STATE_FILE} 又能写了`);
        this.#error = null;
      }
    } catch (error) {
      const message = (error as Error).message;
      if (message !== this.#error) this.#log(`写不了 ${STATE_FILE}：${message}`);
      this.#error = message;
      return false;
    }
    try { if (led) this.#replace(CLOCK_FILE, JSON.stringify(led), false); } catch { /* 盘满：上面的下一次写会报 */ }
    return true;
  }
}
