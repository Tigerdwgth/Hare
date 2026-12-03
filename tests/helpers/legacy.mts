// tests/helpers/legacy.mts
// 新的 .mts 测试要用到的旧 CommonJS 模块（测试助手与 lib 里的被测模块）。它们没有类型，这里把**用到的那部分接口**
// 写成类型，经 createRequire 加载 —— 调用时才加载：有的模块（real-relay、ws-client）加载前要先设好环境变量。
import { createRequire } from 'node:module';
import type { SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process';
import type { ListedSession, Pane } from '../../lib/terminal/types.mts';
import type { EnvPatch } from './isolated-zmx.mts';

const require = createRequire(import.meta.url);

// ── tests/helpers/isolated-tmux.js ──
export interface IsolatedTmux {
  root: string;
  sock: string;
  /** PATH 里放在最前面的目录：里面的 tmux 是指向私有 socket 的 shim。 */
  shimDir: string;
  real: string;
  env(extra?: EnvPatch): NodeJS.ProcessEnv;
  tmux(args: string[], opts?: SpawnSyncOptions): SpawnSyncReturns<string>;
  useInProcess(): void;
  paneOf(name: string): string;
  capture(target: string): string;
  /** 窗格里进程看到的 $TMUX。 */
  tmuxEnvValue(): string;
  kill(): void;
}

/** 私有 tmux server；本机没有 tmux 时返回 null。 */
export function createIsolatedTmux(prefix?: string): IsolatedTmux | null {
  return require('./isolated-tmux.js').createIsolatedTmux(prefix);
}

// ── tests/helpers/real-relay.js ──
/** relay 上报 / 下发的会话列表项（只列测试断言的字段）。 */
export interface RelaySession {
  sessionId: string;
  owner?: string;
  backend?: string;
  cwd?: string;
  agent?: string;
  phase?: string;
  isRunning?: boolean;
  conversationId?: string;
}

/** 浏览器连接收到的下行消息（只列测试断言的字段）。 */
export interface BrowserMessage {
  type: string;
  requestId?: string;
  item?: { target: string };
  entries?: { target: string }[];
  machineId?: string;
  sessionId?: string;
  /** pty_data：base64 的终端输出。 */
  data?: string;
  /** pty_error：哪个操作失败、原因。 */
  action?: string;
  code?: string;
  error?: string;
  sessions?: RelaySession[];
  /** hook_event：哪个 hook、发生在哪个 Hare 会话（zmx 会话也写在 tmuxSession 里）。 */
  hookEvent?: string;
  tmuxSession?: string;
  /** machine_list：每台机器声明的能力。 */
  machines?: { machineId: string; capabilities: string[] }[];
}

export interface BrowserSocket {
  msgs: BrowserMessage[];
  send(data: string): void;
  close(): void;
}

export interface RealRelay {
  relay: {
    machines: Map<string, { sessions?: RelaySession[] }>;
    _agents: { store: { get(id: string): { via?: string | null; status?: string } | null } };
  };
  server: import('node:http').Server;
  port: number;
  machineToken: string;
  wsUrl: string;
  httpBase: string;
  /** 对 relay 发一个 HTTP 请求（JSON 进、JSON 出）。 */
  request(method: string, pathname: string, opts?: { token?: string; body?: unknown }): Promise<{ status: number; body: any }>;
  openAdminBrowser(): Promise<BrowserSocket>;
  close(): Promise<void>;
}

/** 本进程里起真 relay（调用前不要加载服务端模块：DB_PATH 要先设好，real-relay.js 自己设）。 */
export function startRealRelay(opts: { dataDir: string; machineId: string; tls?: { key: string; cert: string } }): Promise<RealRelay> {
  return require('./real-relay.js').startRealRelay(opts);
}

/** packages/server/session-owners.js（会话归属台账）。 */
export interface SessionOwners {
  setOwner(machineId: string, sessionId: string, owner: string): void;
  getOwner(machineId: string, sessionId: string): string | null;
}
export const sessionOwners = (): SessionOwners => require('../../packages/server/session-owners.js');

// ── lib/pty-manager.js ──
export interface PtyOpenOptions {
  cols?: number;
  rows?: number;
  command?: string[];
  cwd?: string;
  onData?: (data: string) => void;
  onExit?: () => void;
}

export type RenameResult = { ok: true; oldTmuxName: string; newTmuxName: string } | { ok: false; error: string };

export interface PtyManagerLike {
  create(sessionId: string, opts?: PtyOpenOptions): { isNew: boolean };
  write(sessionId: string, data: string): void;
  resize(sessionId: string, cols: number, rows: number): void;
  scrollToBottom(sessionId: string): void;
  has(sessionId: string): boolean;
  renameTmuxSession(sessionId: string, newName: string): RenameResult;
  /** 断开网页终端，会话保留。 */
  destroy(sessionId: string): void;
  /** 结束会话，返回会话名。 */
  destroyWithTmux(sessionId: string): string;
  destroyAll(): void;
  _sessions: Map<string, { backend: string; tmuxName: string }>;
}

export interface PtyManagerModule {
  PtyManager: new (opts?: { codexWhip?: { enabled?: boolean; cooldownMs?: number } }) => PtyManagerLike;
}
export const ptyManagerModule = (): PtyManagerModule => require('../../lib/pty-manager.js');

// ── lib/ws-client.js / lib/config.js ──
export interface ActiveSessionItem {
  sessionId: string;
  backend?: string;
}
export const mergeActiveSessionMetadata = (sessions: ListedSession[], enriched: Map<string, object>): ActiveSessionItem[] =>
  require('../../lib/ws-client.js').mergeActiveSessionMetadata(sessions, enriched);

export const defaultConfig = (): { terminal: { backend: string; zmx: { socketDir: string } } } => require('../../lib/config.js').defaultConfig();

// ── lib/messaging/capture.js ──
export interface CaptureResult {
  pane: string;
  text: string;
  truncated: boolean;
  redactions: number;
}
export const captureSession = (req: { sessionId: string; lines: number }): CaptureResult =>
  require('../../lib/messaging/capture.js').captureSession(req);

// ── lib/agent-bindings.js ──
export interface BindingEntry {
  agent: string;
  conversationId: string;
  cwd: string;
  tmuxPane: string;
  paneIndex: string;
  serverPid: number;
  endedAt?: number;
  resurrectPane?: { session: string; paneIndex: string; migratedAt: number };
  /** zmx 会话：daemon 第一次看到它不在了的时刻与当时的开机标识（reconcileZmx）。 */
  zmxGoneAt?: number;
  zmxGoneBoot?: string;
}

export interface HookEventRecord {
  tmuxSession: string;
  tmuxPane: string;
  agent: string;
  sessionId: string;
  cwd: string;
  timestamp: number;
}

export interface BindingLedger {
  recordHookEvent(evt: HookEventRecord): boolean;
  get(name: string): BindingEntry | null;
  reconcile(snapshot: { serverPid: number; names: string[] } | null): boolean;
  reconcileZmx(alive: Set<string>, boot: { bootId: string }): boolean;
}

export interface AgentBindingsModule {
  createBindingLedger(opts: { file: string; now?: () => number }): BindingLedger;
  ZMX_GONE_CONFIRM_MS: number;
  tmuxServerSnapshot(): { serverPid: number; names: string[] } | null;
}
export const agentBindings = (): AgentBindingsModule => require('../../lib/agent-bindings.js');

// ── lib/agent-restore.js ──
export interface AgentRestoreModule {
  snapshotPanes(): Map<string, Pane[]>;
  cursorLine(paneId: string): string | null;
  sendLine(paneId: string, text: string): string | null;
  shellIsForeground(pane: Pick<Pane, 'pid'>): boolean;
  /** 窗格此刻为什么不能送恢复命令；能送返回 null。 */
  paneBlocker(pane: Pane): string | null;
}
export const agentRestore = (): AgentRestoreModule => require('../../lib/agent-restore.js');

// ── lib/codex-whip.js ──
export const matchesWhipError = (text: string): boolean => require('../../lib/codex-whip.js').matchesWhipError(text);

// ── tests/helpers/migration-env.js（迁移端到端的 relay 进程与模拟开发机）──
/** 浏览器看到的一次迁移（只列断言的字段）。 */
export interface MigrationView {
  id: string;
  state: string;
  conversationId: string;
  target: { machineId: string; sessionId: string };
  error?: { step: string; message: string };
  rollback?: { targetCleaned: boolean; sourceRelaunched: boolean; targetMayRun?: boolean; sourceNote?: string | null };
  plan?: { blockers: string[] };
}

export interface MigrationRelay {
  url: string;
  start(): Promise<void>;
  kill(signal?: NodeJS.Signals): Promise<void>;
  log(): string;
  browser(username: string, password: string): Promise<BrowserSocket>;
}

/** line-agent 记的一条日志（迁移用例断言的字段）。 */
export interface MigrationAgentLog {
  prompt?: string;
  answer?: string;
  resumedFrom?: string;
  cwd?: string;
  historyTurns?: number;
}

export interface MigrationMachine {
  name: string;
  home: string;
  hare: string;
  work: string;
  /** claude / codex / opencode 替身所在目录（PATH 最前面）。 */
  agbin: string;
  tmux: IsolatedTmux;
  files: { failClaude: string };
  env(extra?: EnvPatch): NodeJS.ProcessEnv;
  startTmux(): Promise<void>;
  startDaemon(): Promise<void>;
  stopDaemon(): Promise<void>;
  daemonLog(): string;
  session(name: string, opts?: { cwd?: string; typed?: string; command?: string }): string;
  type(name: string, text: string): void;
  hook(name: string, event: string, id: string, extra?: Record<string, unknown>): Promise<number>;
  sessions(): string[];
  agentLog(): MigrationAgentLog[];
  cleanup(): Promise<void>;
}

export interface MigrationEnvModule {
  createRelay(opts: { dataDir: string }): MigrationRelay;
  createMachine(opts: {
    name: string; root: string; relay: Pick<MigrationRelay, 'url'>; token: string;
    terminal?: { backend: string }; extraEnv?: EnvPatch; extraPath?: string[];
  }): MigrationMachine | null;
  git(cwd: string, args: string[]): string;
  CLI: string;
  FIXTURE: string;
  run(cmd: string, args: string[], opts: { env: NodeJS.ProcessEnv }): Promise<{status: number | null; stdout: string; stderr: string}>;
}
export const migrationEnv = (): MigrationEnvModule => require('./migration-env.js');

/** 迁移测试建 users.db 用到的服务端模块（真模块；调用前先设好 DB_PATH）。 */
export interface RelayAccounts {
  auth: Pick<typeof import('../../packages/server/auth.js'), 'createUser' | 'updateProfile'>;
  owners: SessionOwners & { init(): Promise<void> };
  machineTokens: {
    init(): Promise<void>;
    createInvite(opts: { machineId: string }): { code: string };
    redeemInvite(code: string): { machineToken: string };
    setDefaultOwner(machineId: string, owner: string): void;
  };
}
export const relayAccounts = (): RelayAccounts => ({
  auth: require('../../packages/server/auth.js'),
  owners: require('../../packages/server/session-owners.js'),
  machineTokens: require('../../packages/server/machine-tokens.js'),
});
