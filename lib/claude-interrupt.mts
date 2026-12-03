// lib/claude-interrupt.mts
// Claude Code 被 Esc 打断时不触发任何 hook（Codex 有 Interrupt），只在对话记录里写一条固定格式的 user 记录。
// daemon 的状态轮询用它认出「被打断、停在空输入框」的会话（lib/ws-client.js 的 _detectInterrupt）。
//
// 真机核对过（Claude Code 2.1.335）：
//   - 工具执行中、输出途中按 Esc，或在权限确认框上按 Esc：写打断记录，输入框是空的；
//   - 刚发出、模型还没输出就按 Esc：不写打断记录，原话退回输入框 —— 这里因此认不出来，消息不会和那句话拼在一起；
//   - 打断时还有排队的话：打断记录后面紧跟那句话，会话接着跑。
import fs from 'node:fs/promises';
import type { HookState } from './hook-state-store.mts';

const TAIL_BYTES = 64 * 1024;
const INTERRUPTS = new Set(['[Request interrupted by user]', '[Request interrupted by user for tool use]']);

interface TranscriptRecord {
  type?: string;
  timestamp?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  message?: { content?: string | { type: string; text?: string }[] };
}

/** 主对话的最后一条 user / assistant 记录是打断时，返回打断的时刻（ms）；否则 null。 */
export function interruptIn(tail: string): number | null {
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let record: TranscriptRecord;
    // 最前一行可能从中间截断，最后一行可能还没写完
    try { record = JSON.parse(lines[i]); } catch { continue; }
    if ((record.type !== 'user' && record.type !== 'assistant') || record.isSidechain || record.isMeta) continue;
    const content = record.message?.content;
    // 人打的字存成字符串，打断记录的 content 是数组：有人把这句话原样发出去也不会认错
    const interrupted = record.type === 'user' && Array.isArray(content) && INTERRUPTS.has(content[0]?.text ?? '');
    return interrupted ? Date.parse(record.timestamp!) : null;
  }
  return null;
}

const seen = new WeakMap<HookState, { mtimeMs: number; size: number; at: number | null }>();

/** 同 interruptIn，读 hook.transcript 的尾部；同一个状态下文件没变时只 stat 一次。 */
export async function lastInterrupt(hook: HookState): Promise<number | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(hook.transcript!, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;   // 新对话要到第一次输出时才建文件
    throw error;
  }
  try {
    const { mtimeMs, size } = await handle.stat();
    const hit = seen.get(hook);
    if (hit?.mtimeMs === mtimeMs && hit.size === size) return hit.at;
    const length = Math.min(size, TAIL_BYTES);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(length), 0, length, size - length);
    const at = interruptIn(buffer.toString('utf8', 0, bytesRead));
    seen.set(hook, { mtimeMs, size, at });
    return at;
  } finally {
    await handle.close();
  }
}
