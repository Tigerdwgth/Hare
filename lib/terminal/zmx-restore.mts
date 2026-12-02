// daemon 连 relay 之前把丢失的 agent 建到 zmx。恢复命令是新会话的启动命令，
// 因此即使 daemon 在建好 socket 后退出，也不会留下一个等着 daemon 再送命令的空 shell。
import fs from 'node:fs';
import bindingsModule from '../agent-bindings.js';
import agentRestore from '../agent-restore.js';
import * as terminal from './index.mts';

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

interface RecoveryItem {
  name: string;
  real?: string;
  agent: string;
  conversationId: string;
  cwd: string;
  action: 'recreate' | 'skip';
  reason?: string;
}

interface RecoveryInput {
  bindings: Record<string, BindingEntry>;
  alive: ReadonlySet<string>;
  bootId: string;
  sessionExists: (name: string, entry: BindingEntry) => boolean;
  dirExists?: (dir: string) => boolean;
}

const ALIVE = '会话还在';
const { AGENTS, ZMX_PANE_PREFIX, isValidConversationId, isZmxEntry } = bindingsModule;

export function planRecovery({ bindings, alive, bootId, sessionExists, dirExists = fs.existsSync }: RecoveryInput): RecoveryItem[] {
  const plan: RecoveryItem[] = [];
  const entries = Object.entries(bindings).sort((a, b) => (b[1].seenAt || 0) - (a[1].seenAt || 0));
  for (const [name, entry] of entries) {
    const real = isZmxEntry(entry) ? String(entry.tmuxPane).slice(ZMX_PANE_PREFIX.length) : undefined;
    const item: RecoveryItem = { name, real, agent: entry.agent || '', conversationId: entry.conversationId || '', cwd: entry.cwd || '', action: 'skip' };
    plan.push(item);
    if (real && alive.has(real)) item.reason = ALIVE;
    else if (!AGENTS.has(item.agent) || !isValidConversationId(item.conversationId)) item.reason = '台账条目不完整';
    else if (entry.endedAt) item.reason = 'agent 已被人主动退出（SessionEnd），不恢复';
    else if (entry.migratedTo) item.reason = `对话已迁移到 ${entry.migratedTo.machineId}，不恢复`;
    else if (entry.zmxGoneAt && entry.zmxGoneBoot === bootId) item.reason = '会话是这次开机里结束的（daemon 看着它没了：用户关掉的），不恢复';
    else if (sessionExists(name, entry)) item.reason = '已经有同名会话';
    else if (item.cwd && !dirExists(item.cwd)) item.reason = `工作目录不存在: ${item.cwd}`;
    else item.action = 'recreate';
  }
  return plan;
}

type Ledger = ReturnType<typeof bindingsModule.createBindingLedger>;
type Logger = (line: string) => void;

export async function recreateLostSessions(ledger: Ledger, templates: Record<string, string>, log: Logger): Promise<void> {
  const bindings: Record<string, BindingEntry> = ledger.all();
  if (!Object.keys(bindings).length) return;
  const release = await agentRestore.acquireRestoreLock(120_000);
  if (!release) throw new Error('Agent recovery could not acquire the agents restore lock');
  try {
    const alive = terminal.zmx.aliveRealNames();
    if (!alive) throw new Error('Agent recovery could not list zmx sessions');
    const existing = terminal.zmx.list();
    const plan = planRecovery({ bindings, alive, bootId: terminal.currentBootId(),
      sessionExists: name => !!terminal.zmx.findByName(name, existing) });
    const live = agentRestore.liveConversations(new Set(plan.filter(i => i.action === 'recreate').map(i => i.conversationId)));
    for (const item of plan) {
      if (item.action === 'recreate' && live.has(item.conversationId)) item.reason = `对话正在运行（${live.get(item.conversationId)}）`;
      if (item.reason) {
        if (item.reason !== ALIVE) log(`zmx 会话的重启恢复：跳过 ${item.name}（${item.agent} ${item.conversationId}）：${item.reason}`);
        continue;
      }
      const command = agentRestore.buildResumeCommand(item, templates);
      const createdAt = Date.now();
      const made = await terminal.createShellSession(item.name, {
        cwd: item.cwd || undefined, tool: item.agent, real: item.real,
        argv: [process.env.SHELL || '/bin/sh', '-lic', command + '\nexec "$SHELL" -l'],
      });
      if (!made.ok) {
        log(`zmx 会话的重启恢复：建 ${item.name} 失败：${made.error}`);
        continue;
      }
      live.set(item.conversationId, item.name);
      log(`zmx 会话的重启恢复：已建回 ${item.name}（${item.cwd || '~'}），启动 ${item.agent} 恢复对话 ${item.conversationId}`);
    }
  } finally {
    release();
  }
}
