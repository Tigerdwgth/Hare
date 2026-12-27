// lib/hook-state-store.mts
// 会话的 hook 状态（running / idle / waiting、agent 所在窗格、哪家 agent）落盘，daemon 重启后读回来。
//
// 为什么要落盘：这份状态只由 hook 事件更新，从前只在 daemon 内存里。daemon 一重启（升级、托管拉起），所有空闲着的 agent
// 会话都变成「没收到过 hook」（phase unknown）——会话间消息与看板派活的投递门控只在 phase 为 idle 时才投，
// 于是发给它们的消息一直排队（no_hook），直到有人去那个会话里说一句话。空闲的 agent 不会自己再发 hook 事件。
//
// 读回来的状态会不会过期：daemon 不在的这段时间里 hook 照常把事件写进 IPC 目录，daemon 起来后先读这份文件、再把积压的事件
// 逐个消费（事件带发生时刻，比文件里的新就覆盖），所以读回来的只是「最后一次事件之后」的状态，和不重启时内存里的一样。
// 会话已经不在了的条目在读的时候丢掉（同名的新会话不能继承旧会话的状态）。
import fs from 'node:fs';
import atomic from './atomic-file.js';
import * as zmx from './terminal/zmx-backend.mts';
import { currentBootId, sessionEntries } from './terminal/index.mts';

export interface HookState {
  state: 'running' | 'done';
  phase: string;
  /** 最后一次 hook 事件发生的时刻（ms）。 */
  ts: number;
  statusHook?: { hookEvent: string; notificationType?: string; timestamp: number };
  /** 会话名（zmx 会话的 Hare 名）；不在终端会话里的 agent 没有。 */
  tmux?: string;
  /** agent 所在窗格。 */
  pane?: string;
  agent?: string;
  /** Claude 的对话记录文件；被 Esc 打断只能从这里看出来。 */
  transcript?: string;
  instance?: string;
}

const VERSION = 2;
const SAVE_DELAY_MS = 500;

function validState(value: unknown): value is HookState {
  const s = value as Partial<HookState> | null;
  return !!s && (s.state === 'running' || s.state === 'done') && typeof s.phase === 'string'
    && Number.isFinite(s.ts) && typeof s.tmux === 'string' && typeof s.instance === 'string';
}

/** Stable across a rename, different when the backend recreates the session. */
const instanceOf = (bootId: string, { pid, createdMs }: Pick<zmx.ZmxEntry, 'pid' | 'createdMs'>): string => `zmx:${bootId}:${pid}:${createdMs}`;

/**
 * 读回上次落盘的状态。只留会话还在的条目（identify 给出会话现在的实例，没有这个会话就不给）；不在终端会话里的（没有 tmux 字段）
 * 不落盘也不读回 —— 它们的 running 靠保活超时作废。
 * 文件不存在、读不出来（磁盘满时写坏、版本不认识）都当成没有：这是一份可以从后续事件重建的缓存。
 */
export function loadHookStates(file: string, identify: (name: string, pane?: string) => string | undefined): Map<string, HookState> {
  const out = new Map<string, HookState>();
  let parsed: { version?: number; states?: Record<string, unknown> };
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') console.error(`[hook-states] ${file} 读不出来，按没有处理: ${(e as Error).message}`);
    return out;
  }
  if (parsed?.version !== VERSION || !parsed.states || typeof parsed.states !== 'object') return out;
  const alive = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(parsed.states)) {
    if (!validState(value)) continue;
    const name = value.tmux as string;
    const lookup = JSON.stringify([name, value.pane]);
    if (!alive.has(lookup)) alive.set(lookup, identify(name, value.pane));
    if (alive.get(lookup) === value.instance) out.set(key, value);
  }
  return out;
}

export interface HookStateSaver {
  /** 状态变了：稍后落盘（短时间内的多次变化合成一次写）。 */
  schedule(): void;
  /** 立刻把还没写的落盘（daemon 退出前）。 */
  flush(): void;
}

/** 把 read() 给出的当前状态原子地写进 file（0600）。 */
export function createHookStateSaver(file: string, read: () => Map<string, HookState>, { delayMs = SAVE_DELAY_MS }: { delayMs?: number } = {}): HookStateSaver {
  let timer: NodeJS.Timeout | null = null;
  const write = (): void => {
    timer = null;
    const states: Record<string, HookState> = {};
    for (const [key, value] of read()) {
      if (value.tmux) states[key] = value;
    }
    try {
      atomic.writeFileAtomic(file, JSON.stringify({ version: VERSION, states }), { mode: 0o600 });
    } catch (e) {
      // 写不了（盘满）只是下次重启读不回来，不能带走 daemon
      console.error(`[hook-states] 写 ${file} 失败: ${(e as Error).message}`);
    }
  };
  return {
    schedule() {
      if (timer) return;
      timer = setTimeout(write, delayMs);
      timer.unref();
    },
    flush() {
      if (!timer) return;
      clearTimeout(timer);
      write();
    },
  };
}

export interface HookStateStore extends HookStateSaver {
  states: Map<string, HookState>;
  /** hook 报来的会话是哪一个实例。 */
  instanceOf(session: Pick<zmx.ZmxEntry, 'pid' | 'createdMs'>): string;
}

/** daemon 启动时打开。查不到现有会话时从空的开始：下一次 hook 事件会把状态报上来，不能因此起不来。 */
export async function openHookStates(file: string): Promise<HookStateStore> {
  const bootId = await currentBootId();
  const entries = await sessionEntries().catch((e: Error) => {
    console.error(`[hook-states] 查不到现有会话，上次的状态不沿用: ${e.message}`);
    return [];
  });
  const states = loadHookStates(file, (name, pane) => {
    const entry = zmx.isPane(pane) ? zmx.findByReal(zmx.realOfPane(pane), entries) : undefined;
    return entry?.name === name ? instanceOf(bootId, entry) : undefined;
  });
  return { states, instanceOf: (session) => instanceOf(bootId, session), ...createHookStateSaver(file, () => states) };
}
