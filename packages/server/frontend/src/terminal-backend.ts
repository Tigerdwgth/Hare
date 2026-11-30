// 会话托管在哪个终端后端里（开发机侧说明见仓库 docs/terminal-backends.md）。
//
// 开发机在 active_sessions 里只给**非 tmux** 的会话带 backend 字段（现在只有 'zmx'）；没有这个字段的就是 tmux
// —— 旧开发机、旧 relay 发来的会话一律按 tmux 处理，界面与从前一样。
// zmx 不做窗口 / 分屏：zmx 会话的分屏工具条整条禁用，并在提示里说明原因（开发机侧也会明确拒绝）。

import { t } from './i18n';

export type TerminalBackend = 'tmux' | 'zmx';

/** 会话列表项里与后端有关的那个字段（其余字段这里不关心）。 */
export interface BackendTagged {
  backend?: string | null;
}

/** 会话在哪个后端：只认得 'zmx'，其余（含缺省）都是 tmux。 */
export function sessionBackend(session: BackendTagged | null | undefined): TerminalBackend {
  return session?.backend === 'zmx' ? 'zmx' : 'tmux';
}

/** 后端支不支持分屏（新建 / 切换 / 删除分屏）。 */
export function supportsSplit(backend: TerminalBackend): boolean {
  return backend === 'tmux';
}

/** 会话行上的后端小标记；tmux 会话不显示（与从前一样）。 */
export function backendBadge(session: BackendTagged | null | undefined): { label: string; title: string } | null {
  if (sessionBackend(session) !== 'zmx') return null;
  return { label: 'zmx', title: t('terminal.zmxBadgeTitle') };
}

export interface SplitToolbarInput {
  /** 有没有激活的终端。 */
  hasTerminal: boolean;
  /** 到服务器的 WebSocket 通着没有。 */
  wsReady: boolean;
  backend: TerminalBackend;
}

/**
 * 分屏工具条的可用性与禁用时的统一提示（9 个按钮同一个条件）。
 * enabled 为 true 时 reason 是 null，按钮用各自的说明文字。
 */
export function splitToolbarState({ hasTerminal, wsReady, backend }: SplitToolbarInput): { enabled: boolean; reason: string | null } {
  if (!hasTerminal) return { enabled: false, reason: t('terminal.splitNeedsTerminal') };
  if (!supportsSplit(backend)) return { enabled: false, reason: t('terminal.splitZmxUnsupported') };
  // 没连上时按钮置灰，提示沿用从前的写法（与有终端但未连上时的旧行为一致）
  if (!wsReady) return { enabled: false, reason: t('terminal.splitNeedsTerminal') };
  return { enabled: true, reason: null };
}
