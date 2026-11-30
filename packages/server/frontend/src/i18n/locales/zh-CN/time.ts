// 时间与大小的格式（源语言）。由 i18n/format.ts 使用，组件一般不直接取这些键。
import type { Domain } from '../../types';

export default {
  justNow: '刚刚',
  never: '从未',
  minutesAgo: { other: '{count} 分钟前' },
  hoursAgo: { other: '{count} 小时前' },
  daysAgo: { other: '{count} 天前' },
  /** 紧凑形式（会话列表右侧那一小列） */
  shortJustNow: '刚刚',
  shortMinutes: '{count}m',
  shortHours: '{count}h',
  shortDays: '{count}d',
  /** 时长（「在这一列待了多久」） */
  durationMinutes: { other: '{count} 分钟' },
  durationHours: { other: '{count} 小时' },
  durationDays: { other: '{count} 天' },
  durationSeconds: { other: '{count} 秒' },
} as const satisfies Domain;
