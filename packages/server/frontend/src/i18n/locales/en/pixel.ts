// 「pixel」功能域的英文词条：键集合必须与 ../zh-CN/pixel.ts 一致（类型检查会核对）
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/pixel';

const en: DomainShape<typeof zh> = {
  tabOffline: ' (offline)',
  tabFolderCount: { one: '{count} folder', other: '{count} folders' },
  tabSessionCount: { one: '{count} session', other: '{count} sessions' },
  noMachines: 'No dev machines connected yet',
  phasePermission: 'Needs your confirmation',
  phaseDone: 'Done · waiting for you',
  phaseWorking: '{tool} working',
  phaseIdle: 'Idle',
  phaseOffline: 'Offline',
  clickToOpenTerminal: 'Click to open the terminal',
  rosterTitle: 'Sessions',
  rosterButton: 'Sessions {n}',
  rosterExpand: 'Show the session list',
  rosterCollapse: 'Hide the session list',
  rosterEmpty: 'No sessions yet',
  countWaiting: { one: '{count} waiting for you', other: '{count} waiting for you' },
  countWorking: { one: '{count} working', other: '{count} working' },
  toolbarLayout: 'Layout',
  toolbarSettings: 'Settings',
  roomUncategorized: 'Uncategorized',
  roomEmpty: 'Empty room',
  roomMerged: { one: '{count} other folder', other: '{count} other folders' },
};

export default en;
