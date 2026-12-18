// lib/terminal/types.mts
// 终端后端的数据结构与接口（只有类型，运行时不加载）。

export type BackendId = 'zmx';

/** 操作结果：成功，或失败并说明原因。 */
export type Outcome = { ok: true } | { ok: false; error: string };

export interface ListedSession {
  /** 会话名（列表、hook、台账、消息地址用的那个）。zmx 会话改过名时它与 zmx 自己的会话名不同。 */
  tmuxName: string;
  /** 去掉 `cc-` 前缀后的 sessionId。 */
  sessionIdPrefix: string;
  /** zmx 自己的会话名（socket 文件名，建好就不变，改名也不变）：窗口编号，`zmx attach` 用的就是它。 */
  zmxName: string;
  cwd: string;
  /** 会话启动时跑的命令（认 agent 类型用）。 */
  startCommand: string;
  /** 最后一次输出的时间（毫秒）。 */
  activityMs: number;
  createdMs: number;
  backend: BackendId;
  workerLaunchId?: string;
}

/** 一个窗格。zmx 会话恰好一个窗格（id 是 `zmx:<zmx 会话名>`）。 */
export interface Pane {
  session: string;
  id: string;
  /** `窗口.窗格` 序号；zmx 恒为 `0.0`。 */
  index: string;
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
  tool?: string;
  real?: string;
  recoveryId?: string;
  workerLaunchId?: string;
}

export interface SessionTarget {
  backend: BackendId;
  /** 会话名。 */
  name: string;
  /** zmx 自己的会话名（仅 zmx）。 */
  real?: string;
  workerLaunchId?: string;
  exists: boolean;
}
