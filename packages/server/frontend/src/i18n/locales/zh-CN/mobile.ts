// 「mobile」功能域的简体中文词条（源语言：键与参数以这份为准，见 docs/i18n.md）
// 手机版（/m，src/mobile/）：顶栏、会话列表与底部面板、终端与键盘条、任务看板、消息、项目文档。
import type { Domain } from '../../types';

export default {
  // ── 顶栏与连接状态（MobileShell） ──
  sessionList: '会话列表',
  nextWaiting: { other: '到下一个等你的会话（{count} 个）' },
  projectPage: '项目 {name}',
  toggleTheme: '切换主题',
  tapToReconnect: '点这里重连',
  notConnectedRetry: '还没连上服务器，稍后再试',

  // ── 在 Hare app 里打开（native/） ──
  appNoReply: 'Hare app 没有应答',
  appNoReplyHint: '登录信息由 app 保管，连不上它就不能继续。先重试；还不行就关掉 app 再打开。（{reason}）',
  appTicketNotSaved: 'app 没能保存登录信息，下次打开要重新登录。（{error}）',
  shareTitle: '发到哪个会话？',
  shareHint: '文字放进输入框，文件传到开发机，都不会自动发送',
  shareReadFailed: '没读到分享的内容，请再选一次。（{error}）',
  appTicketNotCleared: '已退出登录，但 app 里存的登录信息没删掉。请重新打开 app 再退出一次。（{error}）',

  // ── 会话列表（MobileSessionList） ──
  noOnlineMachines: '没有在线的开发机',
  launchCommand: '启动命令',
  workDirLabel: '工作目录（开发机上的绝对路径）',
  launchHere: '在这里启动',
  folderActionsAria: '文件夹操作 {name}',
  machineTitle: '开发机 {machineId}',
  closeTabKeepProcess: '关闭标签（不杀进程）',
  closeTab: '关闭标签',
  sessionActionsAria: '会话操作',
  sessionsHeader: '会话 {count}',
  newSessionButton: '新建',
  collapseNewSession: '收起',
  expandPinned: '展开置顶',
  collapsePinned: '收起置顶',
  emptyFolder: '空文件夹 —— 点会话行尾的「会话操作」，选「移动到文件夹」放东西进来',

  // ── 会话 ⋯ 面板 ──
  pinHint: '放到列表最上面，换开发机也看得到',
  unpinHint: '回到所在开发机的列表里',
  moveToFolderEllipsis: '移动到文件夹…',
  projectDocs: '项目文档',
  projectDocsHint: '这个会话所在项目的 README、CLAUDE.md、docs/ 等',
  stopSession: '停止会话',
  stopSessionHint: '结束会话中运行的程序',

  // ── 文件夹 ⋯ 面板、目标选择、输入面板 ──
  newSubfolder: '在里面新建子文件夹',
  moveToEllipsis: '移动到…',
  deleteFolderHint: '里面的东西挪到上一层',
  folderSessionCount: { other: '{count} 个会话' },
  leaveFolder: '不放进文件夹（回到未归类列表）',
  moveFolderTo: '把文件夹移动到',
  topLevel: '最外层',
  createInside: '建在「{name}」里',
  createAtTop: '建在最外层，哪台开发机上的会话都能放进来',
  folderName: '文件夹名',
  createConfirm: '创建',
  renameSession: '重命名会话',
  sessionIdLabel: '会话标识 {name}',
  sessionName: '会话名',
  renameFolder: '重命名文件夹',

  // ── 键盘条（MobileKeyBar）：按钮上的字要短，title 里讲清楚 ──
  keyUp: '上方向键',
  keyDown: '下方向键',
  keyLeft: '左方向键',
  keyRight: '右方向键',
  keyShiftLeft: 'Shift+左方向键（回答 Codex 问题）',
  ctrlCTitle: 'Ctrl+C（中断当前命令）',
  resumeTitle: '向终端发送「继续」+ 回车',
  keyClipboardFiles: '剪贴板与文件',
  imageKey: '图片',
  imageTitle: '从相册选图上传到这台开发机，并把路径敲进终端',
  copyTitle: '复制选中的文字，未选中时复制终端内容',
  copyCommandTitle: '长按选中命令，再将它拼成一行复制',
  pasteTitle: '将剪贴板内容粘贴到终端',
  directKey: '直连',
  directHint: '每个按键直接发给终端',
  directOnTitle: '按键直达终端，点此切回输入框模式',
  directOffTitle: '输入框模式，点此将每个按键直接发给终端',

  // ── 终端（MobileTerminal）：提示条、手动复制 / 粘贴面板、输入框 ──
  uploadWaiting: '连上之后就传 {name}…',
  emptySelection: '选中的地方是空的',
  dropToUpload: '松手上传到这台开发机',
  copyBlockedTitle: '浏览器挡住了自动复制',
  copyBlockedHint: '长按下面的文字，选中后点「拷贝」。',
  copyTextAria: '待复制的内容',
  pasteBlockedTitle: '浏览器不让网页读剪贴板',
  pasteBlockedHint: '长按下面的输入框粘贴，再点「发送到终端」。',
  pasteTextAria: '要粘贴到终端的内容',
  sendToTerminal: '发送到终端',
  composerDirect: '直连模式：按键直达终端',
  copiedSelection: '已复制选中内容',
  copiedTerminal: '已复制终端内容',
  selectCommandFirst: '先长按命令的任意一行选中它，再点「复制命令」',
  copiedCommand: '已复制命令',

  // ── 提问（MobileQuestions） ──
  hideHeader: '收起顶栏',
  showHeader: '展开顶栏',

  // ── 项目文档（MobileDocs） ──
  docsBackToList: '‹ 清单',
  closeDocs: '关闭项目文档',
  docsLoading: '加载中…',
  docsListFailed: '文档清单读取失败：{error}',
} as const satisfies Domain;
