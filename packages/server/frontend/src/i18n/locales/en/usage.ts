// Usage: spending and tokens of Claude Code, Codex and OpenCode. The key set must match ../zh-CN/usage.ts
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/usage';

const en: DomainShape<typeof zh> = {
  last7Days: 'Last 7 days',
  last30Days: 'Last 30 days',
  allTime: 'All time',
  scopeAll: '👥 Everyone',
  scopeSelf: '👤 Only me',
  scopeAllTitle: 'Showing: everyone\'s usage',
  scopeSelfTitle: 'Showing: only your usage',
  loadFailed: 'Could not load usage: {error}',
  totalCost: 'Total cost',
  users: { one: '{count} user', other: '{count} users' },
  days: { one: '{count} day', other: '{count} days' },
  totalTokens: 'Total tokens',
  tokenBreakdown: 'Output {output} · cache read {cacheRead}',
  empty: 'No usage data yet. Run {command} on a dev machine to report once.',
  byUser: 'By user',
  daily: 'Daily trend',
  byModel: 'By model',
};

export default en;
