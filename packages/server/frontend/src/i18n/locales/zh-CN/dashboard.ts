// 「dashboard」功能域的简体中文词条（源语言：键与参数以这份为准，见 docs/i18n.md）
// 桌面版主框架：侧栏顶部与工具栏、折叠窄条、视图切换、顶栏（提示音 / 主题 / 模型）、空状态、行内提示。
import type { Domain } from '../../types';

export default {
  launchPending: '正在启动…',
  sessionStopped: '会话已停止',
  sessionRenamed: '会话已重命名',
  sessionMoved: '会话已移动',
  messagingFailed: '消息操作失败：{reason}',
  migrationFailed: '迁移失败：{reason}',
  launchOffline: '开发机 {name} 已离线',
  launchTimeout: '开发机 {name} 没有回应，会话可能没起来。可以重试。',
  // ── 侧栏 ──
  expandSidebar: '展开侧边栏',
  collapseSidebar: '折叠侧边栏',
  messagesTitle: '会话间消息（agent 之间互发的消息）',
  messages: '消息',
  messagesUnreadAria: { other: '消息，{count} 条未读' },
  changePassword: '修改密码',
  addUser: '添加用户',
  settingsTitle: '设置（账号 / 外观 / 通知 / 开发机负载）',
  settings: '设置',
  machinesTitle: '开发机（装机邀请码 / 撤销 / 信任共用账号）',
  machines: '开发机',
  logoutConfirm: '退出登录？下次打开要重新输密码。',
  logout: '退出登录',
  machinePreferenceFailed: '无法读取或保存本地偏好；本次选择仍可使用。（PREFERENCE_STORAGE_FAILED）',
  pickMachine: '选择开发机',

  // ── 折叠窄条 ──
  railExpandTo: '展开侧栏，看「{name}」',
  /** 窄条里「消息」按钮的名字（按钮只有 42px 宽） */
  railMessages: '消息',
  railMessagesUnread: { other: '会话间消息（{count} 条未读）' },
  railMessagesTitle: '会话间消息',

  // ── 视图切换 ──
  viewSwitch: '视图切换',
  viewTerminal: '终端',
  /** 窄条里「终端」按钮的名字（按钮只有 42px 宽） */
  viewTerminalRail: '终端',
  viewPixel: '像素',
  viewUsage: '用量',
  viewTasks: '看板',
  docs: '文档',
  docsClose: '收起右侧面板',
  docsOpen: '在终端右侧打开文档、看板和项目文件夹',
  docsNeedSession: '先打开一个会话',
  docsResize: '拖动调整宽度，双击回到一半',
  docsPanelResize: '文档面板宽度：拖动或用左右方向键调整',
  sidebarResize: '侧栏宽度：拖动或用左右方向键调整，双击恢复默认',

  openSidebar: '打开侧栏',

  // ── 顶栏 ──
  hideOthersOnTitle: '当前：只看我的会话。服务端已停止下发他人会话的列表、终端数据与提示音（无主会话仍显示）。点击查看全部',
  hideOthersOffTitle: '当前：查看全部会话（管理员视图）。点击隐藏其他用户的会话',
  onlyMine: '只看我的',
  allSessions: '全部会话',
  soundOnTitle: '提示音：开（只影响此浏览器，点此静音）',
  soundOffTitle: '提示音：关（只影响此浏览器，点此开启）',
  toLight: '切换到日间模式',
  toDark: '切换到夜间模式',
  awaitingSession: '正在连接会话',
  modelSwitch: '切换到 {model}',

  // ── 空状态 ──
  emptyTitle: '选择或新建会话',
  emptyHint: '从左侧选择会话，也可以从目录启动',
  emptyHintTabs: '从上方的标签选择会话',

  // ── 行内提示 ──
  newBuild: '前端有新版本已上线',
  notConnected: '还没连上服务器，稍后再试',
  renameFailed: '重命名失败：{reason}',
  folderFailed: '文件夹操作失败：{reason}',
  terminalFailed: '终端操作失败：{reason}',
  unknownError: '未知错误',
  sessionGone: '这个会话已经不在了',
  migratedNotListed: '新会话还没出现在列表里，稍等几秒再试',
  passwordChanged: '密码已修改，其他设备需要重新登录',
  deepLinkSearching: '正在 {machine} 上找会话「{session}」…',
  deepLinkNoSession: '没找到会话「{session}」：可能已经关掉，或不属于你',
  deepLinkOffline: '开发机「{machine}」不在线，打不开会话「{session}」',
  noticeDismissTitle: '点一下关掉',
  noticeCloseAria: '关闭提示',
  noticeCloseTitle: '关掉',

  // ── 懒加载面板 ──
  staleBuild: '这个页面的文件已在线上更新，当前标签页还是旧版本',
  reloadPage: '页面已更新，点此刷新',
  chunkLoadFailed: '懒加载分块加载失败：{reason}',
} as const satisfies Domain;
