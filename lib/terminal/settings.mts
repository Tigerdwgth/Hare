// lib/terminal/settings.mts
// config.json 的 terminal 段：用哪个后端新建会话、zmx 的 socket 目录。
//
// 默认后端是 zmx（docs/terminal-backends.md「默认后端与向前兼容」）：没写 terminal.backend 的机器新建会话一律用 zmx；
// 显式写 "tmux" 的机器全部照旧用 tmux。已经存在的会话不看这个配置 —— 在哪个后端就还在哪个。
// 「显式写了」与「吃的默认值」要分得清：找不到 zmx 时两种情况的报错不一样（默认值那种要告诉用户默认已经换成了 zmx）。
//
// 进程内只读一次：后端在 daemon 运行期间不能换（已经开着的 PTY、台账都按启动时的选择建的），改完配置要重启 daemon。
// hook、命令行、MCP 服务是短命进程，每次启动都读到最新的。
import config from '../config.js';
import type { BackendId } from './types.mts';

export const BACKENDS: readonly BackendId[] = ['tmux', 'zmx'];
export const DEFAULT_BACKEND: BackendId = 'zmx';

export interface TerminalSettings {
  /** 新建会话用的后端。 */
  backend: BackendId;
  /** config.json 里显式写了 terminal.backend（false = 吃的默认值 zmx）。 */
  explicit: boolean;
  /** zmx 的 socket 目录；空串 = 默认的 <HARE_HOME|~/.hare>/zmx。 */
  zmxSocketDir: string;
}

/** config.json 里 terminal 段的形状（都可省略）。 */
interface TerminalConfigSection {
  backend?: string;
  zmx?: { socketDir?: string };
}

let cached: TerminalSettings | null = null;

const isBackendId = (value: string): value is BackendId => (BACKENDS as readonly string[]).includes(value);

/** 配置里写了不认识的后端直接报错，不猜、不退回 tmux。 */
export function terminalSettings(): TerminalSettings {
  if (cached) return cached;
  // 默认值看合并后的配置（defaultConfig 里就是 zmx），「显式」只看配置文件原文
  const section: TerminalConfigSection = (config.loadConfig() as { terminal?: TerminalConfigSection }).terminal || {};
  const raw: TerminalConfigSection = (config.readRawConfig() as { terminal?: TerminalConfigSection }).terminal || {};
  const backend = section.backend || DEFAULT_BACKEND;
  if (!isBackendId(backend)) {
    throw new Error(`config.json 的 terminal.backend 只能是 ${BACKENDS.join(' / ')}，现在是 ${JSON.stringify(backend)}`);
  }
  cached = { backend, explicit: !!raw.backend, zmxSocketDir: section.zmx?.socketDir || '' };
  return cached;
}

/** 测试改完 config.json 后调（相当于重启进程）。 */
export function _resetForTest(): void {
  cached = null;
}
