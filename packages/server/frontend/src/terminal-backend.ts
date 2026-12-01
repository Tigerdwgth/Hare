// 会话托管在哪个终端后端里（开发机侧说明见仓库 docs/terminal-backends.md）。
//
// 开发机在 active_sessions 里只给**非 tmux** 的会话带 backend 字段（现在只有 'zmx'）；没有这个字段的就是 tmux
// —— 旧开发机、旧 relay 发来的会话一律按 tmux 处理，界面与从前一样。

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

/** 会话行上的后端小标记；tmux 会话不显示（与从前一样）。 */
export function backendBadge(session: BackendTagged | null | undefined): { label: string; title: string } | null {
  if (sessionBackend(session) !== 'zmx') return null;
  return { label: 'zmx', title: t('terminal.zmxBadgeTitle') };
}
