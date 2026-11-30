// 用量面板：Claude Code / Codex / OpenCode 的花费与 token（源语言，见 docs/i18n.md）
import type { Domain } from '../../types';

export default {
  last7Days: '近 7 天',
  last30Days: '近 30 天',
  allTime: '全部',
  scopeAll: '👥 全员',
  scopeSelf: '👤 仅我',
  scopeAllTitle: '当前：全员用量',
  scopeSelfTitle: '当前：只看自己',
  loadFailed: '加载失败：{error}',
  totalCost: '总花费',
  users: { other: '{count} 位用户' },
  days: { other: '{count} 天' },
  totalTokens: '总 Token',
  tokenBreakdown: '输出 {output} · 缓存读 {cacheRead}',
  /** command 是 <code>hare --usage-report</code> */
  empty: '还没有用量数据。在开发机上跑 {command} 上报一次。',
  byUser: '按用户',
  daily: '每日走势',
  byModel: '按模型',
} as const satisfies Domain;
