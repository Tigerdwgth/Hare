// 「migrate」功能域的简体中文词条（源语言：键与参数以这份为准，见 docs/i18n.md）
// agent 跨机迁移：迁移对话框、会话行的迁移标记、migrations.js 与 useMigrations.js 的提示。
import type { Domain } from '../../types';

export default {
  // ── 状态 → 步骤名（migrations.js 的 MIGRATION_STATE_LABEL） ──
  statePlanning: '规划中',
  statePlanned: '待确认',
  stateBlocked: '无法迁移',
  stateCanceled: '已取消',
  stateFreezing: '冻结',
  stateCopying: '传输',
  stateStarting: '启动',
  stateVerifying: '验证',
  stateFinishing: '收尾',
  stateDone: '已完成',
  stateRollingBack: '回滚中',
  stateRolledBack: '已回滚',
  stateFailed: '失败',

  retryRollback: '重试回滚',
  retryFinish: '重试收尾',

  // ── 会话行的迁移标记（sessionMigrationBadges） ──
  badgePending: '待迁移 → {to}',
  badgeMigrating: '迁移中 → {to}',
  badgeMigratingTitle: '迁移到 {target}：{step}',
  badgeIncoming: '迁入中 ← {from}',
  badgeIncomingTitle: '从 {source} 迁入：{step}',
  badgeFailed: '迁移失败',
  badgeFailedTitle: '迁移到 {target} 失败：{reason}',
  badgeFinishPending: '收尾未完',
  badgeFinishPendingTitle: '迁移收尾未完成：{items}',
  badgeMigratedTo: '已迁到 {to}',
  badgeMigratedToTitle: '已迁到 {target}',
  badgeMigratedFrom: '迁自 {from}',
  badgeMigratedFromTitle: '从 {source} 迁来',

  // ── 要搬的文件种类（FILE_KIND_LABEL） ──
  fileConversation: '对话记录',
  fileBundle: '未推送的提交（bundle）',
  filePatch: '未提交的改动（补丁）',
  fileUntracked: '未跟踪文件',

  // ── 代码同步方式（gitModeText） ──
  gitNone: '不同步代码',
  gitWorktree: '目标仓库里开新 worktree（分支 {branch}）',
  gitReuse: '直接用目标机上的仓库（分支 {branch}，同一提交且干净）',
  gitClone: '在目标机 clone 仓库后开 worktree（分支 {branch}）',

  // ── migration_error 的码（migrationErrorText） ──
  errorNotFound: '迁移记录不存在或无权访问',
  errorDenied: '没有权限（只有会话的主人能迁移）',
  errorBusy: '会话正忙（只有空闲的会话能迁移）',
  errorConflict: '这个对话已经在迁移或有任务在途',
  errorBadState: '当前状态不能这样操作',
  errorBadRequest: '请求不合法',
  errorOffline: '开发机不在线',
  errorUnsupportedDaemon: '那台开发机上的 Hare 版本太旧，不支持迁移',
  errorRateLimited: '操作太频繁，稍后再试',
  errorConnectionLost: '连接断了，没等到结果',

  // ── useMigrations 的提示 ──
  actionFailed: '迁移操作失败：{reason}',

  // ── 迁移对话框（MigrateDialog）：① 选目标机 ──
  dialogLabel: '迁移会话',
  title: '迁移',
  closeTitle: '关闭（Esc）；进行中的迁移不会因此停下',
  closeDialog: '关闭迁移对话框',
  pickTarget: '迁到哪台开发机',
  comparingMachines: '正在比较各台开发机…',
  noCandidates: '没有可迁去的在线开发机',
  targetMachines: '目标开发机',
  cannotMigrateTo: '不能迁过去：{reasons}',
  recommended: '推荐',
  score: '{score} 分',
  startingPlan: '正在发起规划…',
  migrationGone: '这条迁移记录已经不在了',

  // ── ② 计划 ──
  rowCode: '代码',
  rowCodeSync: '代码同步',
  rowRepo: '仓库',
  rowCarried: '带过去',
  rowNotCarried: '不带',
  gitUnpushed: { other: '未推送提交 {count} 个' },
  gitDirty: { other: '未提交改动 {count} 处' },
  gitUntracked: { other: '未跟踪文件 {count} 个' },
  skippedSecrets: { other: '疑似凭据、已跳过 {count} 个：' },
  skippedReason: '（{reason}）',
  filesTitle: { other: '要搬的文件（{count} 个，共 {size}）' },
  sectionLocation: '位置',
  rowSourceDir: '源目录',
  rowTargetDir: '目标目录',
  rowResume: '恢复命令',
  sectionWarnings: '注意',
  warningsLabel: '注意事项',
  sectionBlockers: '无法迁移的原因',
  confirmHint: '确认后会先结束源机上的 agent 进程（对话文件写完），再搬过去、在目标机恢复。',

  // ── ③ 进度与结果 ──
  progressLabel: '迁移进度',
  migratedTo: '已迁到 {location}',
  openNewSession: '打开新会话',
  finishPendingTitle: '收尾还没做完（新会话已在目标机跑起来，不回滚）',
  finishPendingLabel: '未完成的收尾',
  rollingBack: '出错了，正在回滚…',
  rolledBack: '迁移失败，已回滚',
  failedNoRollback: '迁移失败，回滚也没有完成',
  rowFailedAt: '失败在',
  failedStep: '「{step}」：{message}',
  rowSourceSession: '源会话',
  sourceRestored: '已在原窗格恢复',
  sourceNotRestored: '没有恢复',
  rowTargetMachine: '目标机',
  targetCleaned: '本次新建的东西已清理',
  targetNotCleaned: '没有清理',
  manualTitle: '需要手工处理',
  failedHint: '这个对话两边都暂时不能再跑（防止分叉），处理完后点「重试回滚」。',
  eventLog: '过程记录（{count}）',

  // ── 按钮与外层 ──
  cancelMigration: '取消迁移',
  pickAgain: '重新选择目标机',
  cannotConfirm: '有无法迁移的原因，不能确认',
  confirmMigration: '确认迁移',
  targetIs: '目标 {target}',
  planningHint: '正在规划：源机列出要搬的文件，目标机探测目录、agent 版本与登录态…',
  canceledHint: '已取消，什么都没动。',
  // ── 负载高时的建议（RebalanceSuggestions）与查看计划 ──
  rebalance: '机器忙，建议迁走',
  rebalanceRoute: '将 {session} 迁到 {to}',
  preview: '查看迁到 {to} 的计划',
  reasonSeparator: '；',
  errorWithDetail: '{base}（{detail}）',
} as const satisfies Domain;
