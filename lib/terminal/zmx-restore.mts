// daemon 启动时把丢失的 agent 建到 zmx。恢复命令是新会话的启动命令，
// 因此即使 daemon 在建好 socket 后退出，也不会留下一个等着 daemon 再送命令的空 shell。
import { setImmediate } from 'node:timers/promises';
import bindingsModule from '../agent-bindings.js';
import agentRestore from '../agent-restore.js';
import protocol from '../messaging/protocol.js';
import * as terminal from './index.mts';
import { recoveryCwd } from './conversation-record.mts';
import type { Agent } from './conversation-record.mts';

export interface BindingEntry {
  agent?: string;
  conversationId?: string;
  cwd?: string;
  tmuxPane?: string;
  workerLaunchId?: string;
  seenAt?: number;
  endedAt?: number;
  migratedTo?: { machineId: string; migrationId: string };
  zmxGoneAt?: number;
  zmxGoneBoot?: string;
}

interface RecoveryItem {
  name: string;
  real?: string;
  agent: string;
  conversationId: string;
  action: 'recreate' | 'skip';
  reason?: string;
}

interface RecoveryInput {
  bindings: Record<string, BindingEntry>;
  alive: ReadonlySet<string>;
  bootId: string;
  sessionExists: (name: string) => boolean;
}

const ALIVE = '会话还在';
const { AGENTS, RESTORABLE_AGENTS, NOT_RESTORABLE_REASON, ZMX_PANE_PREFIX, isValidConversationId, isZmxEntry } = bindingsModule;

export function planRecovery({ bindings, alive, bootId, sessionExists }: RecoveryInput): RecoveryItem[] {
  const plan: RecoveryItem[] = [];
  const entries = Object.entries(bindings).sort((a, b) => (b[1].seenAt || 0) - (a[1].seenAt || 0));
  for (const [name, entry] of entries) {
    const real = isZmxEntry(entry) ? String(entry.tmuxPane).slice(ZMX_PANE_PREFIX.length) : undefined;
    const item: RecoveryItem = { name, real, agent: entry.agent || '', conversationId: entry.conversationId || '', action: 'skip' };
    plan.push(item);
    if (real && alive.has(real)) item.reason = ALIVE;
    else if (!AGENTS.has(item.agent) || !isValidConversationId(item.conversationId)) item.reason = '台账条目不完整';
    else if (!RESTORABLE_AGENTS.has(item.agent)) item.reason = NOT_RESTORABLE_REASON;
    else if (entry.endedAt) item.reason = 'agent 已被人主动退出（SessionEnd），不恢复';
    else if (entry.migratedTo) item.reason = `对话已迁移到 ${entry.migratedTo.machineId}，不恢复`;
    else if (entry.zmxGoneAt && entry.zmxGoneBoot === bootId) item.reason = '会话是这次开机里结束的（daemon 看着它没了：用户关掉的），不恢复';
    else if (sessionExists(name)) item.reason = '已经有同名会话';
    else item.action = 'recreate';
  }
  return plan;
}

type Ledger = ReturnType<typeof bindingsModule.createBindingLedger>;
type Logger = (line: string) => void;

async function reportClaudeRecovery(target: terminal.zmx.ZmxEntry, conversationId: string, log: Logger, existing = false) {
  const problem = await agentRestore.claudeRestoreProblem(terminal.zmx.paneIdOf(target.real), target.pid, conversationId, existing);
  if (problem) log(`[${problem.code}] ${target.name}（claude ${conversationId}）：${problem.reason}`);
  return !problem;
}

async function recoverySessions(log: Logger) {
  try {
    const zmx = await terminal.zmx.list({ requireAll: true });
    const names = zmx.map(session => session.name);
    return { zmx, ids: new Set(names.map(protocol.tmuxNameToSessionId)) };
  } catch (error) {
    log(`[HARE_RECOVERY_SESSIONS] 无法核实在场会话，已停止本轮恢复 / Cannot enumerate live sessions: ${(error as Error).message}`);
    return null;
  }
}

export async function recreateLostSessions(ledger: Ledger, templates: Record<string, string>, log: Logger, onLockBusy: () => void): Promise<void> {
  if (!Object.keys(ledger.all()).length) return;
  let release = await agentRestore.acquireRestoreLock();
  if (!release) {
    log('另一个 agents restore 正在运行，daemon 先上线，锁释放后继续恢复 / Agent recovery is waiting for an active restore');
    onLockBusy();
    release = (await agentRestore.acquireRestoreLock(Infinity))!;
  }
  try {
    const sessions = await recoverySessions(log);
    if (!sessions) return;
    const existing = sessions.zmx;
    const alive = new Set(existing.map(entry => entry.real));
    const bootId = await terminal.currentBootId();
    ledger.reconcileZmx(alive, { bootId });
    // A previous startup may have created the socket before it could inspect Claude.
    // Report a still-visible trust prompt without starting the conversation a second time.
    for (const target of existing) {
      const entry = ledger.get(target.name);
      if (target.recoveryId && entry?.agent === 'claude' && !entry.endedAt && !entry.migratedTo &&
          entry.conversationId === target.recoveryId && entry.tmuxPane === terminal.zmx.paneIdOf(target.real)) {
        try {
          await reportClaudeRecovery(target, target.recoveryId, log, true);
        } catch (error) {
          log(`zmx 会话的重启恢复：检查 ${target.name} 失败：${(error as Error).message}`);
        }
      }
    }
    const bindings: Record<string, BindingEntry> = ledger.all();
    const plan = planRecovery({
      bindings, alive, bootId,
      sessionExists: name => sessions.ids.has(protocol.tmuxNameToSessionId(name)),
    });
    const restored = new Set<string>();
    for (const item of plan) {
      // Missing transcripts and SQLite lookups finish synchronously. Let relay I/O run between bindings.
      await setImmediate();
      if (restored.has(item.conversationId)) item.reason = '这次启动已恢复同一对话';
      if (item.reason) {
        if (item.reason !== ALIVE) log(`zmx 会话的重启恢复：跳过 ${item.name}（${item.agent} ${item.conversationId}）：${item.reason}`);
        continue;
      }
      let cwd: string;
      try {
        cwd = await recoveryCwd(item.agent as Agent, item.conversationId);
      } catch (error) {
        log(`[HARE_RECOVERY_CWD] 跳过 ${item.name}（${item.agent} ${item.conversationId}）：无法读取对话工作目录 / Cannot recover the session working directory: ${(error as Error).message}`);
        continue;
      }
      let inUse: string | undefined;
      try {
        const running = await agentRestore.liveConversations(new Set([item.conversationId]));
        inUse = running.get(item.conversationId)?.reason;
      } catch (error) {
        log(`[HARE_RECOVERY_PROCESSES] 无法核实运行中的对话，已停止本轮恢复 / Cannot inspect live conversations: ${(error as Error).message}`);
        return;
      }
      // While the daemon is online, stop, rename and hook events can change this binding during the filesystem checks.
      const binding = ledger.get(item.name);
      if (!binding || binding !== bindings[item.name] || binding.endedAt || binding.migratedTo ||
          (binding.zmxGoneAt && binding.zmxGoneBoot === bootId)) continue;
      ledger.setRecoveryCwd(item.name, cwd);
      if (inUse) {
        log(`zmx 会话的重启恢复：跳过 ${item.name}（${item.agent} ${item.conversationId}）：${inUse}`);
        continue;
      }
      const current = await recoverySessions(log);
      if (!current) return;
      if (current.ids.has(protocol.tmuxNameToSessionId(item.name))) {
        log(`zmx 会话的重启恢复：跳过 ${item.name}：已经有同名会话`);
        continue;
      }
      try {
        const command = agentRestore.buildResumeCommand({ ...item, cwd }, templates);
        const made = await terminal.createShellSession(item.name, {
          cwd, tool: item.agent, real: item.real, recoveryId: item.conversationId, workerLaunchId: binding.workerLaunchId,
          argv: [process.env.SHELL || '/bin/sh', '-lic', command + '\nexec "$SHELL" -l'],
        });
        if (!made.ok) {
          log(`zmx 会话的重启恢复：建 ${item.name} 失败：${made.error}`);
          continue;
        }
        const created = terminal.zmx.findByName(item.name, await terminal.zmx.list());
        if (created?.recoveryId !== item.conversationId) {
          log(`zmx 会话的重启恢复：建 ${item.name} 后校验失败：Lost recovery receipt for ${item.name}`);
          continue;
        }
        restored.add(item.conversationId);
        if (item.agent === 'claude' && !await reportClaudeRecovery(created, item.conversationId, log)) continue;
        log(`zmx 会话的重启恢复：已建回 ${item.name}（${cwd}），启动 ${item.agent} 恢复对话 ${item.conversationId}`);
      } catch (error) {
        log(`zmx 会话的重启恢复：恢复 ${item.name} 失败：${(error as Error).message}`);
      }
    }
  } finally {
    release();
  }
}
