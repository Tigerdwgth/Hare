// lib/terminal/identity.mts
// 「这个进程在哪个 zmx 会话里」：hooks/status.js（状态灯）与 lib/messaging/identity.js（命令行 / MCP 服务）共用。
// tmux 那一侧的判定仍在原处（$TMUX_PANE → display-message，或沿父进程链找 pane_pid），这里只回答 zmx 的部分，
// 以及两者同时成立时听谁的。
//
// 依据有两个：
//   1. 进程祖先。`zmx list` 给每个会话首进程的 pid，调用方的祖先链上碰到它，就在那个会话里。最可靠。
//   2. 环境变量。zmx 给会话里的进程设 ZMX_SESSION（zmx 会话名）；会话里的进程还继承着建会话时的 ZMX_DIR。
//      只认 ZMX_DIR 指向 Hare 的 socket 目录的（别的目录里的 zmx 会话不归 Hare 管，daemon 也看不见）。
//
// 两种会话会互相嵌套，而环境变量是一路继承的，光看它分不清里外：
//   - 在 zmx 会话里第一次起 tmux：tmux server 把 ZMX_SESSION 带进之后**所有**窗格的环境；
//   - 在 tmux 窗格里 `hare zmx attach` 建 zmx 会话：会话里留着那个窗格的 TMUX / TMUX_PANE。
// 所以两边都有时按祖先链判：谁离调用方近算谁。祖先链上两个都碰不到（进程脱离了进程树）才退回环境变量。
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
  /** tmux 窗格初始进程的 pid（调用方可能在其中某个窗格里）。 */
  tmuxPanePids?: readonly number[];
}

function sameDir(a: string, b: string): boolean {
  const real = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

const found = (entry: zmx.ZmxEntry): SessionIdentity => ({ pane: zmx.paneIdOf(entry.real), tmuxSession: entry.name });

/** 这个进程在哪个 Hare 管的 zmx 会话里；不在返回 null。 */
export function zmxSessionOfProcess({ env, ancestors = [], tmuxPanePids = [] }: ProcessContext): SessionIdentity | null {
  if (!zx.socketDirOrNull()) return null;
  const entries = zmx.list();
  if (!entries.length) return null;
  const roots = new Map(entries.map((e) => [e.pid, e]));
  const panes = new Set(tmuxPanePids);
  for (const pid of ancestors) {
    if (panes.has(pid)) return null;   // 更近的是 tmux 窗格
    const root = roots.get(pid);
    if (root) return found(root);
  }
  if (!env.ZMX_SESSION || !env.ZMX_DIR || !sameDir(env.ZMX_DIR, zx.socketDir())) return null;
  const entry = zmx.findByReal(env.ZMX_SESSION, entries);
  return entry ? found(entry) : null;
}
