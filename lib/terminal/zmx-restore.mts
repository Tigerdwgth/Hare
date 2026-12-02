// daemon 连 relay 之前把丢失的 agent 建到 zmx。恢复命令是新会话的启动命令，
// 因此即使 daemon 在建好 socket 后退出，也不会留下一个等着 daemon 再送命令的空 shell。
import fs from 'node:fs';
import bindingsModule from '../agent-bindings.js';
import agentRestore from '../agent-restore.js';
import * as terminal from './index.mts';
import * as zx from './zmx-exec.mts';

export interface BindingEntry {
  agent?: string;
  conversationId?: string;
  cwd?: string;
  tmuxPane?: string;
  serverPid?: number;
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
  const snapshot = bindingsModule.tmuxServerSnapshot();
  ledger.reconcile(snapshot);
  const tmuxBindings: Record<string, BindingEntry> = ledger.all('tmux');
  const zmxBindings: Record<string, BindingEntry> = ledger.all('zmx');
  // 同一 tmux server 上还活着的会话不动；server 已换，resurrect 建了同名 shell 也要恢复原对话。
  const lostTmux = Object.fromEntries(Object.entries(tmuxBindings).filter(([, e]) =>
    !bindingsModule.sameTmuxServer(e, snapshot)));
  if (!Object.keys(lostTmux).length && !Object.keys(zmxBindings).length) return;
  if (!terminal.zmxActive()) {
    if (!zx.socketDirOrNull()) return;
    const problem = zx.probeProblem(zx.probeZmx());
    if (problem) {
      log(`[HARE_RECOVERY_ZMX_UNAVAILABLE] ${problem} 安装 zmx 后重启 daemon。Install zmx and restart the daemon to recover agent sessions.`);
      return;
    }
    zx.ensureSocketDir();
  }

  const release = await agentRestore.acquireRestoreLock(120_000);
  if (!release) throw new Error('Agent recovery could not acquire the agents restore lock');
  try {
    const alive = terminal.zmx.aliveRealNames();
    if (!alive) throw new Error('Agent recovery could not list zmx sessions');
    const existing = terminal.zmx.list();
    for (const [name, entry] of Object.entries(lostTmux)) {
      const hit = terminal.zmx.findByName(name, existing);
      // 上次已建好 zmx、还没来得及写台账就退出。只有原对话的创建回执才能接管这个名字。
      if (hit?.recoveryId && hit.recoveryId === entry.conversationId && !Object.hasOwn(zmxBindings, name)) {
        ledger.moveToZmx(name, hit.real, Date.now());
        delete lostTmux[name];
      }
    }
    // 两张表可以各有一个同名对话。保留 zmx 原条目，不能把另一段对话覆盖到它头上。
    for (const name of Object.keys(lostTmux)) {
      if (Object.hasOwn(zmxBindings, name)) {
        log(`zmx 会话的重启恢复：跳过 tmux 的 ${name}，zmx 台账已有同名会话`);
        delete lostTmux[name];
      }
    }
    const plan = planRecovery({
      bindings: { ...lostTmux, ...zmxBindings }, alive, bootId: terminal.currentBootId(),
      sessionExists: name => !!terminal.zmx.findByName(name, existing) ||
        (Object.hasOwn(tmuxBindings, name) && bindingsModule.sameTmuxServer(tmuxBindings[name], snapshot)),
    });
    const live = agentRestore.liveConversations(new Set(plan.filter(i => i.action === 'recreate').map(i => i.conversationId)));
    for (const item of plan) {
      if (item.action === 'recreate' && live.has(item.conversationId)) item.reason = `对话正在运行（${live.get(item.conversationId)}）`;
      if (item.reason) {
        if (item.reason !== ALIVE) log(`zmx 会话的重启恢复：跳过 ${item.name}（${item.agent} ${item.conversationId}）：${item.reason}`);
        continue;
      }
      const command = agentRestore.buildResumeCommand(item, templates);
      const createdAt = Date.now();
      const made = await terminal.createShellSessionIn('zmx', item.name, {
        cwd: item.cwd || undefined, tool: item.agent, real: item.real, recoveryId: item.conversationId,
        argv: [process.env.SHELL || '/bin/sh', '-lic', command + '\nexec "$SHELL" -l'],
      });
      if (!made.ok) {
        log(`zmx 会话的重启恢复：建 ${item.name} 失败：${made.error}`);
        continue;
      }
      if (!item.real) {
        const created = terminal.zmx.findByName(item.name);
        if (created?.recoveryId !== item.conversationId) throw new Error(`Lost recovery receipt for ${item.name}`);
        ledger.moveToZmx(item.name, created.real, createdAt);
      }
      live.set(item.conversationId, item.name);
      log(`zmx 会话的重启恢复：已建回 ${item.name}（${item.cwd || '~'}），启动 ${item.agent} 恢复对话 ${item.conversationId}`);
    }
  } finally {
    release();
  }
}
