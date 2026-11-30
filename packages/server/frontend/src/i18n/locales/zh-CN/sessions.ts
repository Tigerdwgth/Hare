// 「sessions」功能域的简体中文词条（源语言：键与参数以这份为准，见 docs/i18n.md）
// 侧栏的会话列表：页签、置顶组、项目文件夹、开发机分组、会话行、右键菜单、历史、共享窗口、状态灯。
import type { Domain } from '../../types';

export default {
  // ── 页签 ──
  tabSessions: '会话',
  tabHistory: '历史',
  tabFiles: '目录',

  // ── 状态灯三态（桌面与手机共用） ──
  lightWorking: '工作中',
  lightIdle: '空闲',
  lightAsk: '等你回答',

  // ── 右键菜单 ──
  menuPin: '📌 置顶',
  menuUnpin: '取消置顶',
  menuViewMessages: '✉ 查看消息',
  menuAssignTask: '📋 派任务给它…',
  menuWorker: '接活',
  menuWorkerOn: '接活 ✓',
  menuMigrating: '🚚 迁移中…',
  menuMigrateTo: '🚚 迁移到…',
  menuShare: '共享窗口…',
  menuRename: '✎ 重命名',
  menuUnfile: '↳ 移出文件夹',
  menuNewSubfolder: '＋ 新建子文件夹',
  menuDeleteFolder: '🗑 删除文件夹',
  deleteFolderConfirm: '删除该文件夹？里面的会话和子文件夹会移到上一级',
  copyConversationId: '⧉ 复制对话 ID（{id}）',
  copyConversationPrompt: '浏览器拒绝了复制，请手动复制对话 ID：',

  // ── 会话行 ──
  taskBadgeTitle: '正在做 {tasks}（点击在看板上打开）',
  restoring: '恢复中…',
  sharedBy: '由 {user} 共享',
  sharedBadge: '共享',
  ownerTitle: '归属：{owner}',
  unownedTitle: '无主会话：仅管理员可见，建议转交给使用者',
  unowned: '无主',
  unpinTitle: '取消置顶',
  unpinAria: '取消置顶 {title}',
  closeTabTitle: '关闭此 Tab（不杀进程）',
  stopTitle: '停止此 session',
  stopAria: '停止 {target}',
  machineChipTitle: '开发机 {machine}',

  // ── 分组标题 ──
  groupSessions: { other: '{count} 会话' },
  groupWorking: { other: '{count} 工作中' },
  current: '当前',
  expandPinned: '展开置顶',
  collapsePinned: '收起置顶',
  pinnedTitle: '置顶的会话（可来自不同开发机）',
  pinnedHeading: '置顶',
  currentInPinned: '当前会话在置顶组里',
  expandProjects: '展开项目文件夹',
  collapseProjects: '收起项目文件夹',
  projectsTitle: '项目文件夹：一个文件夹里可以放不同开发机上的会话',
  projectsHeading: '项目文件夹',
  projectFilterTitle: '只显示 {machine} 上的会话（侧栏顶部选「所有开发机」看全部）',
  projectFilter: '仅 {machine}',
  currentInProjects: '当前会话在项目文件夹里',
  newFolder: '新建文件夹',
  /** 新建文件夹时的默认名字（会存到 relay 上，就是这个文件夹的名字） */
  newFolderName: '新文件夹',
  folderAria: '文件夹 {name}',
  projectsEmpty: '还没有文件夹。点右边的 ＋📁 新建，再把任意开发机上的会话拖进来',
  projectsHidden: { other: '另有 {count} 个会话在其他开发机上（顶部选「所有开发机」查看）' },
  dropToRoot: '拖到这里移到最外层',
  dropToUnfile: '拖到这里移出文件夹',
  expandMachine: '展开开发机 {machine}',
  collapseMachine: '收起开发机 {machine}',
  currentMachineTitle: '当前会话所在开发机',
  ownerSelf: '{owner}（我）',
  expandOwner: '展开用户 {owner}',
  collapseOwner: '收起用户 {owner}',
  ownerSessionsTitle: '{owner} 的会话',
  currentInGroup: '当前会话在这组里',
  noRunning: '无运行中 session',

  // ── 历史 ──
  emptySession: '空会话',
  launchCodexTitle: '在此目录启动 codex',
  historyNew: '▶ 新建',
  historyResume: '↩ 恢复',
  historyDeleteTitle: '删除此 session',
  historyDelete: '✕ 删除',
  noHistory: '无历史 session',

  // ── git 标记的悬停提示 ──
  gitRepo: '仓库：{name}（{root}）',
  gitDetached: '分离头指针：{head}',
  gitBranch: '分支：{branch}',
  gitWorktree: '工作树：{name}（{root}）',

  // ── 停止会话 ──
  stopPromptTool: '确定停止「{target}」？里面运行的 {tool} 进程将被终止。',
  stopPrompt: '确定停止「{target}」？里面运行的进程将被终止。',
  stopFailed: '停止失败：{reason}',
  stopMachineOffline: '开发机不在线',
  unknownError: '未知错误',

  // ── 消息徽标 ──
  badgeUnreadTitle: { other: '{count} 条会话间消息未读' },
  badgeUnreadAria: { other: '{count} 条未读消息' },
  badgeAwaitingTitle: '有已送达、等回复的对话',
  badgeAwaitingAria: '等回复',
  badgeQueuedTitle: { other: '{count} 条消息排队中' },
  badgeQueuedReasonsTitle: { other: '{count} 条消息排队中：{reasons}' },
  /** 排队原因之间的分隔 */
  badgeReasonSeparator: '；',
  badgeQueuedAria: '有排队中的消息',

  // ── 共享窗口 ──
  sharingTitle: '共享窗口',
  sharingCloseAria: '关闭共享设置',
  sharingHint: '共享用户可以查看并操作这个终端。窗口仍归原所有者，共享设置由所有者或管理员管理。',
  sharingLoading: '正在读取…',
  sharingLoadFailed: '读取共享名单失败',
  sharingUpdateFailed: '更新共享失败',
  sharingNone: '尚未共享给其他用户',
  sharingUnshareAria: '取消共享给 {user}',
  sharingUnshare: '取消共享',
  sharingShareWith: '共享给',
  sharingPickUser: '选择用户',
  sharingShare: '共享',
} as const satisfies Domain;
