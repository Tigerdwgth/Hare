// lib/terminal/zmx-restore.mts
// zmx 会话的重启恢复（docs/terminal-backends.md「重启恢复」）：机器 / daemon 重启后，把对话绑定台账里属于 zmx、
// 会话却已经不在了的条目，按原名字、原目录重新建一个登录 shell 会话，再用 `agents restore` 的同一套流程
// （lib/agent-restore.js：空闲 shell 才送、对话没在别处跑才送、官方 resume 命令）把原来的 agent 对话接回来。
//
// 与 tmux 那套的对应关系：
//   tmux：tmux-resurrect 在 server 启动时重建会话（只恢复 shell），它的 post-restore-all 钩子再调 `agents restore`。
//   zmx ：没有常驻 server、也没有 resurrect，会话随守护进程一起没了。由 daemon 启动时做：先建回会话（同步，
//         在连 relay、第一次扫描 / 对账之前），连上 relay 后再在后台接回对话。
//
// 哪些条目建回来（planRecovery）：
//   - 台账里的 zmx 条目（窗格 id `zmx:<zmx 会话名>`），会话不在 `zmx list` 里；
//   - agent 没被人主动退出过（SessionEnd → endedAt）、对话没迁走（migratedTo）、台账条目完整；
//   - **不是这次开机里 daemon 亲眼看着结束的**：daemon 运行中看到会话不在了会记 zmxGoneAt + zmxGoneBoot
//     （agent-bindings.js reconcileZmx），隔 10 秒再看仍不在就删掉条目（= 用户关掉的）。还没删掉、但标记是这次开机的，
//     同样当作用户关掉的；标记是上一次开机的（关机途中 zmx 守护进程先于 daemon 退出），或者根本没标记过
//     （daemon 没在跑的时候没的），才建回来。用户从 Dashboard 停掉的会话条目当场就删了（ws-client pty_kill）；
//   - 两种后端里都没有同名会话，工作目录还在。
// 建回来的会话沿用原来的 zmx 会话名（改过名的另记 hare.name），所以台账里的窗格 id 不用改、对账认得它。
// 幂等：建回来之后会话就在 `zmx list` 里，daemon 再重启不会再建；同一个名字两边查过才建，不会撞名。
import fs from 'node:fs';
import bindingsModule from '../agent-bindings.js';
import agentRestore from '../agent-restore.js';
import * as terminal from './index.mts';

/** 台账里的一条（agent-bindings.js 写的形状，只列这里用到的字段）。 */
export interface BindingEntry {
  agent?: string;
  conversationId?: string;
  cwd?: string;
  tmuxPane?: string;
  seenAt?: number;
  endedAt?: number;
  migratedTo?: { machineId: string; migrationId: string };
  zmxGoneAt?: number;
  zmxGoneBoot?: string;
}

export interface RecoveryItem {
  name: string;
  /** 原来的 zmx 会话名（窗格 id 里那个）：按它建回，台账与窗格 id 不用改。 */
  real: string;
  agent: string;
  conversationId: string;
  cwd: string;
  action: 'recreate' | 'skip';
  reason?: string;
}

export interface RecoveryInput {
  bindings: Record<string, BindingEntry>;
  /** 还活着的 zmx 会话（zmx 名）。 */
  alive: ReadonlySet<string>;
  /** 这次开机的标识。 */
  bootId: string;
  /** 两种后端里有没有这个 Hare 会话名。 */
  sessionExists: (name: string) => boolean;
  dirExists?: (dir: string) => boolean;
}

export interface Logger {
  (line: string): void;
}

const ALIVE = '会话还在';
const { AGENTS, ZMX_PANE_PREFIX, isValidConversationId, isZmxEntry, loadBindings } = bindingsModule;

/** 只读：算出每个 zmx 条目要不要建回来。新的在前（与 agents restore 一致）。 */
export function planRecovery({ bindings, alive, bootId, sessionExists, dirExists = fs.existsSync }: RecoveryInput): RecoveryItem[] {
  const plan: RecoveryItem[] = [];
  const entries = Object.entries(bindings).filter(([, e]) => isZmxEntry(e)).sort((a, b) => (b[1].seenAt || 0) - (a[1].seenAt || 0));
  for (const [name, entry] of entries) {
    const real = String(entry.tmuxPane).slice(ZMX_PANE_PREFIX.length);
    const item: RecoveryItem = { name, real, agent: entry.agent || '', conversationId: entry.conversationId || '', cwd: entry.cwd || '', action: 'skip' };
    plan.push(item);
    if (alive.has(real)) item.reason = ALIVE;
    else if (!AGENTS.has(item.agent) || !isValidConversationId(item.conversationId)) item.reason = '台账条目不完整';
    else if (entry.endedAt) item.reason = 'agent 已被人主动退出（SessionEnd），不恢复';
    else if (entry.migratedTo) item.reason = `对话已迁移到 ${entry.migratedTo.machineId}，不恢复`;
    else if (entry.zmxGoneAt && entry.zmxGoneBoot === bootId) item.reason = '会话是这次开机里结束的（daemon 看着它没了：用户关掉的），不恢复';
    else if (sessionExists(name)) item.reason = '已经有同名会话';
    else if (item.cwd && !dirExists(item.cwd)) item.reason = `工作目录不存在: ${item.cwd}`;
    else item.action = 'recreate';
  }
  return plan;
}

/**
 * daemon 启动时、连 relay 之前调：把该建回来的 zmx 会话建回来（只有登录 shell，agent 对话随后由 resumeRecovered 接回）。
 * zmx 不在用、或 `zmx list` 本身失败时什么都不做。
 * @returns 计划（action 为 recreate 的是建成了的；建失败的改成 skip 并写明原因）
 */
export async function recreateLostSessions({ bindingsFile, log }: { bindingsFile?: string; log: Logger }): Promise<RecoveryItem[]> {
  if (!terminal.zmxActive()) return [];
  const alive = terminal.zmxAliveSessions();
  if (!alive) {
    log('zmx 会话的重启恢复：zmx list 失败，这次不恢复');
    return [];
  }
  const plan = planRecovery({
    bindings: loadBindings(bindingsFile).zmxSessions as Record<string, BindingEntry>,
    alive, bootId: terminal.currentBootId(), sessionExists: terminal.hasSession,
  });
  for (const item of plan) {
    if (item.action !== 'recreate') {
      if (item.reason !== ALIVE) log(`zmx 会话的重启恢复：跳过 ${item.name}（${item.agent} ${item.conversationId}）：${item.reason}`);
      continue;
    }
    const made = await terminal.createShellSessionIn('zmx', item.name, { cwd: item.cwd || undefined, tool: item.agent, real: item.real });
    if (made.ok) {
      log(`zmx 会话的重启恢复：已建回 ${item.name}（${item.cwd || '~'}），稍后接回 ${item.agent} 对话 ${item.conversationId}`);
    } else {
      item.action = 'skip';
      item.reason = made.error;
      log(`zmx 会话的重启恢复：建 ${item.name} 失败：${made.error}`);
    }
  }
  return plan;
}

/**
 * 连上 relay 之后在后台调：往刚建回来的会话里送官方恢复命令（agents restore 的同一套判据与锁）。
 * @param lockWaitMs tmux 的恢复钩子可能同时在跑（同一把锁）：等它跑完再接，不是直接跳过
 */
export async function resumeRecovered(plan: readonly RecoveryItem[], { templates = {}, log, waitMs = 15_000, lockWaitMs = 120_000 }: {
  templates?: Record<string, string>; log: Logger; waitMs?: number; lockWaitMs?: number;
}): Promise<unknown[]> {
  const sessions = plan.filter((i) => i.action === 'recreate').map((i) => i.name);
  if (!sessions.length) return [];
  const result = await agentRestore.restoreAgents({ sessions, templates, waitMs, lockWaitMs, log: (line: string) => log(`zmx 会话的重启恢复：${line}`) });
  if (result.locked) log(`zmx 会话的重启恢复：${lockWaitMs / 1000} 秒内没等到 agents restore 的锁，${sessions.join('、')} 里的对话没有接回，可手动 hare agents restore`);
  return result.plan;
}
