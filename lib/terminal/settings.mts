// lib/terminal/settings.mts
// config.json 的 terminal 段：用哪个后端新建会话、zmx 的 socket 目录。
//
// 进程内只读一次：后端在 daemon 运行期间不能换（已经开着的 PTY、台账都按启动时的选择建的），改完配置要重启 daemon。
// hook、命令行、MCP 服务是短命进程，每次启动都读到最新的。
import config from '../config.js';
import type { BackendId } from './types.mts';

export const BACKENDS: readonly BackendId[] = ['tmux', 'zmx'];

export interface TerminalSettings {
  /** 新建会话用的后端。 */
  backend: BackendId;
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
  const section: TerminalConfigSection = (config.loadConfig() as { terminal?: TerminalConfigSection }).terminal || {};
  const backend = section.backend || 'tmux';
  if (!isBackendId(backend)) {
    throw new Error(`config.json 的 terminal.backend 只能是 ${BACKENDS.join(' / ')}，现在是 ${JSON.stringify(backend)}`);
  }
  cached = { backend, zmxSocketDir: section.zmx?.socketDir || '' };
  return cached;
}

/** 测试改完 config.json 后调（相当于重启进程）。 */
export function _resetForTest(): void {
  cached = null;
}
