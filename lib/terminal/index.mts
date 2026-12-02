// lib/terminal/index.mts
// 终端后端的注册表与分派（接口与两种后端的对照见 docs/terminal-backends.md）。
//
// agent 会话活在「终端后端」里：zmx（默认），或 tmux（config.json 里显式写 terminal.backend = "tmux"）。选择只影响**新建**的会话：
// 已经存在的 tmux 会话在任何配置下都照常列出、照常可用。两种会话在同一个列表里并存，按会话 / 按窗格的操作都从这里分派：
//   - 按会话名：恢复出来的 zmx agent 优先于同名的 resurrect 窗格；其它重名仍取 tmux；
//   - 按窗格 id：`zmx:` 开头的归 zmx，其余（tmux 的 %12）归 tmux —— id 自己带着后端。
//
// zmx 后端什么时候算「在用」（zmxActive）：新建会话用 zmx（默认，或显式选了它）；或者显式选了 tmux、但 Hare 的
// zmx socket 目录存在且机器上装着 zmx（回退到 tmux 之后，还活着的 zmx 会话照常列出、照常可用）。显式选 tmux、
// 从没用过 zmx 的机器上这个目录不存在，下面每个函数都直接落到 tmux 分支，一次 zmx 都不调，行为与引入本层之前相同。
// 反过来，tmux 一侧总是先问：没装 tmux 的机器上那些调用只是拿到空结果（spawn 失败），不报错、不写日志。
import fs from 'node:fs';
import { launchDirectory } from '../launch-directory.mts';
import { DaemonError } from '../daemon-errors.mts';
import { createRequire } from 'node:module';
import * as tmux from './tmux-backend.mts';
import * as zmx from './zmx-backend.mts';
import * as zx from './zmx-exec.mts';
import * as proc from './proc.mts';
import { BACKENDS, terminalSettings } from './settings.mts';
import type {
  BackendId, Capture, CapturePane, ListedSession, Outcome, Pane, PaneLocation, PaneProcess, PaneRef, SessionTarget,
  ShellSessionOptions, TerminalBackend,
} from './types.mts';

export { BACKENDS, tmux, zmx };

// 两个后端都实现同一个接口（这一行也是编译期的核对：少一个方法、签名不对都过不了类型检查）
const BY_ID: Record<BackendId, TerminalBackend> = { tmux, zmx };

// pty-manager 要经本文件分派，顶层互相加载会成环：调用时才加载
interface PtyManagerModule {
  tmuxName(sessionId: string): string;
  dashboardTmuxName(sessionId: string): string;
  tmuxHasSession(name: string): boolean;
  getCleanEnv(): NodeJS.ProcessEnv;
}
const require = createRequire(import.meta.url);
const ptyManager = (): PtyManagerModule => require('../pty-manager.js');

/** 新建会话用哪个后端（config.json 的 terminal.backend，默认 zmx）。 */
export function configuredBackend(): BackendId {
  return terminalSettings().backend;
}

export function zmxActive(): boolean {
  const dir = zx.socketDirOrNull();
  if (!dir) return false;
  if (configuredBackend() === 'zmx') return true;
  return fs.existsSync(dir) && !!zx.installedVersion();
}

/**
 * daemon 启动前调：新建会话用 zmx（默认或显式）却用不了时抛错（没装、版本太旧、socket 目录不可用），
 * 报错里给出装 zmx 与改回 tmux 两条出路。显式选 tmux 时什么都不做。
 */
export function assertUsable(): void {
  if (configuredBackend() === 'zmx') zx.assertUsable({ explicit: terminalSettings().explicit });
}

let boot: string | undefined;

/** 这次开机的标识（进程内只读一次：开机标识在进程活着时不会变）。 */
export function currentBootId(): string {
  boot ??= proc.bootId();
  return boot;
}

/** 窗格 id 归哪个后端：`zmx:` 开头的归 zmx，其余归 tmux。 */
export const backendOfPane = (paneId: string): TerminalBackend => (zmx.isPane(paneId) ? zmx : tmux);
export const isZmxPane = zmx.isPane;

/**
 * sessionId 对应哪个后端的哪个会话。规则是 pty-manager tmuxName() 的延伸：
 *   已有同名会话（手动建的 / 改过名的）→ 就是它；已有 `cc-<id>` → 就是它；都没有 → 将要新建的 `cc-<id>`。
 * 恢复出来的 zmx agent 优先，其它重名沿用 tmux 优先的规则。
 */
export function locate(sessionId: string): SessionTarget {
  const pm = ptyManager();
  if (!zmxActive()) return { backend: 'tmux', name: pm.tmuxName(sessionId) };
  const dashboard = pm.dashboardTmuxName(sessionId);
  const entries = zmx.list();
  const recovered = entries.find(e => e.recoveryId && (e.name === sessionId || e.name === dashboard));
  if (recovered) return { backend: 'zmx', name: recovered.name, real: recovered.real, exists: true };
  // 带 . 或 : 的 id 不能原样当 tmux 目标（见 tmuxName 的说明）；zmx 没有目标语法，原样查
  if (!/[.:]/.test(sessionId) && pm.tmuxHasSession(sessionId)) return { backend: 'tmux', name: sessionId, exists: true };
  if (pm.tmuxHasSession(dashboard)) return { backend: 'tmux', name: dashboard, exists: true };
  const hit = zmx.findByName(sessionId, entries) || zmx.findByName(dashboard, entries);
  if (hit) return { backend: 'zmx', name: hit.name, real: hit.real, exists: true };
  return { backend: configuredBackend(), name: dashboard, exists: false };
}

/** locate + 一定给出 exists。 */
export function locateExisting(sessionId: string): SessionTarget & { exists: boolean } {
  const target = locate(sessionId);
  return { ...target, exists: target.exists ?? tmux.hasSession(target.name) };
}

/** 这个 Hare 会话名现在在哪个后端里；哪儿都没有返回 null。 */
export function backendOfSession(name: string): BackendId | null {
  const hit = zmxActive() ? zmx.findByName(name) : null;
  if (hit?.recoveryId) return 'zmx';
  if (tmux.hasSession(name)) return 'tmux';
  return hit ? 'zmx' : null;
}

/** 按面板 sessionId 合并。恢复的 zmx 会话优先，其余重名优先显示 tmux。 */
export function listSessions(): ListedSession[] {
  const tmuxSessions = tmux.listSessions();
  if (!zmxActive()) return tmuxSessions;
  const entries = zmx.list();
  const recovered = new Set(entries.filter(e => e.recoveryId).map(e => e.name));
  const zmxSessions = zmx.listSessions(entries);
  const restoredIds = new Set(zmxSessions.filter(z => recovered.has(z.tmuxName)).map(z => z.sessionIdPrefix));
  const sessions = tmuxSessions.filter(t => !restoredIds.has(t.sessionIdPrefix));
  const ids = new Set(sessions.map(s => s.sessionIdPrefix));
  for (const s of zmxSessions) {
    if (ids.has(s.sessionIdPrefix) || (restoredIds.has(s.sessionIdPrefix) && !recovered.has(s.tmuxName))) continue;
    ids.add(s.sessionIdPrefix);
    sessions.push(s);
  }
  return sessions;
}

/** 全部窗格，按与会话列表相同的优先级选出同名窗格。 */
export function snapshotPanes(): Map<string, Pane[]> {
  const bySession = tmux.snapshotPanes();
  if (!zmxActive()) return bySession;
  const entries = zmx.list();
  const recovered = new Set(entries.filter(e => e.recoveryId).map(e => e.name));
  for (const [name, panes] of zmx.snapshotPanes(entries)) {
    if (!bySession.has(name) || recovered.has(name)) bySession.set(name, panes);
  }
  return bySession;
}

/** zmx 会话最后一次屏幕变化的时间；zmx 不在用时是空表。 */
export function zmxActivity(names?: readonly string[] | null): Map<string, number> {
  return zmxActive() ? zmx.activity(names) : new Map();
}

/** zmx 会话名单；zmx 不在用时是空的。 */
export function zmxSessionNames(): string[] {
  return zmxActive() ? zmx.listNames() : [];
}

/** 还活着的 zmx 会话（zmx 名的集合）；zmx 不在用或名单拿不到时 null（调用方据此不动台账里的 zmx 条目）。 */
export function zmxAliveSessions(): Set<string> | null {
  return zmxActive() ? zmx.aliveRealNames() : null;
}

/**
 * 在「新建会话用的后端」里建一个只有登录 shell 的会话（迁移目标机）。
 */
export function createShellSession(name: string, opts: ShellSessionOptions = {}) {
  return createShellSessionIn(configuredBackend(), name, opts);
}

/** 在指定的后端里建只有登录 shell 的会话（zmx 会话的重启恢复按台账建回 zmx，不看现在配置的后端）。 */
export async function createShellSessionIn(backend: BackendId, name: string, opts: ShellSessionOptions = {}): Promise<Outcome & { backend: BackendId }> {
  try {
    opts = { ...opts, cwd: launchDirectory(opts.cwd || process.env.HOME || '/') };
  } catch (error) {
    if (error instanceof DaemonError) return { backend, ok: false, error: error.message };
    throw error;
  }
  // zmx 会话的环境就是建它的那个客户端的环境：与网页终端新建会话用同一份清洗过的环境
  if (backend === 'zmx') return { backend, ...zmx.createShellSession(name, { ...opts, env: opts.env ?? ptyManager().getCleanEnv() }) };
  return { backend, ...await tmux.createShellSession(name, opts) };
}

export const hasSession = (name: string): boolean => backendOfSession(name) !== null;
export const killSession = (name: string, backend: BackendId): Outcome => BY_ID[backend].killSession(name);

// ── 按会话分派：会话在哪个后端就问哪个 ──
export const listPanes = (name: string): CapturePane[] => BY_ID[backendOfSession(name) || 'tmux'].listPanes(name);
export const resolvePane = (target: SessionTarget, preferredPane?: string | null): PaneRef | null =>
  BY_ID[target.backend].resolvePane(target.name, preferredPane);

// ── 按窗格 id 分派 ──
export const paneLocation = (paneId: string): PaneLocation | null => backendOfPane(paneId).paneLocation(paneId);
export const paneProcess = (paneId: string): PaneProcess | null => backendOfPane(paneId).paneProcess(paneId);
export const paste = (paneId: string, text: string, key?: string): string | null => backendOfPane(paneId).paste(paneId, text, key);
export const sendLine = (paneId: string, text: string): string | null => backendOfPane(paneId).sendLine(paneId, text);
export const sendEnter = (paneId: string): void => backendOfPane(paneId).sendEnter(paneId);
export const notifyPane = (pane: Pick<PaneProcess, 'id' | 'tty'>, text: string): void => backendOfPane(pane.id).notify(pane, text);
export const capturePane = (paneId: string, lines: number): Capture | null => backendOfPane(paneId).capturePane(paneId, lines);
export const cursorLine = (paneId: string): string | null => backendOfPane(paneId).cursorLine(paneId);
