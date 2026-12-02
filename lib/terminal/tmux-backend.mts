// lib/terminal/tmux-backend.mts
// tmux 终端后端：把散在各处的 tmux 调用按 types.mts 的 TerminalBackend 接口收到一起（说明见 docs/terminal-backends.md）。
//
// 这里**不重写** tmux 逻辑：每个函数只是转给原来那个函数（pty-manager / messaging/delivery / messaging/capture /
// agent-restore / agent-bindings / migration/prepare 里的），原函数留在原处、原样导出，行为一个字都不变。
// 那些模块反过来要经 lib/terminal 分派，顶层互相加载会成环，所以这里一律在调用时才加载它们（legacy()）。
// 例外是会话列表 getTmuxSessions：它原来在 ws-client.js，那个文件太重（连着 ws、relay 协议），整段挪到了这里，
// ws-client 照旧把它导出。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { SpawnSyncOptions, SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import tmuxExec from '../tmux-exec.js';
import protocol from '../messaging/protocol.js';
import type {
  BackendId, Capture, CapturePane, ListedSession, Outcome, Pane, PaneLocation, PaneProcess, PaneRef, ShellSessionOptions,
} from './types.mts';

export const id: BackendId = 'tmux';

// tmux-exec.js 是无类型的 CommonJS：给了 encoding 就返回字符串，这一点从 JS 里推断不出来，在这里写明
const spawnTmuxSync = tmuxExec.spawnTmuxSync as unknown as
  (args: string[], opts: SpawnSyncOptionsWithStringEncoding) => SpawnSyncReturns<string>;

// ── 被包住的原有模块（只列用到的导出）──
interface PtyManagerModule {
  runTmux(args: string[], opts?: SpawnSyncOptions): SpawnSyncReturns<string>;
  tmuxHasSession(name: string): boolean;
}
interface DeliveryModule {
  resolvePane(name: string, preferredPane?: string | null): PaneRef | null;
  pasteToPane(paneId: string, text: string, bufferName: string): string | null;
}
interface CaptureModule {
  listPanes(name: string): CapturePane[];
  capturePane(paneId: string, lines: number): Capture | null;
}
interface AgentRestoreModule {
  tmuxSnapshotPanes(): Map<string, Pane[]>;
  tmuxCursorLine(paneId: string): string | null;
  tmuxSendLine(paneId: string, text: string): string | null;
}
interface AgentBindingsModule {
  tmuxPaneInfo(paneId: string): PaneLocation | null;
}
interface MigrationSourceModule {
  tmuxPaneProcess(paneId: string): PaneProcess | null;
  writeTty(tty: string, text: string): void;
}

const require = createRequire(import.meta.url);
const ptyManager = (): PtyManagerModule => require('../pty-manager.js');
const delivery = (): DeliveryModule => require('../messaging/delivery.js');
const capture = (): CaptureModule => require('../messaging/capture.js');
const agentRestore = (): AgentRestoreModule => require('../agent-restore.js');
const agentBindings = (): AgentBindingsModule => require('../agent-bindings.js');
const migrationSource = (): MigrationSourceModule => require('../migration/prepare.js');

export function normalizeTmuxTimestamp(value: string | number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e12 ? n * 1000 : n;
}

/** A missing tmux binary or server has no sessions. Other failures cannot establish that a recovery name is free. */
export function listNames(): string[] {
  const r = spawnTmuxSync(['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8', timeout: 5000 });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return [];
  if (r.error) throw r.error;
  if (r.status === 0) return r.stdout.trimEnd().split('\n');
  if (/no server running|no such file or directory|connection refused/i.test(r.stderr)) return [];
  throw new protocol.MessagingError('tmux_list_failed', r.stderr.trim());
}

export function getTmuxSessions(): ListedSession[] {
  // 用 list-panes 读取 cwd / start_command / activity，再按 session 去重
  // 扫描所有 tmux session（含手动创建的非 dashboard 会话），不再限定 cc- 前缀
  try {
    const r = spawnTmuxSync([
      'list-panes', '-a', '-f', '#{&&:#{window_active},#{pane_active}}', '-F',
      '#{session_name}\t#{pane_current_path}\t#{pane_start_command}\t#{session_activity}\t#{session_created}'
    ], {
      encoding: 'utf8', timeout: 3000
    });
    if (r.status !== 0 || !r.stdout) return [];
    const sessions = new Map<string, ListedSession>();
    for (const line of r.stdout.trim().split('\n')) {
      if (!line.trim()) continue;
      const [name = '', cwd = '', startCommand = '', activity = '0', created = '0'] = line.split('\t');
      const n = name.trim();
      if (!n) continue;
      // cc- 前缀是 dashboard 自建会话：去掉前缀即原始 sessionId，可与 .jsonl 元数据匹配；
      // 其余为手动创建的普通 tmux session，直接以其名称作为 sessionId（attach 时 tmuxName 会原样复用）
      const sessionIdPrefix: string = protocol.tmuxNameToSessionId(n);
      const candidate: ListedSession = {
        tmuxName: n,
        sessionIdPrefix,
        cwd: cwd.trim(),
        startCommand: startCommand.trim(),
        activityMs: normalizeTmuxTimestamp(activity),
        // tmux 会话的创建时刻：菜单栏「置顶在上、其余按先后」的排序键（mtime 随活跃度变，排出来会跳）
        createdMs: normalizeTmuxTimestamp(created),
      };
      sessions.set(n, candidate);
    }
    return [...sessions.values()];
  } catch { return []; }
}

const outcomeOf = (r: SpawnSyncReturns<string>): Outcome => (r.status === 0 ? { ok: true } : { ok: false, error: r.error?.message || r.stderr.trim() });

// ── 会话 ──
export const hasSession = (name: string): boolean => ptyManager().tmuxHasSession(name);
export const listSessions = getTmuxSessions;

/** Start a migration shell or wait for a worker's original pane to enter its directory. */
export async function createShellSession(name: string, { cwd, argv = [] }: ShellSessionOptions = {}): Promise<Outcome> {
  const create = ['new-session', '-d', '-s', name, '-c', cwd as string];
  const tmux = ptyManager();
  if (!argv.length) return outcomeOf(tmux.runTmux(create, { encoding: 'utf8' }));

  // new-session returns after fork. Until the pane child calls chdir, pane_current_path
  // can still report the server's cwd. Signal from inside the pane before execing the worker.
  let dir = fs.mkdtempSync(path.resolve(os.tmpdir(), 'hare-worker-'));
  const receipt = path.join(dir, 'ready');
  let identity: string | undefined;
  try {
    const created = await tmuxExec.execTmux([...create, '-P', '-F', '#{pid}:#{pane_id}',
      '/bin/sh', '-c', ': > "$0" && exec "$@"', receipt, ...argv]);
    identity = created.stdout.trim();
    const [, pane] = identity.split(':');
    // A retained dead pane is still addressable. A restarted server can reuse its ID.
    while (!fs.existsSync(receipt)) {
      const { stdout } = await tmuxExec.execTmux(['display-message', '-p', '-t', pane, '#{pid}:#{pane_id}:#{pane_dead}']);
      if (stdout.trim() !== `${identity}:0`) throw new Error('Worker pane exited before startup');
      await delay(50);
    }
    return { ok: true };
  } catch (error) {
    // Seal the receipt directory. A worker that signalled and immediately exited wins;
    // a late pane can no longer write the receipt or exec after its reservation is freed.
    fs.renameSync(dir, dir + '.closed');
    dir += '.closed';
    if (fs.existsSync(path.join(dir, 'ready'))) return { ok: true };
    const detail = (error as Error).message;
    if (identity) {
      const [, pane] = identity.split(':');
      try {
        await tmuxExec.execTmux(['if-shell', '-F', '-t', pane, `#{==:#{pid}:#{pane_id},${identity}}`, `kill-pane -t ${pane}`]);
      } catch (cleanup) {
        return { ok: false, error: `${detail} (kill-pane: ${(cleanup as Error).message})` };
      }
    }
    return { ok: false, error: detail };
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

export function killSession(name: string): Outcome {
  return outcomeOf(ptyManager().runTmux(['kill-session', '-t', `=${name}`], { encoding: 'utf8' }));
}

// ── 窗格 ──
export const snapshotPanes = (): Map<string, Pane[]> => agentRestore().tmuxSnapshotPanes();
export const listPanes = (name: string): CapturePane[] => capture().listPanes(name);
/** 台账用：窗格的 window.pane 序号、所属会话、server pid。 */
export const paneLocation = (paneId: string): PaneLocation | null => agentBindings().tmuxPaneInfo(paneId);
/** 迁移用：窗格初始进程的 pid、tty、前台命令、是否已退出。 */
export const paneProcess = (paneId: string): PaneProcess | null => migrationSource().tmuxPaneProcess(paneId);
export const resolvePane = (name: string, preferredPane?: string | null): PaneRef | null => delivery().resolvePane(name, preferredPane);

// ── 输入 ──
export const paste = (paneId: string, text: string, key: string = 'hare-paste'): string | null => delivery().pasteToPane(paneId, text, key);
export const sendLine = (paneId: string, text: string): string | null => agentRestore().tmuxSendLine(paneId, text);
export function sendEnter(paneId: string): void {
  ptyManager().runTmux(['send-keys', '-t', paneId, 'Enter'], { encoding: 'utf8' });
}
/** 往窗格里写一行提示：直接写窗格的 tty，不往程序里打字。 */
export function notify(pane: Pick<PaneProcess, 'id' | 'tty'>, text: string): void {
  migrationSource().writeTty(pane.tty, text);
}

// ── 读屏 ──
export const capturePane = (paneId: string, lines: number): Capture | null => capture().capturePane(paneId, lines);
export const cursorLine = (paneId: string): string | null => agentRestore().tmuxCursorLine(paneId);
