// 「dashboard」功能域的简体中文词条（源语言：键与参数以这份为准，见 docs/i18n.md）
// 桌面版主框架：侧栏顶部与工具栏、折叠窄条、视图切换、顶栏（分屏 / 提示音 / 主题 / 模型）、空状态、行内提示。
import type { Domain } from '../../types';

export default {
  // ── 侧栏 ──
  expandSidebar: '展开侧边栏',
  collapseSidebar: '折叠侧边栏',
  connected: '已连接',
  connecting: '连接中…',
  messagesTitle: '会话间消息（agent 之间互发的消息，只读）',
  messages: '消息',
  messagesUnreadAria: { other: '消息，{count} 条未读' },
  messagesButton: '消息',
  changePassword: '修改密码',
  addUser: '添加用户',
  settingsTitle: '设置（账号 / 外观 / 通知 / 开发机负载）',
  settings: '设置',
  machinesTitle: '开发机（装机邀请码 / 撤销 / 信任共用账号）',
  machines: '开发机',
  logoutConfirm: '退出登录？下次打开要重新输密码。',
  logout: '退出登录',
  machineScope: '新建会话 · 历史 · 目录的开发机',
  pickMachine: '选择开发机',
  allMachines: '所有开发机',
  machineOption: { other: '{name}（{count} 个会话）' },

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
  viewPreview: '预览',
  docs: '文档',
  docsClose: '关闭文档面板',
  docsOpen: '在终端旁边打开这个会话所在项目的核心文档',
  docsNeedSession: '先打开一个会话',
  docsResize: '拖动调整文档面板宽度',

  // ── 分屏 ──
  splitNew: '新建',
  splitSwitch: '切换',
  splitNewUp: '在当前窗格上侧新建分屏',
  splitNewDown: '在当前窗格下侧新建分屏',
  splitNewLeft: '在当前窗格左侧新建分屏',
  splitNewRight: '在当前窗格右侧新建分屏',
  selectPaneUp: '切换到上边的分屏',
  selectPaneDown: '切换到下边的分屏',
  selectPaneLeft: '切换到左边的分屏',
  selectPaneRight: '切换到右边的分屏',
  killPaneTitle: '删除当前分屏（窗格内运行的进程会一起结束；只剩一个窗格时不允许删）',
  killPaneAria: '删除当前分屏',
  openSidebar: '打开侧栏',
  killPaneConfirm: '删除当前分屏？该窗格内正在运行的进程会一起结束。',
  splitNeedsTerminal: '请先点一个终端，再分屏',
  splitNotConnected: '还没连上服务器，无法分屏',
  splitFailed: 'tmux 分屏失败：{reason}',
  killPaneFailed: '删除分屏失败：{reason}',

  // ── 顶栏 ──
  hideOthersOnTitle: '当前：只看我的会话。服务端已停止下发他人会话的列表、终端数据与提示音（无主会话仍显示）。点击查看全部',
  hideOthersOffTitle: '当前：查看全部会话（管理员视图）。点击隐藏其他用户的会话',
  onlyMine: '只看我的',
  allSessions: '全部会话',
  soundOnTitle: '提示音：开（只影响这台机器的浏览器，点此静音）',
  soundOffTitle: '提示音：关（只影响这台机器的浏览器，点此开启）',
  toLight: '切换到日间模式',
  toDark: '切换到夜间模式',
  modelNeedsSession: '先打开一个 claude 会话',
  modelOnlyClaude: '只有 claude 会话能切换模型（当前终端是 {tool}）',
  modelSwitch: '切换模型为 {model}（向当前终端发送 /model {model}）',

  // ── 空状态 ──
  emptyTitle: '选择 Session 或新建终端',
  emptyHint: '从左侧面板选择，或点击"目录" Tab',

  // ── 行内提示 ──
  newBuild: '前端有新版本已上线',
  notConnected: '还没连上服务器，稍后再试',
  renameFailed: '重命名失败：{reason}',
  folderFailed: '文件夹操作失败：{reason}',
  terminalFailed: '终端操作失败：{reason}',
  unknownError: '未知错误',
  deleteSessionConfirm: '确定删除此 session？',
  sessionGone: '这个会话已经不在了',
  migratedNotListed: '新会话还没出现在列表里，稍等几秒再试',
  passwordChanged: '密码已修改，其他设备需要重新登录',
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
