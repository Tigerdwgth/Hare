// tests/helpers/legacy.mts
// 新的 .mts 测试要用到的旧 CommonJS 模块（测试助手与 lib 里的被测模块）。它们没有类型，这里把**用到的那部分接口**
// 写成类型，经 createRequire 加载 —— 调用时才加载：有的模块（real-relay、ws-client）加载前要先设好环境变量。
import { createRequire } from 'node:module';
import type { ListedSession, Pane } from '../../lib/terminal/types.mts';
import type { EnvPatch } from './isolated-zmx.mts';
import type { KeptTitleState, TitleBindings } from '../../lib/agent-titles.mts';

const require = createRequire(import.meta.url);

// ── tests/helpers/real-relay.js ──
/** relay 上报 / 下发的会话列表项（只列测试断言的字段）。 */
export interface RelaySession {
  sessionId: string;
  backend?: string;
  cwd?: string;
  agent?: string;
  phase?: string;
  isRunning?: boolean;
  conversationId?: string;
  title?: string;
  titleSource?: string;
  agentTitle?: string;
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
  on(event: 'message', listener: (data: Buffer) => void): void;
  off(event: 'message', listener: (data: Buffer) => void): void;
  send(data: string): void;
  close(): void;
}

export interface RealRelay {
  relay: {
    machines: Map<string, { sessions?: RelaySession[]; feedOff?: Set<string>; ws: { send(data: string): void } & NodeJS.EventEmitter }>;
    _notifier: { byMachine: Map<string, Map<string, { phase: string }>>; lastSent: Map<string, number> };
    direct: { urls(machineId: string): string[] | undefined };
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
  /** 断开全部连接，过 downMs 毫秒在同一个端口上再起来。之后 relay、server 是新的那一份。 */
  restart(downMs: number): Promise<void>;
  close(): Promise<void>;
}

/** 本进程里起真 relay（调用前不要加载服务端模块：DB_PATH 要先设好，real-relay.js 自己设）。 */
export function startRealRelay(opts: { dataDir: string; machineId: string; host?: string; tls?: { key: string; cert: string } }): Promise<RealRelay> {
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

export type RenameResult = { ok: true; oldName: string; newName: string } | { ok: false; error: string };

export interface PtyManagerLike {
  create(sessionId: string, opts?: PtyOpenOptions): Promise<{ isNew: boolean } | null>;
  write(sessionId: string, data: string): void;
  resize(sessionId: string, cols: number, rows: number): Promise<void>;
  renameSession(sessionId: string, newName: string): Promise<RenameResult>;
  /** 断开网页终端，会话保留。 */
  destroy(sessionId: string): Promise<void>;
  /** 结束会话，返回会话名。 */
  stopSession(sessionId: string): Promise<string>;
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
export const captureSession = (req: { sessionId: string; lines: number }): Promise<CaptureResult> =>
  require('../../lib/messaging/capture.js').captureSession(req);

// ── lib/agent-bindings.js ──
export interface BindingEntry {
  agent: string;
  conversationId: string;
  cwd: string;
  tmuxPane: string;
  endedAt?: number;
  /** zmx 会话：daemon 第一次看到它不在了的时刻与当时的开机标识（reconcileZmx）。 */
  zmxGoneAt?: number;
  zmxGoneBoot?: string;
  configDir?: string;
  titles?: KeptTitleState;
}

export interface HookEventRecord {
  tmuxSession: string;
  tmuxPane: string;
  agent: string;
  sessionId: string;
  cwd: string;
  timestamp: number;
  hookEvent?: string;
  transcriptPath?: string;
}

/** The part of the ledger lib/agent-titles.mts works with is typed there. */
export interface BindingLedger extends TitleBindings {
  recordHookEvent(evt: HookEventRecord, workerLaunchForPane?: (pane: string, name: string) => string | undefined): boolean;
  rename(oldName: string, newName: string): boolean;
  markMigrated(name: string, to: { machineId: string; migrationId: string }): boolean;
  flushSeenAt(): boolean;
  reconcileZmx(alive: Set<string>, boot: { bootId: string }): boolean;
}

export interface AgentBindingsModule {
  createBindingLedger(opts: { file: string; now?: () => number }): BindingLedger;
  ZMX_GONE_CONFIRM_MS: number;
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
}

export interface MigrationMachine {
  name: string;
  home: string;
  hare: string;
  work: string;
  /** claude / codex / opencode 替身所在目录（PATH 最前面）。 */
  agbin: string;
  files: { failClaude: string };
  env(extra?: EnvPatch): NodeJS.ProcessEnv;
  startDaemon(): Promise<void>;
  stopDaemon(): Promise<void>;
  daemonLog(): string;
  session(name: string, opts?: { cwd?: string; typed?: string; command?: string }): string;
  sessions(): string[];
  agentLog(): MigrationAgentLog[];
  cleanup(): Promise<void>;
}

export interface MigrationEnvModule {
  createRelay(opts: { dataDir: string }): MigrationRelay;
  createMachine(opts: {
    name: string; root: string; relay: Pick<MigrationRelay, 'url'>; token: string;
    zmx?: import('./isolated-zmx.mts').IsolatedZmx; extraEnv?: EnvPatch; extraPath?: string[];
  }): MigrationMachine | null;
  git(cwd: string, args: string[]): string;
  CLI: string;
}
export const migrationEnv = (): MigrationEnvModule => require('./migration-env.js');

/** 迁移测试建 users.db 用到的服务端模块（真模块；调用前先设好 DB_PATH）。 */
export interface RelayAccounts {
  auth: Pick<typeof import('../../packages/server/auth.js'), 'createUser' | 'updateProfile'>;
  owners: { init(): Promise<void> };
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
