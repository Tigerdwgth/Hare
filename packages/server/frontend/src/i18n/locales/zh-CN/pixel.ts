// 「pixel」功能域的简体中文词条：像素小镇（机器标签页、会话列表、小人名牌、房间名牌、工具条）（源语言，见 docs/i18n.md）
import type { Domain } from '../../types';

export default {
  // 机器标签页（PixelView）
  tabOffline: '（离线）',
  tabFolderCount: { other: '{count} 个目录' },
  tabSessionCount: { other: '{count} 个会话' },
  noMachines: '还没有开发机连上来',
  // 会话的工作阶段（名牌、会话列表、悬停卡片共用）
  phasePermission: '等你确认',
  phaseDone: '完成 · 等你',
  phaseWorking: '{tool} 工作中',
  phaseIdle: '空闲',
  phaseOffline: '离线',
  clickToOpenTerminal: '点击打开终端',
  // 会话列表（SessionRoster）
  rosterTitle: '会话',
  rosterButton: '会话 {n}',
  rosterExpand: '展开会话列表',
  rosterCollapse: '收起会话列表',
  rosterEmpty: '还没有会话',
  countWaiting: { other: '{count} 个等你' },
  countWorking: { other: '{count} 个工作中' },
  // 底部工具条（BottomToolbar）
  toolbarLayout: '布局',
  toolbarSettings: '设置',
  // 房间名牌：生成器自己起名的几种房间（分类文件夹的房间用文件夹名，不翻译）
  roomUncategorized: '未分类',
  roomEmpty: '空房间',
  roomMerged: { other: '其他 {count} 个分类' },
} as const satisfies Domain;
