// Resolve hook, CLI and MCP processes to sessions in the daemon’s private zmx directory.
import fs from 'node:fs';
import path from 'node:path';
import * as zmx from './zmx-backend.mts';
import * as zx from './zmx-exec.mts';

/** 调用方所在的会话。字段名沿用 tmux 时代的：hook 事件、消息的调用方身份里就叫这两个名字。 */
export interface SessionIdentity {
  /** 窗格 id：`zmx:<zmx 会话名>`。 */
  pane: string;
  /** Hare 会话名（改过名就是标签 hare.name 里的那个）。 */
  tmuxSession: string;
}

export interface ProcessContext {
  env: NodeJS.ProcessEnv;
  /** 调用方的祖先链（从近到远，含自己）；不给就只看环境变量。 */
  ancestors?: readonly number[];
}

function sameDir(a: string, b: string): boolean {
  const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

const found = (entry: zmx.ZmxEntry): SessionIdentity => ({ pane: zmx.paneIdOf(entry.real), tmuxSession: entry.name });

/** 这个进程在哪个 Hare 管的 zmx 会话里；不在返回 null。 */
export function zmxSessionOfProcess({ env, ancestors = [] }: ProcessContext): SessionIdentity | null {
  if (!zx.socketDirOrNull()) return null;
  const entries = zmx.list();
  if (!entries.length) return null;
  const roots = new Map(entries.map((e) => [e.pid, e]));
  for (const pid of ancestors) {
    const root = roots.get(pid);
    if (root) return found(root);
  }
  if (env.TMUX || !env.ZMX_SESSION || !env.ZMX_DIR || !sameDir(env.ZMX_DIR, zx.socketDir())) return null;
  const entry = zmx.findByReal(env.ZMX_SESSION, entries);
  return entry ? found(entry) : null;
}
