// Usage: spending and tokens of Claude Code, Codex and OpenCode. The key set must match ../zh-CN/usage.ts
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/usage';

const en: DomainShape<typeof zh> = {
  byMachine: "By machine",
  byHarness: "By harness",
  today: "Today",
  custom: "Custom",
  since: "From",
  until: "To",
  machines: "Machines",
  allMachines: "All machines",
  selectedMachines: {"one": "{count} selected", "other": "{count} selected"},
  topMachine: "Top machine by cost",
  topHarness: "Top harness by cost",
  subtitle: "Track spending and tokens across dev machines",
  refresh: "Refresh",
  grouping: "Group by",
  range: "Date range",
  online: "Online",
  offline: "Offline",
  invalidDates: "Choose valid dates, with the start on or before the end.",
  selectedRange: "Selected date range · USD",
  last7Days: 'Last 7 days',
  last30Days: 'Last 30 days',
  allTime: 'All time',
  scopeAll: 'Everyone',
  scopeSelf: 'Only me',
  scopeAllTitle: 'Showing: everyone\'s usage',
  scopeSelfTitle: 'Showing: only your usage',
  loadFailed: 'Could not load usage: {error}',
  totalCost: 'Total cost',
  totalTokens: 'Total tokens',
  tokenBreakdown: 'Output {output} · cache read {cacheRead}',
  empty: 'No usage data yet. Run {command} on a dev machine to report once.',
  byUser: 'By user',
  daily: 'Daily trend',
  byModel: 'By model',
};

export default en;
