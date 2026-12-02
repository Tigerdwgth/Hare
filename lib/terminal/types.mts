// lib/terminal/types.mts
// 终端后端的数据结构与接口（只有类型，运行时不加载）。文字说明与两种后端的对照见 docs/terminal-backends.md。

export type BackendId = 'tmux' | 'zmx';

/** 操作结果：成功，或失败并说明原因。 */
export type Outcome = { ok: true } | { ok: false; error: string };

/**
 * 会话列表的一项。字段名沿用 tmux 时代的（ws-client 的 active_sessions 就是从它拼出来的）。
 * backend 只有非 tmux 的会话才带：tmux 会话的列表项与引入终端后端之前一字不差。
 */
export interface ListedSession {
  /** 会话名（列表、hook、台账、消息地址用的那个）。zmx 会话改过名时它与 zmx 自己的会话名不同。 */
  tmuxName: string;
  /** 去掉 `cc-` 前缀后的 sessionId。 */
  sessionIdPrefix: string;
  cwd: string;
  /** 会话启动时跑的命令（认 agent 类型用）。 */
  startCommand: string;
  /** 最后一次输出的时间（毫秒）。 */
  activityMs: number;
  createdMs: number;
  backend?: BackendId;
}

/** 一个窗格。zmx 会话恰好一个窗格（id 是 `zmx:<zmx 会话名>`）。 */
export interface Pane {
  session: string;
  /** tmux：`%12`；zmx：`zmx:<zmx 会话名>`。带着前缀，拿到 id 就知道归哪个后端。 */
  id: string;
  /** `窗口.窗格` 序号；zmx 恒为 `0.0`。 */
  index: string;
  /** 终端前台进程组组长的命令名（tmux 的 pane_current_command）。 */
  command: string;
  /** 窗格在 copy-mode 里（zmx 没有，恒为 false）。 */
  inMode: boolean;
  /** 窗格里的进程已退出、窗格还留着（zmx 不会出现，恒为 false）。 */
  dead: boolean;
  /** 窗格初始进程的 pid。 */
  pid: number;
  active: boolean;
  cwd?: string;
  tty?: string;
}

/** 抓屏时列出的窗格（messaging/capture.js 的形状）。 */
export interface CapturePane {
  id: string;
  index: string;
  command: string;
  cwd: string;
  active: boolean;
}

/** 投递目标窗格。 */
export interface PaneRef {
  id: string;
  command: string;
  session: string;
}

/** 窗格在哪：对话绑定台账记的位置信息。zmx 没有共用的 server，serverPid 恒为 0。 */
export interface PaneLocation {
  paneIndex: string;
  serverPid: number;
  session: string;
}

/** 窗格里的进程：迁移冻结 / 回滚时用。 */
export interface PaneProcess {
  id: string;
  pid: number;
  tty: string;
  command: string;
  dead: boolean;
  session: string;
}

export interface Capture {
  text: string;
  /** 上面还有没取到的内容。 */
  truncated: boolean;
}

export interface ShellSessionOptions {
  argv?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** 会话里将要跑的程序名（zmx 记进标签 hare.tool，列表据此认 agent 类型；tmux 不用）。 */
  tool?: string;
  /** zmx：用这个 zmx 会话名（重启恢复按台账里原来的名字建回，窗格 id 与台账对得上）；tmux 不用。 */
  real?: string;
  /** 恢复创建的会话：标签用来识别已建好的原对话和同名的 resurrect 窗格。 */
  recoveryId?: string;
  /** Local migration must be able to identify its own provisional socket after a daemon restart. */
  migrationId?: string;
  zmxBinary?: string;
}

/**
 * 终端后端接口：按会话 / 按窗格的操作，两种后端各实现一份（tmux-backend.mts 包住原有的 tmux 函数，
 * zmx-backend.mts 用 zmx 的命令补齐）。lib/terminal/index.mts 按会话所在的后端、或按窗格 id 的前缀分派。
 */
export interface TerminalBackend {
  readonly id: BackendId;
  // ── 会话 ──
  hasSession(name: string): boolean;
  listSessions(): ListedSession[];
  listNames(): string[];
  /** 不经网页终端建一个只有登录 shell 的会话（迁移目标机）。 */
  createShellSession(name: string, opts?: ShellSessionOptions): Outcome | Promise<Outcome>;
  killSession(name: string): Outcome;
  // ── 窗格 ──
  /** 全部窗格：会话名 → 窗格列表。 */
  snapshotPanes(): Map<string, Pane[]>;
  listPanes(name: string): CapturePane[];
  paneLocation(paneId: string): PaneLocation | null;
  paneProcess(paneId: string): PaneProcess | null;
  resolvePane(name: string, preferredPane?: string | null): PaneRef | null;
  // ── 输入 ──（返回失败原因，成功为 null）
  /** 括号粘贴 + 回车：会话间消息的投递。key 是这次粘贴的标识（tmux 用它当缓冲区名）。 */
  paste(paneId: string, text: string, key?: string): string | null;
  /** 往空闲 shell 送一行命令并回车。 */
  sendLine(paneId: string, text: string): string | null;
  sendEnter(paneId: string): void;
  /** 在窗格的显示里写一行提示（不进程序的输入）。 */
  notify(pane: Pick<PaneProcess, 'id' | 'tty'>, text: string): void;
  // ── 读屏 ──
  capturePane(paneId: string, lines: number): Capture | null;
  /** 光标所在行的文字（提示符画出来了没有）。 */
  cursorLine(paneId: string): string | null;
}

/** sessionId 落在哪个后端的哪个会话上（lib/terminal/index.mts 的 locate）。 */
export interface SessionTarget {
  backend: BackendId;
  /** 会话名。 */
  name: string;
  /** zmx 自己的会话名（仅 zmx）。 */
  real?: string;
  /** 会话是否已存在；没走 zmx 分支时不给（调用方照旧用 tmuxHasSession）。 */
  exists?: boolean;
}
