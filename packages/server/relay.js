// packages/server/relay.js
const { FeishuSync } = require('./feishu-sync.mts');
const { randomUUID } = require('node:crypto');
const { WebSocketServer } = require('ws');
const { verifyToken } = require('./auth');
const owners = require('./session-owners');
const pins = require('./session-pins');
const projectFolders = require('./session-folders.mts');
const machineTokens = require('./machine-tokens');
const { AgentMessaging, projectOne, canSeeMessage } = require('./agent-messaging');
const { SessionShows } = require('./session-show.mts');
const path = require('node:path');
const { AccountQuotaStore, parseQuotaSnapshot } = require('./account-quota.mts');
const identity = require('./agent-identity');
const { AgentTasks, BROWSER_TYPES: TASK_BROWSER_TYPES } = require('./agent-tasks');
const { PROJECT_PAGE_FEATURE } = require('./task-project.mts');
const { TASK_DOCUMENT_FEATURE } = require('./task-document.mts');
const projectPages = require('./project-pages.mts');
const { PROJECT_DOCS_FEATURE, PROJECT_MAIN_FEATURE, PROJECT_FEISHU_FEATURE } = require('./project-pages-http.mts');
const { WorkerSpawns } = require('./worker-spawns.mts');
const { sanitizeStats, recordPressure, AGENT_KINDS } = require('./placement');
const { AgentMigrations, BROWSER_TYPES: MIGRATION_BROWSER_TYPES } = require('./migrations');
const { SessionNotifier } = require('./session-notifier');
const notifyDelivery = require('./notify-delivery');
const notifyStore = require('./notify-store');
const { NotifyStreams, NOTIFY_STREAM_PATH, NOTIFY_STREAM_FEATURE } = require('./notify-stream.mts');
const { sanitizeTmuxName } = require('../../lib/messaging/protocol');
const { LocalDocs } = require('./local-docs.mts');
const { loadConfig } = require('../../lib/config');
const { httpsOrigin } = require('../../lib/https-entry.mts');
const { OpenPages, pageOrigin } = require('./open-pages.mts');
const sitePreview = require('./site-preview.mts');
const { DirectTerminals, DIRECT_FEATURE, RELAY_FEED_CAPABILITY } = require('./direct-terminal.mts');
const { SessionListSender, applySessionDelta, SESSION_DELTA_CAPABILITY } = require('../../lib/session-delta.mts');
const { parseLaunchOptions } = require('../../lib/launch-options.mts');
const versionInfo = require('../../lib/version-info.mts');
// 流量统计（docs/traffic-stats.md）：只记方向 / 类型 / 字节数 / 机器 / 用户，不记内容
const { createTrafficMeter } = require('./traffic-stats.mts');
const { rejectUpgrade } = require('../../lib/http-proxy.mts');

/** WebSocket 单帧上限（attachToHttpServer 里说明怎么定的）。 */
const MAX_WS_PAYLOAD = 32 * 1024 * 1024;

/** 一个浏览器积着没发出去的字节超过这么多就断开：它不读、又一直回 pong 时，relay 的内存会被占满。大于最大的单条回执。 */
const MAX_BROWSER_BACKLOG = 64 * 1024 * 1024;

const DAEMON_INFO_FIELDS = ['version', 'commit', 'source', 'node', 'platform', 'arch', 'backend'];

/**
 * register 里 daemon 自报的版本信息（docs/install.md 第 10 节）：只留认识的字段、只要短字符串。
 * 旧 daemon 不报，为 null。
 */
function sanitizeDaemonInfo(info) {
  if (!info || typeof info !== 'object') return null;
  const out = {};
  for (const key of DAEMON_INFO_FIELDS) {
    const v = info[key];
    out[key] = typeof v === 'string' && v.length <= 80 ? v : null;
  }
  return out;
}

// 会话对象的 id 字段名不统一：sessionId 为准，旧数据用 id。
function sessionIdOf(s) {
  return s?.sessionId || s?.id || null;
}

// ── 浏览器 → relay 的鉴权策略表 ────────────────────────────────
// 每种浏览器可发的消息类型都必须在这里登记，**没登记的一律丢弃**。
// 用白名单 Set「列进来的才查」是反的：那样下一个新增的消息类型默认免鉴权。
//   session: 取出要校验归属的 sessionId
//   folders: 取出要校验的项目文件夹 id 列表：必须是**这个人自己的**文件夹（null/undefined = 根级 / 不归类，人人可用）
//   claimSession: 该会话在开发机上还不存在时视为新建，认领归属而不是拒绝
//   open: 尚未按归属收口的通道，显式声明开放（见 README「待实现」），而不是靠遗漏放行
//   ownerOnly: 只有会话主人（或管理员，受「隐藏他人会话」约束）能做 —— 共享是让人一起看、一起敲，
//     停掉进程的权限由 owners.canControl 单独判定
//   noMachine: 不指向某一台开发机的消息；其余类型的 machineId 必须是非空字符串
//   taskBoard: 任务看板请求（docs/agent-tasks.md 3.3 节）：归属按 task.owner 判，判在 agent-tasks.js；
//     被拒一律回 task_error（不回 pty_error —— 它带 sessionId，前端会关掉终端标签）
//   task: 取出要校验归属的 taskId（看不见与不存在一样回 not_found）
//   taskSession: 取出要校验可见性的 sessionId（undefined = 这条请求不指向会话）
//   migration: 对话迁移请求（docs/agent-tasks.md 第 5 节）：被拒一律回 migration_error（同样不回 pty_error）；
//     migrationSession 取出要校验可见性的会话（主人本人的判定在 migrations.js），migrationId 取出要校验归属的迁移
const BROWSER_POLICY = {
  account_quota_refresh: { open: true, noMachine: true },
  doc_annotation: { open: true },
  show_view: { session: m => m.sessionId },
  show_seen: { session: m => m.sessionId, composerReply: 'show_result' },
  show_history: { session: m => m.sessionId, composerReply: 'show_result' },
  show_probe: { session: m => m.sessionId, composerReply: 'show_result' },
  show_open: { session: m => m.sessionId, composerReply: 'show_result' },
  show_pin: { session: m => m.sessionId, composerReply: 'show_result' },
  show_remove: { session: m => m.sessionId, composerReply: 'show_result' },
  open_terminal:   { session: m => m.sessionId, claimSession: true, folders: m => [m.folderId] },
  // 终端直连的入场票（docs/direct-terminal.md）：与打开这个会话同一条权限规则，被拒回 direct_ticket 带 code
  direct_ticket:   { session: m => m.sessionId, composerReply: 'direct_ticket' },
  read_session_completion: { session: m => m.sessionId },
  terminal_input:  { session: m => m.sessionId },
  terminal_resize: { session: m => m.sessionId },
  release_size:    { session: m => m.sessionId },
  close_terminal:  { session: m => m.sessionId },
  stop_terminal:   { session: m => m.sessionId, ownerOnly: true },
  // 往开发机写文件：只能对自己的会话做，否则等于拿到了别人机器的落盘权
  upload_file:     { session: m => m.sessionId },
  list_agent_skills: { session: m => m.sessionId, composerReply: 'agent_skills' },
  list_composer_targets: { session: m => m.sessionId, composerReply: 'composer_targets' },
  rename_session:  { session: m => m.sessionId },
  // 显示会话里的名字（agent 的标题）还是 Hare 里的名字：与改名同一条规则
  set_title_source: { session: m => m.sessionId, composerReply: 'title_source_error' },
  // 项目文件夹（session-folders.mts）：树与「会话 → 文件夹」的归属都记在 relay 上、按用户隔离，
  // 这五条由 relay 自己处理，不再转给开发机。归类要同时满足：看得见这个会话 + 目标是自己的文件夹
  move_session:    { session: m => m.sessionId, folders: m => [m.folderId] },
  // 置顶 / 取消置顶：只能置顶自己看得见的会话（否则置顶记录可以用来探测别人的会话名）
  pin_session:     { session: m => m.sessionId },
  set_needs_you_hidden: { session: m => m.sessionId },
  // 文件夹内置顶：只对自己看得见、且归在自己文件夹里的会话（是不是归在自己文件夹里由 session-folders 判）
  pin_in_folder:   { session: m => m.sessionId },
  // 文件夹树不挂在任何一台开发机下面，所以不带 machineId。带了 machineId 的是项目文件夹上线前的旧页面
  // （它只认按机器下发的旧树，看不到这里建出来的东西），回一条它能显示的「请刷新」，不替它建（见 _authorize）
  create_folder:   { noMachine: true, folders: m => [m.parentId] },
  rename_folder:   { noMachine: true, folders: m => [m.folderId] },
  delete_folder:   { noMachine: true, folders: m => [m.folderId] },
  pin_folder:      { noMachine: true, folders: m => [m.folderId] },
  // 移动的目标父级同样要是自己的，否则会把文件夹塞进别人的树里
  move_folder:     { noMachine: true, folders: m => [m.folderId, m.parentId] },
  // 文件浏览器：普通用户本来就能在任意开发机上新建会话（机器没有归属概念），所以请求不按
  // 机器收口；但回执只定向回发起的那个浏览器（见 _expectReply），不再广播给所有人。
  list_dir:             { open: true },
  read_file:            { documentSession: true },
  // 项目文档面板（docs/project-docs.md）：与文件浏览器同一套规则。「只读项目根里面的」由开发机判（lib/project-docs.js）
  list_project_docs:    { open: true },
  read_project_asset:   { documentSession: true },
  // 直接浏览 HTML 看板（docs/project-docs.md 第 11 节，site-preview.mts）：申请预览凭据与上面同一档；
  // 从会话打开时带 sessionId，按会话归属与共享规则校验（判在 site-preview.mts，被拒回 site_granted 而不是 pty_error）。
  // 问「变了没有」只认这个人自己的凭据（同样判在 site-preview.mts）
  site_grant:           { open: true },
  site_changes:         { open: true },
  set_visibility_scope: { open: true, noMachine: true },
  // 会话间消息面板（docs/session-messaging.md 5.3 节）：给了 sessionId 就校验它的归属；
  // 不给则列出该用户看得见的全部（逐条过滤在 PROJECTIONS.session_messages 里）
  list_session_messages: { optionalSession: m => m.sessionId, noMachine: true },
  mark_messages_seen:    { session: m => m.sessionId },
  // agent 向人提的问题（agent-questions.js）：列表逐条按提问会话的可见性过滤；回答要能访问提问的会话
  list_session_questions:  { noMachine: true },
  answer_session_question: { session: m => m.sessionId },
  // 任务看板。指派目标、reviewer 等嵌套的会话引用在 agent-tasks 里按「有效主人 === task.owner」再判一次
  list_tasks:       { taskBoard: true, noMachine: true },
  get_task:         { taskBoard: true, noMachine: true, task: m => m.taskId },
  spawn_worker:     { taskBoard: true, noMachine: true, task: m => m.taskId },
  create_task:      { taskBoard: true, noMachine: true },
  fanout_tasks:     { taskBoard: true, noMachine: true },
  update_task:      { taskBoard: true, noMachine: true, task: m => m.taskId },
  assign_task:      { taskBoard: true, noMachine: true, task: m => m.taskId, taskSession: m => (m.auto === true ? undefined : m.sessionId ?? null) },
  review_task:      { taskBoard: true, noMachine: true, task: m => m.taskId },
  set_task_worker:  { taskBoard: true, taskSession: m => m.sessionId ?? null },
  suggest_task:     { taskBoard: true, noMachine: true, task: m => m.taskId },
  // 新建会话的推荐机器：人在页面上本来就能看到全部在线机器（忙闲数按可见会话现算）
  suggest_machines: { taskBoard: true, noMachine: true },
  // 对话迁移：发起两种指向会话（只能迁自己的，判在 migrations.js）；其余指向一条迁移记录（看不见与不存在一样）
  migrate_candidates: { migration: true, migrationSession: m => m.sessionId },
  migrate_plan:       { migration: true, migrationSession: m => m.sessionId },
  migrate_confirm:    { migration: true, noMachine: true, migrationId: m => m.migrationId },
  migrate_cancel:     { migration: true, noMachine: true, migrationId: m => m.migrationId },
  migrate_retry:      { migration: true, noMachine: true, migrationId: m => m.migrationId },
  list_migrations:    { migration: true, noMachine: true },
};

// 浏览器消息里这些字段一旦出现就必须是字符串（null 表示根级文件夹等「没有」语义，放行）。
// 它们会被拼进台账 key、绑进 SQL、原样转给开发机：对象/数组混进来轻则错路由，
// 重则 sql.js 绑定时抛异常。
const STRING_FIELDS = ['machineId', 'sessionId', 'folderId', 'parentId', 'path', 'data', 'name', 'newName', 'cwd', 'direction', 'text',
  'title', 'body', 'taskId', 'requestId', 'note', 'result', 'verdict', 'priority', 'purpose', 'migrationId', 'to', 'questionId', 'token', 'completionId'];

/**
 * 新认领的 sessionId 必须是「zmx 名稳定」的：开发机把 sessionId 映射成 zmx 名时会
 * 加 cc- 前缀、把 . : 空白换掉、去掉结尾的 -、截到 48 个码点（lib/pty-manager.js tmuxName），
 * 也会把与现有 zmx 名相同的 sessionId 直接当成那个会话。不满足这些条件的新 id 可能落到
 * **别人已有的 zmx 窗口**上（例如拿 cc-<他人会话 id> 认领），台账按字符串精确比对拦不住。
 * 前端新建会话的 id 是 new-<命令>-<时间戳>。
 */
function isClaimableSessionId(id) {
  return !id.startsWith('cc-') && !/[.:\s]/.test(id) && !id.endsWith('-') && Array.from(id).length <= 48;
}

// 开发机对这几类请求的回执不带 browserId（machine 协议里没有这个字段），relay 记下
// 「谁在等哪条回执」，回执到达时只发给这些浏览器。键里带上用来配对的字段（daemon 原样回传）。
const REPLY_MATCH = {
  list_agent_skills: { reply: 'agent_skills', field: 'requestId', sessionScoped: true },
  list_dir:       { reply: 'dir_entries',     field: 'requestId' },
  read_file:      { reply: 'file_content',    field: 'requestId' },
  // 同一个目录会被定时重复请求（面板的自动刷新），所以按浏览器每次生成的 requestId 配对，不按路径
  list_project_docs:  { reply: 'project_docs',  field: 'requestId' },
  read_project_asset: { reply: 'project_asset', field: 'requestId' },
};
const REPLY_TYPES = Object.fromEntries(Object.entries(REPLY_MATCH).map(([req, m]) => [m.reply, req]));
// 等回执的登记最多留这么久。开发机处理失败时回的是 pty_error 而不是对应回执
// （或旧版 daemon 压根不回），这种登记永远等不到配对，长开的浏览器标签会一直攒着。
const REPLY_TTL_MS = 5 * 60_000;
// session-status.json：开发机每条 active_sessions / hook_event 都可能改它，最多攒这么久写一次（同步写 + fsync + rename）
const STATUS_FLUSH_MS = 1000;
// 额度只在有人看的时候拉（打开页面、切回前台、点开额度条）：同一台开发机这么久内只转一次，点「刷新」不受限
const QUOTA_REFRESH_INTERVAL_MS = 60_000;

// 开发机周期性推送的消息类型：内容摘要（条数）和上一条一样就不再打日志。
// 线上这几类每天几千条，全是同一句「machine X → active_sessions (12 active)」，
// 真正有用的注册 / 改名 / 报错日志反而被淹没。
const QUIET_LOG_TYPES = new Set(['active_sessions', 'active_sessions_delta', 'folders', 'hook_event', 'machine_stats', 'account_quota',
  // 文档面板开着时每隔几秒问一次「文档变了没有」，回执同样是周期性的
  'file_content', 'project_docs', 'project_asset', 'site_root_result', 'site_stats']);

// ── relay → 浏览器的出站投影表 ────────────────────────────────
// 「这条消息发给某个身份时该长什么样」。所有下行都走 _sendTo，投影在那里统一施加，
// 分支各写各的过滤迟早会漏 —— 历史上 open_terminal 的列表回推就是这么漏出去的。
const PROJECTIONS = {
  account_quota: (relay, browser) => ({
    type: 'account_quota', accounts: relay.quotas.visible(relay._quotaMachines(browser)),
  }),
  show_state: (_relay, b, { seenBy, ...msg }) => ({ ...msg, seen: seenBy.includes(b.user.username) }),
  active_sessions: (relay, b, msg) => ({ ...msg, sessions: relay._filterSessions(b, msg.sessions, msg.machineId) }),
  // 项目文件夹：每个人只收到自己的那棵树（管理员也一样，见 session-folders.mts）
  // 带上项目页上的目录：在文件夹里新建会话时默认开在那里
  project_folders: (relay, b, msg) => ({ ...msg, folders: projectFolders.listFolders(b.user.username).map(f => {
    const roots = projectPages.pageOf(f.id).roots.map(root => ({ machineId: root.machineId, path: root.path }));
    return roots.length ? { ...f, roots } : f;
  }) }),
  // 会话间消息：列表逐条按可见性过滤、按用户算未读；单条推送换上这个用户的 seen（内部的 _seenBy 不出 relay）
  session_messages: (relay, b, msg) => relay._agents.projectList(b, msg),
  session_message:  (relay, b, msg) => ({ ...msg, message: projectOne(msg.message, b.user.username) }),
  session_questions: (relay, b, msg) => relay._agents.questions.projectList(b, msg),
  // 任务看板：全量与接活标记按这个人看得见的任务 / 会话过滤；单条删除通知去掉内部的 _owner。
  // 凡是带任务的消息都在这里登记：项目文件夹只给任务主人（agent-tasks.js 的 projectMessage）
  tasks:        (relay, b, msg) => relay._tasks.projectList(b, msg),
  task_workers: (relay, b, msg) => relay._tasks.projectList(b, msg),
  task:         (relay, b, msg) => relay._tasks.projectMessage(b, msg),
  task_result:  (relay, b, msg) => relay._tasks.projectMessage(b, msg),
  task_error:   (relay, b, msg) => relay._tasks.projectMessage(b, msg),
  task_fanout_result: (relay, b, msg) => relay._tasks.projectMessage(b, msg),
  // 负载：忙闲会话数只数这个人看得见的会话（daemon 报整机数会把别人的会话数漏出去）
  machine_stats: (relay, b, msg) => ({ ...msg, load: relay._visibleLoad(msg.machineId, relay._browserCanSee(b)),
    rebalanceSuggestions: relay._migrations.rebalanceSuggestions(b) }),
  // 对话迁移：全量只给看得见的（本人；管理员未开「隐藏他人会话」时看全部）
  migrations: (relay, b, msg) => relay._migrations.projectList(b, msg),
  machine_list:  (relay, b, msg) => ({
    ...msg, removed: relay._removedFor(b.user),
    machines: msg.machines.map(m => {
      relay._noteListed(m.machineId, b.user);
      return { ...m, load: relay._visibleLoad(m.machineId, relay._browserCanSee(b)) };
    }),
    rebalanceSuggestions: relay._migrations.rebalanceSuggestions(b),
  }),
};

// 出站可见性谓词：这条消息该不该发给这个浏览器（与投影正交）
const VISIBILITY = {
  // 开发机连上了、还没报过会话：手里的空列表是「不知道」，发出去页面就把它的会话全清掉了。等它的第一份
  active_sessions: (relay, _b, msg) => !!relay.machines.get(msg.machineId)?.sessionsKnown,
  show_state: (relay, b, msg) => relay._canAccess(b, msg.machineId, msg.sessionId),
  doc_annotations: (relay, b, msg) => relay.localDocs.watching(b, msg),
  // 事件同时带 claude 侧 sessionId 与 tmuxSession，归属台账两种 key 都可能登记
  hook_event: (relay, b, msg) => relay._canSeeSessionEvent(b, msg.machineId, [msg.sessionId, msg.tmuxSession]),
  // 改名下发：判的是**新** sessionId —— 归属台账在广播之前已经迁移过去了，旧名此刻已不在账上。
  session_renamed: (relay, b, msg) => relay._canAccess(b, msg.machineId, msg.newSessionId),
  session_stopped: (relay, b, msg) => relay._canAccess(b, msg.machineId, msg.sessionId),
  // 改名失败的回执只给看得见这个会话的人。以前是无差别广播，别人改名撞了名字，
  // 所有人的桌面版都会弹一次 alert，还顺带把会话名漏出去。
  rename_error: (relay, b, msg) => relay._canAccess(b, msg.machineId, msg.sessionId),
  // watching 是「订阅意向」，可见性才是权威：归属转交或管理员切了隐藏之后，
  // 残留的订阅不能继续把他人终端的内容送出去。
  // 已经切到直连的观众由开发机直推，relay 不再转（否则每段输出都收两份）
  pty_data: (relay, b, msg) =>
    b.watching.has(owners.key(msg.machineId, msg.sessionId)) &&
    !relay.direct.isDirect(b, owners.key(msg.machineId, msg.sessionId)) &&
    relay._canAccess(b, msg.machineId, msg.sessionId),
  // 消息的发送会话或接收会话任一可见即可见（与 session_messages 的逐条过滤同一个判据）
  session_message: (relay, b, msg) => canSeeMessage(relay, b, msg.message),
  // 问题跟着提问的会话走：看得见那个会话的人才看得见、才能答
  session_question: (relay, b, msg) => relay._canAccess(b, msg.question.from.machineId, msg.question.from.sessionId),
  // 任务按看板主人：本人；管理员未开「隐藏他人会话」时看全部
  task: (relay, b, msg) => relay._tasks._browserSees(b, msg.task ? msg.task.owner : msg._owner),
  migration: (relay, b, msg) => relay._migrations._sees(b, msg.migration?.owner),
};

// 改项目文件夹树的请求（_editFolderTree）
const FOLDER_TREE_TYPES = new Set(['create_folder', 'rename_folder', 'move_folder', 'delete_folder', 'pin_folder']);
// 项目文件夹上线前的旧页面发来的文件夹请求（带 machineId）：旧页面会把 folder_error 显示成「文件夹操作失败：…」
const LEGACY_PAGE_ERROR = '页面是旧版本，看不到新的项目文件夹：请刷新页面后再整理文件夹';
// 「cc-」开头的 zmx 名是 Dashboard 新建会话的专用格式：开发机扫描时会把前缀去掉当 sessionId（cc-review → review），
// 改名成这种名字，改名回执里的新名与之后扫描出来的 sessionId 对不上，归属、共享、归类全都挂到一个不存在的 id 上
const RESERVED_TMUX_PREFIX = 'cc-';

// 终端尺寸下限。低于这个值的一定是「容器还没布局好」时 fit 出来的假尺寸
// （线上实测出现过 10x6），放进 zmx 会把整个窗口压成 10 列，所有观众一起错位，
// 而且前端「尺寸没变就不重发」的去重会让它永远不自愈。
const MIN_COLS = 20;
const MIN_ROWS = 5;

function sanitizeSize(cols, rows) {
  if (!Number.isFinite(cols) || !Number.isFinite(rows)) return null;
  if (cols < MIN_COLS || rows < MIN_ROWS) return null;
  return { cols: Math.floor(cols), rows: Math.floor(rows) };
}

const MACHINE_TOKENS = new Set(
  (process.env.MACHINE_TOKENS || '').split(',').filter(Boolean)
);

/** 运行时追加 token（供 CLI 从 config 注入） */
function addMachineTokens(tokens) {
  for (const t of tokens) if (t) MACHINE_TOKENS.add(t);
}

/**
 * 校验开发机 token。WS 握手（machine 协议）和用量上报的 HTTP 接口共用这一份判定，
 * 避免两处各维护一套。两类 token 都认：台账里绑定到某台机器的（装机时用邀请码换的），
 * 和旧的全局名单（`MACHINE_TOKENS` 环境变量）。
 */
function hasMachineToken(token) {
  if (!token) return false;
  return MACHINE_TOKENS.has(token) || !!machineTokens.resolveToken(token);
}

/**
 * 开发机握手鉴权。两条路，优先台账：
 *
 *  ① **台账**（`machine-tokens.js`，装机时用一次性邀请码换的 token）：machineId 由台账决定。
 *     客户端在 `x-machine-id` 里报什么都不作数 —— 以前 machineId 就是客户端自报的，
 *     而 relay 对 machineId 碰撞的处理是「新连接顶掉旧连接」，等于任何一把 token
 *     配上一个写错的 machineId 就能把真机踢下线。
 *  ② **旧的全局名单**（环境变量）：token 不绑机器，machineId 只能听客户端报。
 *     保留它是为了现网那几台还没换装的开发机 —— 换完一台撤一台，不是一刀切。
 *
 * @returns {{machineId: string, bound: boolean, claimed?: string}|null} null = token 不认
 */
function authenticateMachine(token, requestedMachineId) {
  const claimed = String(requestedMachineId || '').trim();
  const boundId = machineTokens.resolveToken(token);
  if (boundId) {
    return { machineId: boundId, bound: true, claimed: claimed && claimed !== boundId ? claimed : undefined };
  }
  if (token && MACHINE_TOKENS.has(token)) {
    const machineId = claimed || 'unknown';
    // 已登记的机器只认它自己的台账 token：旧全局 token 报这个名字就能顶掉真机、
    // 收走所有人敲给它的键盘输入
    if (machineTokens.hasMachine(machineId)) {
      console.warn(`[relay] 拒绝旧全局 token 以已登记机器 "${machineId}" 的身份连接`);
      return null;
    }
    return { machineId, bound: false };
  }
  return null;
}

// ── 心跳常量 ──────────────────────────────────────────────────
const HEARTBEAT = {
  pingMs: 30_000,          // 每 30s 发一次 ping
  pongMs: 10_000,          // ping 后 10s 内没收到 pong、期间也没有收到任何字节，就判定死连接
  drainBytesPerSec: 100_000, // ping 排在没发完的数据后面：按这个速度给积压的字节加时
  busyMs: 150_000,         // 大文件把 pong 堵在后面时最多等这么久（20 MB 的上传在 1.5 Mbps 上约 144s）
  // 只收通知的 App 连接（notify-stream.mts）：每次 ping 都要唤醒手机的无线模块，所以隔得久；锁屏的手机醒过来回 pong 也慢
  notifyPingMs: 240_000,
  notifyPongMs: 60_000,
};

/** 踢掉一条连接时，给关闭握手留多久 */
const EVICT_GRACE_MS = 2_000;

class RelayServer {
  /**
   * @param {{ preview?: object, traffic?: object }} [opts] preview：直接浏览的上限与时限（config.json 的 server.preview，见 site-preview.mts）；
   *   traffic：流量统计的时钟 / 上限（traffic-stats.mts，测试注入用）；heartbeat：HEARTBEAT 的时长（测试注入用）
   */
  constructor({ preview, traffic, heartbeat } = {}) {
    this._heartbeat = { ...HEARTBEAT, ...heartbeat };
    const config = loadConfig().server;
    this.publicHttpsOrigin = httpsOrigin(process.env.HARE_PUBLIC_HTTPS_ORIGIN ?? config.publicHttpsOrigin, 'HARE_PUBLIC_HTTPS_ORIGIN / server.publicHttpsOrigin');
    /** @type {import('./feishu-sync.mts').FeishuSync | null} */
    this.feishu = null;
    // 没 initTraffic 时只在内存里计数（单测）
    this.traffic = createTrafficMeter(traffic);
    this.machines = new Map();   // machineId → { ws, sessions, defaultWorkDir, legacyFoldersClaimed }
    this._removedMachines = new Set();   // 这次启动以来管理员移除了的机器（removeMachine）
    this._machineListedTo = new Map();   // machineId → 在 machine_list 里收到过它的用户名：移除只告诉这些人和管理员
    // browserId → { ws, user, ownOnly, watching }
    // user = { username, role }，来自 JWT，决定该浏览器能看到/操作哪些会话
    // ownOnly = 管理员的「隐藏他人会话」开关，逐连接生效（同一 admin 换个浏览器互不影响）
    // watching = Map<"machineId:sessionId", {cols,rows}|null>：这条连接正在看哪些会话、
    //   各自声明的终端尺寸（null = 还没报过尺寸，不参与尺寸协商）
    this.browsers = new Map();
    this.openPages = new OpenPages(() => this.browsers.values(), (browser, msg) => this._sendTo(browser, msg));
    this._browserId = 0;
    this._pingTimers = new Map();    // ws → { pingInterval, pongTimeout, pingAt, bytesRead }
    this._sessionSizes = new Map();  // "machineId:sessionId" → 已下发给开发机的权威尺寸
    // 等待定向回执的浏览器：`machineId\0回执类型\0配对字段` → { waiting: Set<browserId>, at }。
    // 回执到达即删；机器断线、浏览器断线时清掉各自的条目；等不到回执的超过 REPLY_TTL_MS 清掉，
    // 不会只增不减。
    this._pendingReplies = new Map();
    this._ownRequests = new Map();
    this._replyTtlMs = REPLY_TTL_MS;
    // 会话间消息（agent_* 请求、投递回执、读输出转发、内存收件箱），见 agent-messaging.js
    this._agents = new AgentMessaging(this);
    this.shows = new SessionShows(this);
    this._quotaForwardedAt = new Map(); // machineId → 上次转发刷新的时间（跨重连保留，重连不算互动）
    this.quotas = new AccountQuotaStore(path.dirname(process.env.DB_PATH || path.join(__dirname, 'users.db')));
    // 任务看板（agent_task_*、看板请求、派活、自动指派），见 agent-tasks.js；没 initTasks 时只存内存
    this._tasks = new AgentTasks(this);
    this._workerSpawns = new WorkerSpawns(this);
    // agent 对话跨机迁移（记录、租约、步骤编排、回滚），见 migrations.js；没 initMigrations 时只存内存
    this._migrations = new AgentMigrations(this);
    // 直接浏览 HTML 看板：预览凭据、/preview/ 的 HTTP 请求转成开发机上的分块读取（site-preview.mts）
    this.site = new sitePreview.SitePreview(this, preview ?? config.preview);
    // 终端直连：给开发机发签名密钥、给浏览器签票、观众走了收回订阅（direct-terminal.mts）
    this.direct = new DirectTerminals((machineId, msg) => this._toMachine(machineId, msg));
    this.localDocs = new LocalDocs(this);
    this._statusFlushTimer = null;   // session-status.json 攒着待写（_scheduleSessionStatusFlush）
    // 会话要你动手时给主人发手机 / 飞书通知（session-notifier.js 判状态，notify-delivery.js 发）
    this._notifier = new SessionNotifier({
      ownerOf: (machineId, sessionId) => owners.getOwner(machineId, sessionId) || this._defaultOwnerOf(machineId),
      notify: (username, event) => {
        const autoSpawned = this._workerSpawns.marked(event.machineId, event.sessionId);
        notifyDelivery.deliver(username, { ...event, autoSpawned }).catch(e => console.error(`[notify] ${username} 发送出错:`, e));
      },
    });
    // 手机 App 只收通知的连接。影响清单的每一处改动都调它的 changed()
    this.notifyStreams = new NotifyStreams(this);
  }

  /** 绑定迁移记录的数据目录（与 users.db 同目录）并重放 migrations.jsonl。启动链里在 listen 之前 await。 */
  initMigrations(dataDir) {
    return this._migrations.init(dataDir);
  }

  /** 绑定任务台账的数据目录（与 users.db 同目录）并重放 tasks.jsonl。启动链里在 listen 之前 await。 */
  initTasks(dataDir) {
    this._workerSpawns.init(dataDir);
    return this._tasks.init(dataDir);
  }

  /** 载入 traffic.jsonl 并开始整点写汇总（与 users.db 同目录）。 */
  initTraffic(dataDir) {
    return this.traffic.init(dataDir);
  }

  // ── 定向回执 ────────────────────────────────────────────────
  _replyKey(machineId, replyType, value, sessionId) {
    const match = sessionId === undefined ? value : JSON.stringify([sessionId, value]);
    return `${machineId}\0${replyType}\0${match ?? ''}`;
  }

  /** 请求已转给开发机：记下这个浏览器在等它的回执。顺手清掉等太久、已经不会来的登记。 */
  _expectReply(browserId, machineId, msg, browserRequestId = msg.requestId) {
    const now = Date.now();
    for (const [k, p] of this._pendingReplies) {
      if (now - p.at > this._replyTtlMs) this._pendingReplies.delete(k);
    }
    const { reply, field, sessionScoped } = REPLY_MATCH[msg.type];
    const k = this._replyKey(machineId, reply, msg[field], sessionScoped ? msg.sessionId : undefined);
    const pending = this._pendingReplies.get(k) || { waiting: new Set(), at: now, browserRequestId };
    if (msg.sessionId && (msg.type === 'read_file' || msg.type === 'read_project_asset')) pending.documentSession = msg.sessionId;
    if (msg.type === 'list_dir') pending.directory = this._pathOnlyDirectory(machineId, msg);
    pending.waiting.add(browserId);
    pending.at = now;
    this._pendingReplies.set(k, pending);
  }

  /** 把清单 / 资源请求转给开发机。不在线时当场回一条，面板不用干等到超时。 */
  _requestDocs(browser, browserId, msg, read) {
    if (this._toMachine(msg.machineId, read)) this._expectReply(browserId, msg.machineId, read, msg.requestId ?? null);
    else this._sendTo(browser, { type: REPLY_MATCH[msg.type].reply, machineId: msg.machineId, cwd: msg.cwd, path: msg.path,
      requestId: msg.requestId, code: 'machine_unavailable', error: 'Machine unavailable' });
  }

  /** 为 HTTP 调用保留目录回执。 */
  listDirectory(machineId, path, signal) {
    const requestId = randomUUID();
    const machine = this.machines.get(machineId);
    // 旧 daemon 只回显请求路径；显式传入它在 register 中公布的起始目录。
    if (!path && machine && !machine.capabilities.includes('file-read-id/1')) path = machine.defaultWorkDir;
    const read = { type: 'list_dir', path, requestId };
    return this._ask(machineId, read, 'dir_entries', signal, { timeout: 'directory_no_response', directory: this._pathOnlyDirectory(machineId, read) });
  }

  /** relay 自己读开发机上的一个文件（告诉会话它的项目文档，project-agent.mts）：能不能读、多大能读由开发机判。 */
  async readFile(machineId, path, signal) {
    const machine = this.machines.get(machineId);
    // 旧 daemon 的回执不带编号，只能按路径配对，会和浏览器正在读的同一个文件混起来
    if (machine && !machine.capabilities.includes('file-read-id/1')) throw Object.assign(new Error('Daemon is too old'), { code: 'machine_upgrade' });
    return this._ask(machineId, { type: 'read_file', path, requestId: randomUUID() }, 'file_content', signal, { timeout: 'file_no_response' });
  }

  /** relay 自己要的回执，不发给任何浏览器。连接结束或等待到期时撤销登记。 */
  async _ask(machineId, read, reply, signal, { timeout, directory }) {
    const key = this._replyKey(machineId, reply, read.requestId);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(15000)]);
    const { promise, resolve, reject } = Promise.withResolvers();
    const abort = () => reject(Object.assign(new Error('Machine did not answer'), { code: timeout }));
    const offline = () => reject(Object.assign(new Error('Machine offline'), { code: 'machine_offline' }));
    this._ownRequests.set(key, { resolve, offline, machineId, directory });
    deadline.addEventListener('abort', abort, { once: true });
    try {
      if (deadline.aborted) abort();
      else if (!this._toMachine(machineId, read)) offline();
      return await promise;
    } finally {
      deadline.removeEventListener('abort', abort);
      this._ownRequests.delete(key);
    }
  }

  /** 回执只发给登记的调用者。 */
  _deliverReply(machineId, msg) {
    const { field, sessionScoped } = REPLY_MATCH[REPLY_TYPES[msg.type]];
    const k = this._replyKey(machineId, msg.type, msg[field], sessionScoped ? msg.sessionId : undefined);
    const http = this._ownRequests.get(k);
    if (http) { http.resolve(msg); return; }
    const pending = this._pendingReplies.get(k);
    if (!pending) return;
    this._pendingReplies.delete(k);
    const response = { ...msg, machineId };
    if (['file_content', 'dir_entries', 'project_docs', 'project_asset'].includes(msg.type)) response.requestId = pending.browserRequestId ?? undefined;
    for (const browserId of pending.waiting) {
      const browser = this.browsers.get(browserId);
      if (pending.documentSession && !this._canReadSessionDocument(browser, machineId, pending.documentSession)) {
        this._sendTo(browser, { type: msg.type, machineId, path: msg.path, requestId: response.requestId,
          code: 'session_forbidden', error: 'You do not have access to this session' });
      } else if (sessionScoped && !this._canAccess(browser, machineId, msg.sessionId)) {
        this._sendTo(browser, { type: msg.type, machineId, sessionId: msg.sessionId, requestId: msg.requestId, code: 'session_forbidden' });
      } else this._sendTo(browser, response);
    }
  }

  _pathOnlyDirectory(machineId, read) {
    const machine = this.machines.get(machineId);
    if (machine && !machine.capabilities.includes('file-read-id/1')) return { machine, path: read.path, requestId: read.requestId };
    return null;
  }

  _deliverDirectory(machineId, msg) {
    const listing = { ...msg, directory: msg.directory ?? msg.path };
    if (msg.requestId != null) return this._deliverReply(machineId, listing);
    // Old daemons return the same listing for every caller of this path. Use
    // only live registrations, so one missing reply cannot block future reads.
    const machine = this.machines.get(machineId);
    for (const registry of [this._pendingReplies, this._ownRequests]) {
      for (const { directory } of registry.values()) {
        if (directory && directory.machine === machine && directory.path === msg.path) {
          this._deliverReply(machineId, { ...listing, requestId: directory.requestId });
        }
      }
    }
  }

  // Conditional reads of the same file can produce different results.
  _requestFileRead(machineId, read, browserId) {
    const machine = this.machines.get(machineId);
    if (!machine) return false;
    if (machine.capabilities.includes('file-read-id/1')) return this._toMachine(machineId, read);
    const reads = machine.fileReads;
    const queue = reads.get(read.path);
    if (!queue && !this._toMachine(machineId, read)) return false;
    if (queue) queue.push({ browserId, read });
    else reads.set(read.path, [{ browserId, read }]);
    return true;
  }

  _deliverFileRead(machineId, msg) {
    const machine = this.machines.get(machineId);
    const reads = machine.fileReads;
    const queue = reads.get(msg.path);
    // A read queued before register may overlap an ID-based read after register.
    if (!queue || (msg.requestId != null && msg.requestId !== queue[0].read.requestId)) {
      this._deliverReply(machineId, msg);
      return;
    }
    const { read } = queue.shift();
    this._deliverReply(machineId, { ...msg, requestId: read.requestId });
    while (queue.length) {
      const key = this._replyKey(machineId, msg.type, queue[0].read.requestId);
      if (this._pendingReplies.has(key)) break;
      queue.shift();
    }
    if (queue.length) this._toMachine(machineId, queue[0].read);
    else reads.delete(msg.path);
  }

  // ── 终端尺寸协商 ────────────────────────────────────────────
  // 一个会话在开发机上只有一个 zmx 窗口。多个观众各按自己的浏览器尺寸发 resize，
  // 谁后发谁生效，另一端的排版当场错位；因此由 relay 汇总当前可见观众的尺寸。
  // 所以权威尺寸 = 所有观众的最小值，由 relay 统一算出、只在变化时下发。

  /** 会话当前的观众数（用于「最后一个人走了才关 PTY」）。 */
  _viewerCount(machineId, sessionId) {
    const k = owners.key(machineId, sessionId);
    let n = 0;
    for (const b of this.browsers.values()) if (b.watching.has(k)) n++;
    return n;
  }

  /** 所有观众尺寸的最小值；没人报过尺寸则返回 null。 */
  _negotiateSize(machineId, sessionId) {
    const k = owners.key(machineId, sessionId);
    let cols = Infinity, rows = Infinity;
    for (const b of this.browsers.values()) {
      const size = b.watching.get(k);
      if (!size) continue;
      cols = Math.min(cols, size.cols);
      rows = Math.min(rows, size.rows);
    }
    return Number.isFinite(cols) ? { cols, rows } : null;
  }

  /**
   * 重算并下发权威尺寸；结果没变就不发（PTY resize 会打断所有观众的排版）。
   *
   * force = 观众显式重新宣告尺寸（切回 tab）。这条去重的前提是「relay 记的值就是 zmx
   * 窗口的真实值」，而这个前提并不总成立 —— 同一个 zmx 窗口可能被别的 sessionId 改过。
   * 所以重新宣告必须能穿透去重，否则窗口一旦被拽偏就永远不自愈。
   */
  _syncSessionSize(machineId, sessionId, { force = false } = {}) {
    const k = owners.key(machineId, sessionId);
    const size = this._negotiateSize(machineId, sessionId);
    if (!size) { this._sessionSizes.delete(k); return; }
    const prev = this._sessionSizes.get(k);
    if (!force && prev && prev.cols === size.cols && prev.rows === size.rows) return;
    this._sessionSizes.set(k, size);
    this._toMachine(machineId, { type: 'pty_resize', sessionId, ...size });
  }

  /**
   * 开发机重新连上（daemon 重启 / 断线重连）后的第一份会话列表到了：把还开着这台机器上终端的浏览器重新接回去。
   * daemon 那边的附着随旧进程 / 旧连接没了，relay 这边的观众身份（browser.watching）还在 —— 不补发 pty_open，
   * 浏览器里的终端画面就停在断开那一刻，新的输出到不了，直到用户刷新页面或关掉标签重新点开。
   * 列表里出现才接回观看者；新建表单则在首报后重新鉴权。
   */
  _reattachViewers(machineId, sessions, firstReport) {
    const alive = new Set(sessions.map(sessionIdOf));
    for (const [browserId, browser] of this.browsers) {
      for (const k of browser.watching.keys()) {
        const { machineId: watched, id } = owners.parseKey(k);
        if (watched === machineId && (firstReport || !alive.has(id)) && !browser.pendingOpens.has(k)) {
          browser.pendingOpens.set(k, null);
        }
      }
      for (const [k, launch] of browser.pendingOpens) {
        const { machineId: watched, id: sessionId } = owners.parseKey(k);
        if (watched !== machineId || (!launch && !alive.has(sessionId))) continue;
        browser.pendingOpens.delete(k);
        const request = launch || { type: 'open_terminal', machineId, sessionId, create: false };
        if (this._authorize(browser, request)) {
          if (launch) this._sendTo(browser, { type: 'terminal_launch_wait', machineId, sessionId, waiting: false });
          const viewerSize = launch ? sanitizeSize(launch.cols, launch.rows) : browser.watching.get(k);
          const open = alive.has(sessionId) ? { machineId, sessionId } : request;
          this._forwardTerminal(browserId, browser, open, viewerSize);
        } else browser.watching.delete(k);
      }
    }
  }

  _forwardTerminal(browserId, browser, msg, viewerSize) {
    const { machineId, sessionId } = msg;
    const create = msg.create === true && !this._machineHasSession(machineId, sessionId);
    if (create && msg.folderId) {
      try {
        projectFolders.reserveLaunch(browser.user.username, machineId, sessionId, msg.folderId);
      } catch (error) {
        this._folderWriteFailed(browser, msg, error);
        return;
      }
    }
    const k = owners.key(machineId, sessionId);
    browser.watching.set(k, viewerSize);
    const size = this._negotiateSize(machineId, sessionId) || { cols: 220, rows: 50 };
    this._sessionSizes.set(k, size);
    // 经 relay 看的观众来了：先让 daemon 恢复发输出，再附着（附着时的整屏重放就能经 relay 到他）
    if (!this.direct.isDirect(browser, k)) this._resumeFeed(machineId, sessionId);
    this._toMachine(machineId, { type: 'pty_open', sessionId, browserId, ...size,
      command: msg.command, ...(create ? { create: true, cwd: msg.cwd } : { attachOnly: true }) });
  }

  /**
   * 某个浏览器不再看这个会话。最后一个观众离开时才关掉开发机上的 PTY ——
   * 没有引用计数的话，一端关 tab 会把另一端的流也掐断；而浏览器直接断线时
   * 从来没人通知开发机，attach 客户端就永远挂在 zmx 上，还继续用它那份
   * （可能是错的）尺寸影响会话的终端布局。
   */
  _releaseViewer(browser, watchKey) {
    this.direct.release(browser, watchKey);
    browser.pendingOpens.delete(watchKey);
    browser.watching.delete(watchKey);
    const { machineId, id: sessionId } = owners.parseKey(watchKey);
    if (this._viewerCount(machineId, sessionId) === 0) {
      this._sessionSizes.delete(watchKey);
      this._toMachine(machineId, { type: 'pty_close', sessionId });
    } else {
      this._syncSessionSize(machineId, sessionId);   // 小尺寸的观众走了，窗口该长回去
    }
  }

  // ── 出站：唯一出口 ──────────────────────────────────────────
  /**
   * 发一条消息给某个浏览器。**relay 里所有发往浏览器的数据都必须走这里**，
   * 可见性判定与按身份的投影只在这一处施加。
   * @param raw 已序列化的原文；只在无投影时使用（pty_data 热路径省一次序列化）
   */
  _sendTo(browser, msg, raw = null, projected = null) {
    if (!browser || browser.ws.readyState !== 1) return false;
    if (browser.ws.bufferedAmount > MAX_BROWSER_BACKLOG) {
      console.warn(`[relay] 浏览器（${browser.user.username}）积压超过上限，断开连接`);
      browser.ws.terminate();   // 页面重连后重新拿整屏
      return false;
    }
    const gate = VISIBILITY[msg.type];
    if (gate && !gate(this, browser, msg)) return false;
    const project = PROJECTIONS[msg.type];
    if (!project) {
      const out = raw ?? JSON.stringify(msg);
      browser.ws.send(out);
      this.traffic.delivered(msg.type, Buffer.byteLength(out), browser.user.username);
      return true;
    }
    // 投影只取决于连接的身份（用户名、角色、隐藏开关）：广播时同一身份的多个连接
    // （桌面 + 手机 + 几个标签页）共用一份投影结果，不必各自过滤、各自序列化一遍
    const identity = projected && `${browser.user.username}\0${browser.user.role}\0${!!browser.ownOnly}`;
    let payload;
    let wireType = msg.type;
    if (msg.type === 'active_sessions' && browser.sessionSenders) {
      let sender = browser.sessionSenders.get(msg.machineId);
      if (!sender) {
        sender = new SessionListSender();
        browser.sessionSenders.set(msg.machineId, sender);
      }
      const key = `active\0${identity}`;
      let rows = projected?.get(key);
      if (!rows) {
        rows = project(this, browser, msg).sessions;
        projected?.set(key, rows);
      }
      const update = sender.update(rows, true, false);
      if (!update) return false;
      payload = JSON.stringify({ ...update, machineId: msg.machineId });
      wireType = update.type;
    } else {
      payload = projected?.get(identity);
      if (payload === undefined) {
        payload = JSON.stringify(project(this, browser, msg));
        projected?.set(identity, payload);
      }
    }
    browser.ws.send(payload);
    this.traffic.delivered(wireType, Buffer.byteLength(payload), browser.user.username);
    return true;
  }

  /**
   * @param only 可选的收件人筛选（发起者未知的回执只给看得见对应会话的人）
   * @returns 实际发出去几份
   */
  _broadcast(msg, raw = null, only = null) {
    const projected = PROJECTIONS[msg.type] ? new Map() : null;
    let sent = 0;
    for (const browser of this.browsers.values()) {
      if (only && !only(browser)) continue;
      if (this._sendTo(browser, msg, raw, projected)) sent += 1;
    }
    return sent;
  }

  /**
   * 这个会话的输出一份也没经 relay 送出去、而有观众在走直连：让 daemon 先停发（relay_feed off）。
   * 一个观众也没有时不管（最后一个观众走时 relay 本来就发 pty_close）。
   * 只对声明了 relay-feed/1 的 daemon 发，同一会话只发一次；有人经 relay 打开时 _resumeFeed 恢复。
   */
  _pauseFeed(machineId, sessionId) {
    const m = this.machines.get(machineId);
    if (!m || m.feedOff.has(sessionId) || !m.capabilities.includes(RELAY_FEED_CAPABILITY)) return;
    const key = owners.key(machineId, sessionId);
    let direct = false;
    for (const b of this.browsers.values()) if (this.direct.isDirect(b, key)) { direct = true; break; }
    if (!direct) return;
    m.feedOff.add(sessionId);
    this._toMachine(machineId, { type: 'relay_feed', sessionId, on: false });
  }

  _resumeFeed(machineId, sessionId) {
    const m = this.machines.get(machineId);
    if (!m?.feedOff.delete(sessionId)) return;
    this._toMachine(machineId, { type: 'relay_feed', sessionId, on: true });
  }

  /** 发给某台开发机；机器不在线则静默丢弃（浏览器侧会因为拿不到数据自然表现为不可用）。 */
  _toMachine(machineId, obj) {
    const m = this.machines.get(machineId);
    if (!m || m.ws.readyState !== 1) return false;
    m.ws.send(JSON.stringify(obj));
    return true;
  }

  _toMachines(obj) {
    const payload = JSON.stringify(obj);
    for (const m of this.machines.values()) {
      if (m.ws.readyState === 1) m.ws.send(payload);
    }
  }

  // ── 归属：可见性与鉴权 ──────────────────────────────────────
  // 单一真源是 session-owners 的 canAccess，语义见那里。
  _canAccess(browser, machineId, sessionId) {
    return owners.canAccess(browser?.user, machineId, sessionId, { ownOnly: !!browser?.ownOnly });
  }

  _canReadSessionDocument(browser, machineId, sessionId) {
    return (this._machineHasSession(machineId, sessionId) || !!owners.getOwner(machineId, sessionId))
      && this._canAccess(browser, machineId, sessionId);
  }

  /** 「这个浏览器看得见某会话」的谓词（负载投影用）。 */
  _browserCanSee(browser) {
    return (machineId, sessionId) => this._canAccess(browser, machineId, sessionId);
  }

  /** 某台机器上 canSee 为真的 agent 会话忙闲数（machine_list / machine_stats / agent_list_sessions 共用）。 */
  _visibleLoad(machineId, canSee) {
    const load = { agentSessions: 0, running: 0, idle: 0, waiting: 0 };
    for (const s of this.machines.get(machineId)?.sessions || []) {
      const sid = sessionIdOf(s);
      if (!sid || !AGENT_KINDS.has(s.agent) || !canSee(machineId, sid)) continue;
      load.agentSessions++;
      if (s.phase === 'running' || s.phase === 'idle' || s.phase === 'waiting') load[s.phase]++;
    }
    return load;
  }

  /** 这个用户现在该处理的会话。机器离线时保留它的，从台账里移除之后不再算；旧全局 token 的机器没有台账，只在连着时算。 */
  _pendingFor(username, kinds) {
    return this._notifier.pendingFor(username, {
      kinds,
      openSince: (machineId, sessionId) => this._agents.questions.openSince(machineId, sessionId),
      known: machineId => this.machines.has(machineId) || machineTokens.hasMachine(machineId),
    });
  }

  _defaultOwnerOf(machineId) {
    return machineTokens.getDefaultOwner(machineId);
  }

  // 共享窗口沿用同一套列表和终端权限，管理共享仍只允许原主人或管理员。
  _filterSessions(browser, sessions, machineId) {
    const withOwner = browser?.user?.role === 'admin';
    const out = [];
    for (const s of (sessions || [])) {
      const sid = sessionIdOf(s);
      if (!sid) continue;
      const mid = machineId || s.machineId;
      if (!this._canAccess(browser, mid, sid)) continue;
      const owner = owners.getOwner(mid, sid);
      // 置顶是每个用户自己的：同一个会话，置顶的人收到 pinnedAt，别人收不到这个字段
      const pinnedAt = pins.pinnedAt(browser.user.username, mid, sid);
      const questionAt = this._agents.questions.openSince(mid, sid);
      out.push({
        ...s,
        // 归类同样是每个人自己的：folderId 是**这个人**把它放进的项目文件夹（没归类为 null）。
        // 开发机报上来的 folderId 是它本地的旧文件夹，只供导入用，不下发（见 _importLegacyFolders）
        folderId: projectFolders.folderOf(browser.user.username, mid, sid),
        folderOrder: projectFolders.orderOf(browser.user.username, mid, sid),
        ...(projectFolders.pinnedInFolder(browser.user.username, mid, sid) ? { folderPinned: true } : {}),
        ...(withOwner ? { owner } : {}),
        ...(this._workerSpawns.marked(mid, sid) && this._workerSpawns.matches(mid, sid, s) ? { autoSpawned: true } : {}),
        ...(pinnedAt ? { pinnedAt } : {}),
        ...(pins.hiddenFromNeedsYou(browser.user.username, mid, sid) ? { hideFromNeedsYou: true } : {}),
        ...(questionAt !== null ? { askOpen: true } : {}),
        ...this._notifier.project(mid, sid, browser.user.username, questionAt),
        canShare: owners.canManageSharing(browser.user, mid, sid),
        sharedBy: owners.getShares(mid, sid).includes(browser.user.username) && owner !== browser.user.username
          ? (owner || '管理员') : null,
      });
    }
    return out;
  }

  // 越权时回一条 pty_error，便于前端提示与排障；不透露会话是否存在。
  // 给人看的错误都带稳定的 code（中文 error 照旧，旧前端只认它），新前端按界面语言渲染（docs/i18n.md 第 5 节）。
  _denyAccess(browser, action, machineId, sessionId) {
    this._sendTo(browser, {
      type: 'pty_error', action, machineId, sessionId, error: '无权访问该会话', code: 'session_forbidden',
    });
  }

  // 看板请求被拒：task_error（看不见的任务与不存在一样回 not_found）
  _denyTask(browser, msg) {
    this._sendTo(browser, {
      type: 'task_error', ...(msg.requestId != null ? { requestId: msg.requestId } : {}),
      ...(typeof msg.taskId === 'string' ? { taskId: msg.taskId } : {}),
      error: { code: 'not_found', message: '任务或会话不存在，或无权访问' },
    });
  }

  // 迁移请求被拒：migration_error（看不见的会话 / 迁移与不存在一样回 not_found）
  _denyMigration(browser, msg) {
    this._sendTo(browser, {
      type: 'migration_error', ...(msg.requestId != null ? { requestId: msg.requestId } : {}),
      ...(typeof msg.migrationId === 'string' ? { migrationId: msg.migrationId } : {}),
      error: { code: 'not_found', message: '会话或迁移不存在，或无权访问' },
    });
  }

  // 文件夹越权：单独一种消息类型，前端弹提示（不会误伤终端 tab 的关闭逻辑）。
  // 别人的文件夹与不存在的文件夹回同一句，不透露 id 是否存在。
  _denyFolder(browser, msg, folderId) {
    this._sendTo(browser, {
      type: 'folder_error', action: msg.type, folderId, machineId: msg.machineId, sessionId: msg.sessionId,
      error: '文件夹不存在，或不是你的', code: 'folder_not_found',
    });
  }

  /** 把权威的文件夹树（以及 machineId 那台机器的会话归类）重推给这一个页面，纠正它先改了的本地状态。 */
  _resyncFolders(browser, machineId) {
    this._sendTo(browser, { type: 'project_folders' });
    const m = typeof machineId === 'string' ? this.machines.get(machineId) : null;
    if (m) {
      // The page may have optimistically moved a session. It needs the authoritative
      // rows even if the relay rejected the operation and its projection didn't change.
      browser.sessionSenders?.delete(machineId);
      this._sendTo(browser, { type: 'active_sessions', machineId, sessions: m.sessions });
    }
  }

  /**
   * 浏览器发起的文件夹改动落盘失败（磁盘满、目录权限被改）：session-folders.mts 已经把内存退回改动之前，
   * 这里告诉发起的页面没改成，并把权威状态重推给它，页面上先改了的那一下改回去。
   */
  _folderWriteFailed(browser, msg, e) {
    console.error(`[relay] 项目文件夹 ${msg.type} 保存失败（改动未生效）:`, e);
    this._sendTo(browser, {
      type: 'folder_error', action: msg.type, machineId: msg.machineId, sessionId: msg.sessionId,
      error: `保存失败，改动没有生效：${e.code || e.message}`,
      code: 'folder_save_failed', params: { detail: String(e.code || e.message) },
    });
    this._resyncFolders(browser, msg.machineId);
  }

  /** 把某个人的项目文件夹树推给他开着的每个页面（桌面版、手机版、别的标签页）。 */
  _pushProjectFolders(username) {
    for (const b of this.browsers.values()) {
      if (b.user.username === username) this._sendTo(b, { type: 'project_folders' });
    }
  }

  /** 项目页自己存的那部分变了（project-pages.mts）：开着这一页的浏览器自己来取。 */
  _pushProjectPage(username, folderId) {
    for (const b of this.browsers.values()) {
      if (b.user.username === username) this._sendTo(b, { type: 'project_page_changed', folderId });
    }
    this._pushProjectFolders(username);
  }

  /** 这个人直接归在这个文件夹里、又是他自己的会话，各自报上来的项目目录。 */
  _rootsOf(username, folderId) {
    return projectFolders.folderSessions(username, folderId).flatMap(({ machineId, sessionId }) => {
      const roots = this.machines.get(machineId)?.sessions.find(s => (s.sessionId || s.id) === sessionId)?.roots;
      return roots && identity.effectiveOwner(machineId, sessionId)?.owner === username ? [{ machineId, roots }] : [];
    });
  }

  /** 会话在哪个项目目录里干活（lib/project-roots.mts）：主人把它归进了哪个文件夹，那个目录就自动出现在哪个项目页上。 */
  _mountRoots(machineId, sessions, earlier = []) {
    const before = new Map(earlier.map(s => [s.sessionId || s.id, JSON.stringify(s.roots)])), changed = new Map();
    for (const s of sessions) {
      const sessionId = s.sessionId || s.id, same = before.get(sessionId) === JSON.stringify(s.roots);
      if (same && !s.roots) continue;
      const username = identity.effectiveOwner(machineId, sessionId)?.owner;
      const folderId = username && projectFolders.folderOf(username, machineId, sessionId);
      if (!folderId) continue;
      const added = s.roots && projectPages.takeReported(folderId, machineId, s.roots);
      if (added || !same) changed.set(folderId, username);   // 只多了一条建议、页面存的没变，开着的页面也要重新来取
    }
    for (const [folderId, username] of changed) this._pushProjectPage(username, folderId);
  }

  /**
   * 把会话列表重推给某个人的所有连接。置顶只推指定机器；归属次序变化不传 machineId，刷新所有机器。
   * 列表用的是 relay 手里现成的那份，不必等开发机下一轮扫描；别人的列表没变，不推。
   * 归类变了，跟着会话走的任务也换了项目，一起补发。
   */
  _pushSessions(username, machineId) {
    for (const [mid, m] of this.machines) {
      if (machineId !== undefined && machineId !== mid) continue;
      for (const b of this.browsers.values()) {
        if (b.user.username === username) this._sendTo(b, { type: 'active_sessions', machineId: mid, sessions: m.sessions });
      }
    }
    this._tasks.syncFolders();
  }

  /** 归类（move_session）：记在用户名下，这台机器的列表重推给这个人的所有连接，别的页面立刻跟上。 */
  _moveSession(browser, msg) {
    projectFolders.assignSession(browser.user.username, msg.machineId, msg.sessionId, msg.folderId || null, msg.position);
    pins.unpin(browser.user.username, msg.machineId, msg.sessionId);
    this._safely('自动挂项目目录', () => this._mountRoots(msg.machineId, this.machines.get(msg.machineId)?.sessions.filter(s => (s.sessionId || s.id) === msg.sessionId) ?? []));
    this._pushSessions(browser.user.username);
    this._sendTo(browser, { type: 'session_action_succeeded', action: 'move_session' });
  }

  /** 文件夹内置顶：每个文件夹一个，换一个就顶掉原来的；这个人的所有页面立刻跟上。 */
  _pinInFolder(browser, msg) {
    if (projectFolders.pinInFolder(browser.user.username, msg.machineId, msg.sessionId, msg.pinned)) this._pushSessions(browser.user.username);
    this._sendTo(browser, { type: 'session_action_succeeded', action: 'pin_in_folder' });
  }

  /**
   * 改项目文件夹树（新建 / 改名 / 挪动 / 删除），鉴权已在 _authorize 里做完。
   * 不管改没改成都把树重推一次：前端对改名、挪动是先改本地再等回推的，被拒（成环、空名字）时靠这一发改回来。
   * 删除会把里面的会话提到上一层：先推会话再推树，中间那一刻会话指向的文件夹始终存在，不会闪到开发机分组里。
   */
  _editFolderTree(browser, msg) {
    const { username } = browser.user;
    let machines = [];
    if (msg.type === 'create_folder') {
      if (!projectFolders.createFolder(username, msg.name, msg.parentId || null)) {
        this._sendTo(browser, {
          type: 'folder_error', action: msg.type,
          error: `文件夹太多了（上限 ${projectFolders.MAX_FOLDERS_PER_USER} 个），先删掉一些再建`,
          code: 'too_many_folders', params: { max: projectFolders.MAX_FOLDERS_PER_USER },
        });
      }
    } else if (typeof msg.folderId !== 'string' || !msg.folderId) {
      return;
    } else if (msg.type === 'rename_folder') {
      projectFolders.renameFolder(username, msg.folderId, msg.newName);
    } else if (msg.type === 'pin_folder') {
      projectFolders.pinFolder(username, msg.folderId, msg.pinned, msg.position);
    } else if (msg.type === 'move_folder') {
      projectFolders.moveFolder(username, msg.folderId, msg.parentId || null, msg.position);
    } else {
      const { parentId } = projectFolders.listFolders(username).find(f => f.id === msg.folderId);
      machines = projectFolders.deleteFolder(username, msg.folderId);
      this._safely('删除项目页', () => projectPages.removePage(msg.folderId));
      this._safely('任务移到上一层文件夹', () => this._tasks.onFolderDeleted(username, msg.folderId, parentId));
    }
    if (machines.length) this._pushSessions(username);
    this._pushProjectFolders(username);
  }

  /**
   * 「停止」的确认：发过 pty_kill 的会话不在这一轮列表里了，才清掉所有人对它的置顶、归类
   * （以后这台机器上再出现同名会话，不该一出现就是置顶的、躺在别的项目的文件夹里）。还在列表里的继续等。
   */
  _confirmStops(machineId, m) {
    for (const saved of pins.pendingStops(machineId)) {
      const { id, sessionId, actor } = saved;
      const request = m.stopRequests.get(id);
      let snapshot = saved.snapshot;
      try {
        if (request?.state === 'pending') continue;
        if (request?.state === 'failed') {
          pins.saveStop(id, null);
          m.stopRequests.delete(id);
          continue;
        }
        if (!snapshot) {
          snapshot = m.confirmedStops.get(id);
          if (!snapshot) {
            if (this._machineHasSession(machineId, sessionId)) {
              // A reconnect lost the result and the session is still live. A later exit
              // must not be mistaken for confirmation of this interrupted request.
              if (!request && saved.expectsResult) {
                pins.saveStop(id, null);
                this._broadcast({ type: 'pty_error', action: 'stop_terminal', machineId, sessionId,
                  code: 'stop_interrupted', error: 'The session is still running after reconnect' },
                null, b => b.user.username === actor && this._canAccess(b, machineId, sessionId));
              }
              continue;
            }
            snapshot = {
              filings: projectFolders.sessionFilings(machineId, sessionId), pins: pins.sessionPins(machineId, sessionId),
              hidden: pins.hiddenSnapshot(machineId, sessionId),
              work: this._tasks.sessionWork(machineId, sessionId), inbox: this._agents.sessionInbox(machineId, sessionId),
            };
            // What it showed stays on the project pages it was filed in.
            projectPages.keepDocuments(snapshot.filings.flatMap(f => f.folderId ?? []), { machineId, sessionId }, this.shows.shownIn({ machineId, sessionId }));
            for (const { owner, folderId } of snapshot.filings) if (folderId) this._pushProjectPage(owner, folderId);
            // Clear history once at confirmation. Replaying later cleanup must
            // leave a new session with the same name and its own history alone.
            this.shows.removeSession(machineId, sessionId);
            m.confirmedStops.set(id, snapshot);
            const key = owners.key(machineId, sessionId);
            for (const viewer of this.browsers.values()) viewer.watching.delete(key);
            this._sessionSizes.delete(key);
            this._broadcast({ type: 'session_stopped', machineId, sessionId });
            if (request) this._sendTo(this.browsers.get(request.browserId), { type: 'session_action_succeeded', action: 'stop_terminal' });
          }
          pins.saveStop(id, { ...saved, snapshot });
          m.confirmedStops.delete(id);
        }
        this._tasks.onSessionGone(machineId, sessionId, actor, snapshot.work);
        this._agents.onSessionGone(machineId, sessionId, snapshot.inbox);
        pins.removeSession(machineId, sessionId, snapshot.pins);
        pins.clearHidden(machineId, sessionId, snapshot.hidden || []);
        for (const username of projectFolders.removeSession(machineId, sessionId, snapshot.filings)) this._pushSessions(username);
        pins.saveStop(id, null);
        m.stopRequests.delete(id);
      } catch (error) {
        for (const browser of this.browsers.values()) {
          const user = browser.user.username;
          if (user === actor || projectFolders.folderOf(user, machineId, sessionId)) {
            this._folderWriteFailed(browser, { type: 'stop_terminal', machineId }, error);
          }
        }
      }
    }
  }

  _stopResult(machineId, msg) {
    if (typeof msg.requestId !== 'string' || typeof msg.sessionId !== 'string') return;
    const m = this.machines.get(machineId);
    const request = m.stopRequests.get(msg.requestId);
    if (!request || request.sessionId !== msg.sessionId) return;
    if (msg.type === 'pty_killed') {
      request.state = 'killed';
      return;
    }
    // A binding cleanup error follows a successful kill. The next list still confirms it.
    const browser = this.browsers.get(request.browserId);
    if (browser && this._canAccess(browser, machineId, msg.sessionId)) this._sendTo(browser, { ...msg, machineId });
    if (msg.code !== 'stop_cleanup_failed') {
      request.state = 'failed';
      try {
        pins.saveStop(msg.requestId, null);
        m.stopRequests.delete(msg.requestId);
      } catch (error) {
        // Leave the failure marked so the next list retries only cancellation.
        for (const b of this.browsers.values()) if (b.user.username === request.actor) {
          this._folderWriteFailed(b, { type: 'stop_terminal', machineId, sessionId: msg.sessionId }, error);
        }
      }
    }
  }

  /**
   * 开发机本地的旧文件夹（lib/session-metadata.js）导进各自主人的项目文件夹树。
   * 每次开发机上报 folders 都会走到这里，导过的不会再导（幂等，见 session-folders.mts），
   * 所以机器什么时候上线、relay 重启多少次都一样；开发机上的旧数据原样留着，不删。
   * 主人按「文件夹归属台账 → 这台机器的默认主人」认，都没有的先不导（只有管理员见过它们）。
   */
  _importLegacyFolders(machineId, legacyFolders) {
    const ownerOf = (folderId) => owners.getFolderOwner(machineId, folderId) || this._defaultOwnerOf(machineId);
    const treeOwners = projectFolders.importLegacyFolders(machineId, legacyFolders, ownerOf);
    const filedOwners = projectFolders.importLegacyAssignments(machineId, this.machines.get(machineId)?.sessions);
    if (treeOwners.length) console.log(`[relay] machine ${machineId}: 旧文件夹已导入 ${treeOwners.join('、')} 的项目文件夹`);
    for (const username of treeOwners) this._pushProjectFolders(username);
    for (const username of filedOwners) this._pushSessions(username, machineId);
  }

  /**
   * 存量文件夹补登归属：每台开发机连上后只跑一次。
   * 08-02 之前建的文件夹没有归属记录，导入项目文件夹时不知道该进谁的树；
   * 这里用已确定的会话归属反推，只登记能唯一确定的那些（见 inferFolderOwners）。
   * 一次性迁移不能常驻 —— 否则它会变成「无主文件夹自动归属最近往里放会话的人」这条
   * 谁也没打算要的长期规则。
   */
  _claimLegacyFolders(machineId, folders) {
    const unowned = (folders || []).filter(f => f?.id && !owners.getFolderOwner(machineId, f.id));
    if (!unowned.length) return;
    // 推断要看整棵树（父子链），登记只动当前无主的那些
    const m = this.machines.get(machineId);
    const inferred = owners.inferFolderOwners(machineId, folders, m?.sessions || []);
    const claimed = unowned
      .filter(f => inferred.has(f.id))
      .map(f => ({ machineId, id: f.id, owner: inferred.get(f.id) }));
    if (!claimed.length) return;
    owners.setFolderOwners(claimed);   // 一次落盘，不是每个文件夹写一次全库
    console.log(`[relay] machine ${machineId}: 存量文件夹补登归属 ${claimed.length} 个`);
  }

  /**
   * open_terminal 是否算「新建会话」：台账里无主，且机器在线、已报过会话列表、列表里没有它。
   * 以前只看「列表里没有」—— 机器离线或刚重连还没报列表时，拿别人的 sessionId 打开
   * 就会把归属改到自己名下，机器回来后直接接管对方的终端。
   */
  _isUnclaimedNewSession(machineId, sessionId) {
    if (owners.getOwner(machineId, sessionId)) return false;
    const m = this.machines.get(machineId);
    return !!m?.sessionsKnown && !this._machineHasSession(machineId, sessionId);
  }

  /** 会话是否已在该机器上运行（用于区分「新建会话」与「attach 已有会话」）。 */
  _machineHasSession(machineId, sessionId) {
    const sessions = this.machines.get(machineId)?.sessions || [];
    return sessions.some(s => sessionIdOf(s) === sessionId);
  }

  // ── 心跳管理 ────────────────────────────────────────────────
  // 对每个 ws 连接启动 ping 定时器，超时未 pong 则主动断开。
  // 控制帧插不进一条大消息的中间：慢网上传文件时 pong、下载文件时 ping 都要排队，所以收到的字节还在涨就继续等，
  // 有没发完的积压就按积压加时；两种情况从第一个没回的 ping 起最多等 busyMs。
  _startHeartbeat(ws, label, { onPing, ...times } = {}) {
    this._stopHeartbeat(ws);
    const { pingMs, pongMs, drainBytesPerSec, busyMs } = { ...this._heartbeat, ...times };
    const socket = ws._socket;
    const state = { pingInterval: null, pongTimeout: null, pingAt: 0, bytesRead: 0 };
    const arm = (delay) => {
      const left = state.pingAt + busyMs - Date.now();
      state.bytesRead = socket.bytesRead;
      state.pongTimeout = setTimeout(() => {
        if (socket.bytesRead > state.bytesRead && Date.now() - state.pingAt < busyMs) { arm(pongMs); return; }
        console.warn(`[relay] 💀 ${label} 心跳超时，断开连接`);
        ws.terminate();  // 强制断开，触发 close 事件走正常清理流程
      }, Math.min(delay, left));
    };
    state.pingInterval = setInterval(() => {
      if (ws.readyState !== 1) { this._stopHeartbeat(ws); return; }
      // 上一个 ping 还在等时照样发：开发机靠收到 ping 判断连接活着（lib/ws-client.js）。但定时器只有一个
      const backlog = ws.bufferedAmount;
      ws.ping();
      if (!state.pongTimeout) {
        state.pingAt = Date.now();
        arm(pongMs + backlog / drainBytesPerSec * 1000);
      }
      onPing?.();   // 可能在这里断开连接（_stopHeartbeat），所以放最后
    }, pingMs);
    ws.on('pong', () => { clearTimeout(state.pongTimeout); state.pongTimeout = null; });
    this._pingTimers.set(ws, state);
  }

  _stopHeartbeat(ws) {
    const state = this._pingTimers.get(ws);
    if (!state) return;
    clearInterval(state.pingInterval);
    if (state.pongTimeout) clearTimeout(state.pongTimeout);
    this._pingTimers.delete(ws);
  }

  async initFeishu() { this.feishu = await FeishuSync.create(this); }

  registerMachine(machineId, ws, defaultWorkDir = '') {
    const prev = this.machines.get(machineId);
    if (prev) {
      console.warn(`[relay] ⚠️  machineId 碰撞: "${machineId}" 已存在，新连接将覆盖旧连接。请在各机器的 ~/.hare/config.json 中设置不同的 machineId。`);
      // 主动关掉旧连接：其 close 回调里有「cur.ws === ws」守卫，不会误删本次注册的新条目。
      if (prev.ws !== ws) this._cancelMachineReplies(machineId);
      if (prev.ws !== ws && prev.ws.readyState === 1) {
        try { prev.ws.close(4000, 'superseded by new connection'); } catch {}
      }
    }
    console.log(`[relay] machine registered: ${machineId}`);
    this._removedMachines.delete(machineId);
    // sessionsKnown = 这条连接是否已经报过 active_sessions（以 zmx 为准的真实列表）。
    // 报之前 sessions 是空的，「列表里没有」不能当成「机器上没有」（见 _isUnclaimedNewSession）。
    // lastLogged = 周期性消息上一次打日志时的摘要（见 _logMachineMessage），随连接重建清空
    // capabilities = 这条连接的 register 里声明的能力（旧 daemon 不报，按空处理）
    this.machines.set(machineId, {
      ws, sessions: [], sessionsKnown: false, defaultWorkDir, legacyFoldersClaimed: false, lastLogged: new Map(),
      capabilities: [], fileReads: new Map(), renameRequests: new Map(),
      feedOff: new Set(),   // 让 daemon 停发了 pty_data 的会话（relay_feed off）
      daemon: null,
      // 名单已确认退出、但 SQLite 尚未写下快照的停止操作。
      confirmedStops: new Map(),
      stopRequests: new Map(),
    });
    this._broadcastMachineList();
    if (!machineTokens.hasMachine(machineId)) this._refreshQuotaVisibility(machineId);
    this._agents.onMachineConnected(machineId);
  }

  unregisterMachine(machineId) {
    this.shows.offline(machineId);
    this.direct.unregister(machineId);
    this._cancelMachineReplies(machineId);
    this.machines.delete(machineId);
    if (!machineTokens.hasMachine(machineId)) this._refreshQuotaVisibility(machineId);
    for (const b of this.browsers.values()) {
      b.sessionSenders?.delete(machineId);
    }
    this._broadcastMachineList();
  }

  _cancelMachineReplies(machineId) {
    const prefix = `${machineId}\0`;
    const machine = this.machines.get(machineId);
    if (machine) {
      for (const [sessionId, waiting] of machine.renameRequests) {
        while (waiting.length) this._finishRename(machineId, sessionId, {
          type: 'rename_error', machineId, sessionId, code: 'machine_offline', params: { machineId },
        });
      }
    }
    for (const k of this._pendingReplies.keys()) if (k.startsWith(prefix)) this._pendingReplies.delete(k);
    for (const pending of this._ownRequests.values()) {
      if (pending.machineId === machineId) pending.offline();
    }
  }

  // 机器连接 close 处理。防陈旧关闭误删：同一 machineId 断线重连时，旧连接的
  // close 可能晚于新连接的 register（新条目已覆盖进 Map）。仅当 Map 里登记的
  // ws 仍是「我这条」时才注销，否则会把刚覆盖进来的新连接也一并删除，导致该
  // 机器从 machine_list 消失（日志仍在响、但浏览器永远看不到它）。
  _handleMachineClose(machineId, ws) {
    this._stopHeartbeat(ws);
    const cur = this.machines.get(machineId);
    if (cur && cur.ws === ws) {
      this.unregisterMachine(machineId);
      this._agents.onMachineClosed(machineId);
      this._migrations.onMachineClosed(machineId);
      this._tasks.onMachineClosed(machineId);
      this.site.onMachineClosed(machineId);
      this.localDocs.closed(machineId);
      if (this.feishu) this.feishu.onMachineClosed(machineId);
      this._notifier.onMachineClosed(machineId);
      this.notifyStreams.changed();
    }
  }

  /** 凭据作废的连接：带着关闭码走关闭握手（对端据此续期或停手），但不等一个不回应的对端（ws 默认等 30 秒）。 */
  _evict(ws, code, reason) {
    ws.close(code, reason);
    setTimeout(() => ws.terminate(), EVICT_GRACE_MS).unref();
  }

  /**
   * 踢掉某台机器的连接。撤销 token / 换 token 之后必须调一次：
   * 鉴权只发生在握手那一刻，已经建立的连接不会因为台账变了自己断开。
   */
  disconnectMachine(machineId, reason = 'machine token revoked') {
    this.notifyStreams.changed();
    const m = this.machines.get(machineId);
    if (!m) {
      this._refreshQuotaVisibility(machineId); // join or revoke changed the offline catalog
      return false;
    }
    this._evict(m.ws, 4003, reason);
    this._handleMachineClose(machineId, m.ws);   // 当场注销：之后还发来的消息不再处理
    return true;
  }

  _noteListed(machineId, user) {
    let names = this._machineListedTo.get(machineId);
    if (!names) this._machineListedTo.set(machineId, names = new Set());
    names.add(user.username);
  }

  /** 移除了的机器里，这个人本来就知道的那些：没见过的机器，不能因为移除了反而把名字告诉他。 */
  _removedFor(user) {
    return [...this._removedMachines].filter(id => user.role === 'admin' || this._machineListedTo.get(id)?.has(user.username));
  }

  /** 管理员移除了一台机器（token 已撤销）：踢掉它的连接。页面据此知道它不会回来，不再说它只是不在线。 */
  removeMachine(machineId) {
    this._removedMachines.add(machineId);
    if (this.disconnectMachine(machineId)) return true;   // 注销时已经重推了 machine_list
    this._broadcastMachineList();
    return false;
  }

  /**
   * relay 要退出（SIGTERM / SIGINT）时调：所有连接以 code 关闭。开发机看到 1012（服务重启）就用更短的首次间隔、带抖动地重连
   * （lib/reconnect-backoff.mts），而不是当成网络故障；不发这个码的话它们只看得到 1006。
   */
  closeAll(code = 1012, reason = 'service restart') {
    this._flushSessionStatus();
    if (this.feishu) this.feishu.close();
    for (const m of this.machines.values()) { try { m.ws.close(code, reason); } catch {} }
    for (const b of this.browsers.values()) { try { b.ws.close(code, reason); } catch {} }
    this.notifyStreams.closeAll(code, reason);
  }

  getMachine(machineId) {
    return this.machines.get(machineId);
  }

  getAllSessions() {
    const result = [];
    for (const [machineId, { sessions }] of this.machines) {
      for (const s of sessions) result.push({ ...s, machineId });
    }
    return result;
  }

  _machineListMessage() {
    return {
      type: 'machine_list',
      // removed 在 PROJECTIONS.machine_list 里按看的人现算
      // stats 随连接（断线即没）；load 在 PROJECTIONS.machine_list 里按看的人现算
      machines: Array.from(this.machines.entries()).map(([machineId, m]) => ({
        machineId, defaultWorkDir: m.defaultWorkDir || '', stats: m.stats || null, capabilities: [...(m.capabilities || [])],
        daemon: m.daemon || null, launchOptions: m.launchOptions || [],
        ...(this.direct.urls(machineId) ? { direct: { urls: this.direct.urls(machineId) } } : {}),
      })),
    };
  }

  _quotaMachines(browser) {
    return browser.user.role === 'admin' ? null : machineTokens.launchMachineIds(this.machines.keys());
  }

  _refreshQuotaVisibility(machineId) {
    if (this.quotas.has(machineId)) this._broadcast({ type: 'account_quota' }, null, b => b.user.role !== 'admin');
  }

  _requestQuota(browser, force) {
    const allowed = this._quotaMachines(browser);
    const now = Date.now();
    let forwarded = false;
    for (const [machineId, machine] of this.machines) {
      if (!machine.capabilities.includes('quota/1') || (allowed && !allowed.has(machineId))) continue;
      if (!force && now - (this._quotaForwardedAt.get(machineId) ?? -Infinity) < QUOTA_REFRESH_INTERVAL_MS) continue;
      this._toMachine(machineId, { type: 'account_quota_refresh' });
      this._quotaForwardedAt.set(machineId, now);
      forwarded = true;
    }
    // 点了「刷新」却没有可问的开发机：回一份现有快照，前端据此结束「正在刷新」
    if (force && !forwarded) this._sendTo(browser, { type: 'account_quota' });
  }

  _receiveAccountQuota(machineId, accounts) {
    const snapshot = parseQuotaSnapshot(accounts);
    if (!snapshot) return;
    try {
      if (!this.quotas.replace(machineId, snapshot)) return;
    } catch (error) {
      console.error('[relay] account-quota.json:', error.code);
      this._broadcast({ type: 'account_quota_error', code: 'quota_save_failed', params: { machineId } },
        null, b => b.user.role === 'admin' || this._quotaMachines(b).has(machineId));
      return;
    }
    this._broadcast({ type: 'account_quota' });
  }

  _broadcastMachineList() {
    this._broadcast(this._machineListMessage());
  }

  /**
   * 归属或可见范围变更后重推各机器的会话列表（每个人看到的由投影现算）并让各机器重扫，
   * 不必等下一轮轮询才看到结果。
   */
  refreshSessionLists() {
    this.notifyStreams.changed();
    for (const b of this.browsers.values()) {
      for (const watchKey of [...b.watching.keys()]) {
        const { machineId, id } = owners.parseKey(watchKey);
        if (this._canAccess(b, machineId, id)) continue;
        this._releaseViewer(b, watchKey);
        this._denyAccess(b, 'sharing', machineId, id);
      }
      // 只拿了直连票、没经 relay 打开的订阅不在 watching 里，也要收回（否则开发机上照推不误）
      for (const watchKey of [...(b.direct?.keys() ?? [])]) {
        const { machineId, id } = owners.parseKey(watchKey);
        if (!this._canAccess(b, machineId, id)) this.direct.release(b, watchKey, 'revoked');
      }
    }
    for (const [machineId, m] of this.machines) {
      this._broadcast({ type: 'active_sessions', machineId, sessions: m.sessions });
    }
    this._toMachines({ type: 'scan_active' });
  }

  /** 能打开这个服务器的地址：集群里每一台（成员会增减，每次现取），只告诉管理员；其他人和单机时是配好的公开 https 地址，没配就没有。 */
  _entries(user) {
    if (this.cluster && user.role === 'admin') return this.cluster.cfg.nodes.map(n => new URL(n.url).origin);
    return this.publicHttpsOrigin ? [this.publicHttpsOrigin] : [];
  }

  _addBrowser(ws, user, ownOnly = false, capabilities = [], origin = undefined) {
    const browserId = ++this._browserId;
    const browser = {
      ws, user, ownOnly: !!ownOnly, capabilities, pageOrigin: pageOrigin(origin), watching: new Map(), pendingOpens: new Map(),
      sessionSenders: capabilities.includes(SESSION_DELTA_CAPABILITY) ? new Map() : null,
    };
    this.browsers.set(browserId, browser);
    console.log(`[relay] browser #${browserId} (${user.username}) connected, ${this.machines.size} machines`);
    // 身份下发：前端据此决定是否显示管理员才有的「隐藏他人会话」开关。
    // 走 WS 而不是再开一个 HTTP 接口 —— 身份的真源就是这条连接校验过的 JWT。
    // features：这个 relay 支持的、前端要据此切换做法的功能（新前端连旧 relay 时没有这个字段，按都不支持处理）
    const features = [sitePreview.FEATURE, 'show/1', DIRECT_FEATURE, NOTIFY_STREAM_FEATURE, PROJECT_PAGE_FEATURE, PROJECT_DOCS_FEATURE, TASK_DOCUMENT_FEATURE, PROJECT_MAIN_FEATURE];
    if (this.feishu) features.push('feishu-doc-sync/1', PROJECT_FEISHU_FEATURE);
    this._sendTo(browser, { type: 'whoami', username: user.username, role: user.role, features, publicHttpsOrigin: this.publicHttpsOrigin,
      serverId: notifyStore.serverId(), entries: this._entries(user) });
    this.openPages.connected(browser);
    if (user.role === 'admin' && this._statusWriteError) this._sendTo(browser, this._statusWriteError);
    // 项目文件夹树排在会话列表前面：先有树，会话到了才能直接落进文件夹里。
    // 前端以「收到过 project_folders」作为显示文件夹入口的前提（新前端配旧 relay 时没有入口）
    this._sendTo(browser, { type: 'project_folders' });
    this._sendTo(browser, this._machineListMessage());
    this._sendTo(browser, { type: 'account_quota' });
    for (const [machineId, m] of this.machines) {
      if (m.sessionsKnown) this._sendTo(browser, { type: 'active_sessions', machineId, sessions: m.sessions });
    }
    // 任务看板全量：前端以「收到过 tasks」作为显示看板入口的前提（新前端配旧 relay 时没有入口）
    this._sendTo(browser, this._tasks.listMessage());
    // 迁移记录全量：前端以「收到过 migrations」作为显示迁移入口的前提
    this._sendTo(browser, this._migrations.listMessage());
    this.shows.sendInitial(browser);
    return browserId;
  }

  /**
   * 该用户的 token_version 变了（改密码）：已建立的浏览器连接握手时的票已作废，
   * 以 4001 断开。前端收到 4001 会先拿最新票续期再重连，换过新票的设备无感。
   */
  disconnectUser(username) {
    this.notifyStreams.disconnect(username);
    for (const [browserId, browser] of [...this.browsers]) {
      if (browser.user.username !== username) continue;
      this.direct.releaseAll(browser, 'revoked');
      this._evict(browser.ws, 4001, 'Unauthorized');
      this._removeBrowser(browserId);   // 当场摘掉：之后还发来的消息（终端输入）不再处理
    }
  }

  /** 断线清理：先释放它看着的会话（否则开发机上的 attach 客户端永远挂着），再摘掉连接。 */
  _removeBrowser(browserId) {
    const browser = this.browsers.get(browserId);
    if (!browser) return;
    this.browsers.delete(browserId);
    this.openPages.disconnected(browser);
    this.shows.disconnect(browser);
    for (const machine of this.machines.values()) {
      for (const [path, [inFlight, ...queued]] of machine.fileReads) {
        // Consume an already-sent read even if its recipient left.
        machine.fileReads.set(path, [inFlight, ...queued.filter(r => r.browserId !== browserId)]);
      }
    }
    for (const [k, { waiting }] of [...this._pendingReplies]) {
      if (waiting.delete(browserId) && !waiting.size) this._pendingReplies.delete(k);
    }
    for (const watchKey of [...browser.watching.keys()]) this._releaseViewer(browser, watchKey);
    this.direct.releaseAll(browser);   // 签了票还没打开的也收回
  }

  /**
   * 切换该浏览器的会话可见范围（管理员的「隐藏他人会话」按钮）。
   *
   * 隐藏 = 服务端停止投递，不是前端不画：watching 里属于他人的会话立刻摘掉，
   * PTY 流当场断供，并回一条 pty_error 让前端沿用既有的「无权即摘 tab」逻辑关掉窗口。
   */
  _setVisibilityScope(browserId, ownOnly) {
    const browser = this.browsers.get(browserId);
    if (!browser) return;
    browser.ownOnly = !!ownOnly;

    for (const watchKey of [...browser.watching.keys()]) {
      const { machineId, id } = owners.parseKey(watchKey);
      if (this._canAccess(browser, machineId, id)) continue;
      this._releaseViewer(browser, watchKey);
      this._sendTo(browser, {
        type: 'pty_error', action: 'scope', machineId, sessionId: id,
        error: '已隐藏他人会话', code: 'others_hidden',
      });
    }
    this.refreshSessionLists();
    // 可见范围变了，消息列表（投影按可见性过滤）也要跟着重推，否则别人的线程还留在页面上
    this._sendTo(browser, this._agents.listAllMessages());
  }

  /**
   * 置顶 / 取消置顶一个会话（浏览器的 pin_session）。
   *
   * 置顶记在用户名下，不在连接上：同一个人开着的每个页面（桌面版、手机版、别的标签页）
   * 都要立刻看到同一份置顶组，所以改完把这台机器的会话列表重推给**这个人的所有连接**（_pushSessions）。
   */
  _setPinned(browser, machineId, sessionId, pinned) {
    const { username } = browser.user;
    const changed = pinned
      ? pins.pin(username, machineId, sessionId)
      : pins.unpin(username, machineId, sessionId);
    if (changed) this._pushSessions(username, machineId);
  }

  /**
   * 开发机发来的、只挂在某个会话上的事件（hook_event 的红绿灯 + 提示音、发起者未知的 pty_error）
   * 该给谁看。ids 是这件事可能对应的会话 id（hook_event 同时带 claude 侧 sessionId 与
   * tmuxSession，归属台账两种 key 都可能登记），任一可见即放行。一个 id 都没有的事件只发给
   * 全量视图的 admin —— 否则隐藏他人会话后，别人的会话跑完仍会在管理员这边响一声。
   */
  _canSeeSessionEvent(browser, machineId, ids) {
    const known = ids.filter(id => typeof id === 'string' && id);
    if (!known.length) return browser.user.role === 'admin' && !browser.ownOnly;
    return known.some(id => this._canAccess(browser, machineId, id));
  }

  /**
   * 开发机消息的日志。pty_data 是每帧终端输出都走的热路径，逐条打日志比转发本身还贵，不打；
   * 周期性推送（QUIET_LOG_TYPES）只在摘要变化时打一行。
   */
  _logMachineMessage(machineId, msg) {
    // 迁移的文件块与进度同 pty_data 一样是热路径（每 256KB 一条），不打日志；直接浏览的每个文件、每一块同理
    if (msg.type === 'pty_data' || msg.type === 'migrate_chunk' || msg.type === 'migrate_pull' || msg.type === 'migrate_progress'
      || msg.type === 'site_meta' || msg.type === 'site_chunk') return;
    const detail = msg.type === 'active_sessions' ? `(${(msg.sessions||[]).length} active)` :
      msg.type === 'folders' ? `(${(msg.folders||[]).length} folders)` : '';
    const logged = this.machines.get(machineId)?.lastLogged;
    if (logged && QUIET_LOG_TYPES.has(msg.type)) {
      if (logged.get(msg.type) === detail) return;
      logged.set(msg.type, detail);
    }
    console.log(`[relay] machine ${machineId} → ${msg.type} ${detail}`);
  }

  /** @param bytes 这一帧的负载字节数（ws 收到的 Buffer 长度；直接调用时按 raw 现算） */
  handleMachineMessage(machineId, raw, bytes = Buffer.byteLength(raw)) {
    let msg;
    try { msg = JSON.parse(raw); } catch { msg = null; }
    this.traffic.ingress('m2b', msg?.type, bytes, null, machineId);
    if (!msg || typeof msg !== 'object') return;
    // 旧 daemon 连上时先发的一份：行里是 agent 的对话 id，不是会话名；会话列表只认随后的 active_sessions
    if (msg.type === 'session_list') return;
    this._logMachineMessage(machineId, msg);

    if (msg.type === 'register') {
      const m = this.machines.get(machineId);
      if (!m) return;
      if (msg.defaultWorkDir) m.defaultWorkDir = msg.defaultWorkDir;
      m.capabilities = Array.isArray(msg.capabilities) ? msg.capabilities.filter(c => typeof c === 'string') : [];
      m.feedOff.clear();   // daemon 每次连上都从照发开始
      m.daemon = sanitizeDaemonInfo(msg.daemon);
      m.launchOptions = parseLaunchOptions(msg.launchOptions).options;
      this.direct.register(machineId, m.capabilities, msg.direct);
      const relayBuild = versionInfo.buildInfo();
      if (m.daemon && !versionInfo.sameBuild(m.daemon, relayBuild)) {
        console.log(`[relay] machine ${machineId} 的代码版本 ${versionInfo.describe(m.daemon)} 与 relay ${versionInfo.describe(relayBuild)} 不同`);
      }
      this._broadcastMachineList();          // machine_list 带 capabilities，能力变了也要重推
      this._agents.onMachineRegistered(machineId);
      if (this.feishu) this.feishu.onMachineRegistered(machineId);
      this._migrations.onMachineRegistered(machineId);   // relay 重启后等它重连来做的回滚
      this.clusterJoin?.onMachineRegistered(machineId);   // 可接任的开发机：让它自检、加入集群（docs/multi-relay.md 第 8 节）
      return;
    }
    if (msg.type === 'account_quota') {
      this._receiveAccountQuota(machineId, msg.accounts);
      return;
    }
    // 负载上报（docs/agent-tasks.md 4.2 节）：存在机器表里，随连接；旧 daemon 不报，stats 为 null
    if (msg.type === 'machine_stats') {
      const m = this.machines.get(machineId);
      const stats = m && sanitizeStats(msg);
      if (!stats) return;
      m.stats = stats;
      recordPressure(m, stats, Date.now());
      this._broadcast({ type: 'machine_stats', machineId, stats });
      this._tasks.onLoadChanged();
      return;
    }
    if (this.feishu && this.feishu.handleMachineMessage(machineId, msg)) return;
    // 对话迁移：步骤回执、文件块转发、进度
    if (this._migrations.handleMachineMessage(machineId, msg)) return;
    if (this.clusterJoin?.handle(machineId, msg)) return;
    if (this._workerSpawns.machineMessage(machineId, msg)) return;
    // 直接浏览：文件元信息、数据块、项目根、刷新检测的 stat 结果
    if (this.localDocs.machine(machineId, msg)) return;
    if (msg.type === 'show_resolved') {
      this.shows.resolved(machineId, msg);
      return;
    }
    if (this.site.handleMachineMessage(machineId, msg)) return;
    if (msg.type === 'agent_skills') {
      if (typeof msg.sessionId !== 'string' || typeof msg.requestId !== 'string') return;
      const { sessionId, requestId, type } = msg;
      const validSkills = Array.isArray(msg.skills) && msg.skills.every(skill => skill && typeof skill.name === 'string'
        && typeof skill.description === 'string' && (skill.descriptionZh === undefined || typeof skill.descriptionZh === 'string')
        && (skill.invocation === undefined || skill.invocation === 'codex-skill'));
      if (typeof msg.code === 'string') {
        this._deliverReply(machineId, { type, sessionId, requestId, code: msg.code, params: msg.params });
      } else if (validSkills) {
        this._deliverReply(machineId, { type, sessionId, requestId, skills: msg.skills });
      } else {
        this._deliverReply(machineId, { type, sessionId, requestId, code: 'invalid_message_field', params: { field: 'skills' } });
      }
      return;
    }
    // 会话间消息：agent_* 请求、msg_* 回执、读输出结果（没登记的 agent_* 在里面直接丢弃）
    if (this._agents.handleMachineMessage(machineId, msg)) return;
    if (msg.type === 'pty_error' && (!msg.action || msg.action === 'pty_open')) {
      const launch = projectFolders.pendingLaunch(machineId, msg.sessionId);
      if (launch) try { projectFolders.cancelLaunch(machineId, msg.sessionId); } catch (error) {
        for (const b of this.browsers.values()) if (b.user.username === launch.owner) this._folderWriteFailed(b, { type: 'open_terminal', machineId, sessionId: msg.sessionId }, error);
      }
    }
    if (msg.type === 'pty_data') {
      // 带 browserId = 定向回该浏览器（补屏快照），否则广播给所有观众。
      // 可见性判定统一在 _sendTo 的 VISIBILITY 里，两条路都要过。
      // 开发机的原始 PTY 消息只有 sessionId；浏览器需要 machineId 区分不同机器的
      // 同名 zmx 会话。补齐后只序列化一次，所有观众复用同一份字符串。
      const routed = { ...msg, machineId };
      const payload = JSON.stringify(routed);
      if (msg.browserId) {
        this._sendTo(this.browsers.get(msg.browserId), routed, payload);
      } else if (this._broadcast(routed, payload) === 0) {
        // 一个经 relay 的观众也没有（都走直连了）：让 daemon 别再发，省下开发机到 relay 这一段
        this._pauseFeed(machineId, msg.sessionId);
      }
      return;
    }
    // 会话改名后同步归属台账，否则改名会把会话变成无主（普通用户从列表里丢失）。
    // 新名由开发机给出（zmx 侧真实结果），relay 不自行推算。
    if (msg.type === 'session_renamed') {
      this._resumeFeed(machineId, msg.oldSessionId);   // 停发的账按会话名记，改名后从照发重新开始
      owners.renameSession(machineId, msg.oldSessionId, msg.newSessionId);
      this.shows.move({ machineId, sessionId: msg.oldSessionId }, { machineId, sessionId: msg.newSessionId });
      this._workerSpawns.move({ machineId, sessionId: msg.oldSessionId }, { machineId, sessionId: msg.newSessionId });
      pins.renameSession(machineId, msg.oldSessionId, msg.newSessionId);
      this._notifier.rename(machineId, msg.oldSessionId, msg.newSessionId);
      let refiled = [];
      this._safely('项目文件夹 renameSession', () => { refiled = projectFolders.renameSession(machineId, msg.oldSessionId, msg.newSessionId); });
      this._agents.onSessionRenamed(machineId, msg.oldSessionId, msg.newSessionId);
      this._safely('文档批注 renameSession', () => this.localDocs.renameSession(machineId, msg.oldSessionId, msg.newSessionId));
      this._tasks.onSessionRenamed(machineId, msg.oldSessionId, msg.newSessionId);
      for (const username of refiled) this._pushSessions(username);   // 任务先换成新名字，不然会算成不在项目里，多发一次
      this._finishRename(machineId, msg.oldSessionId, { type: 'session_action_succeeded', action: 'rename_session' });
      // 也要下发给浏览器：sessionId 就是 zmx 名，改完之后开着的那个标签还指着旧名，
      // 下次重连时 open_terminal 会照旧名**新建**一个空会话（手机切后台就重连，尤其明显）。
      this._broadcast({ ...msg, machineId });
      this._scheduleSessionStatusFlush();
      this.notifyStreams.changed();
      return;
    }
    if (msg.type === 'hook_event') {
      this._inferHookSessionOwner(machineId, msg);
      const changed = this._notifier.onHookEvent(machineId, msg);
      this._broadcast({ ...msg, machineId });
      if (changed) {
        this._broadcast({ type: 'active_sessions', machineId, sessions: this.machines.get(machineId).sessions });
        this.notifyStreams.changed();
      }
      this._scheduleSessionStatusFlush();
      return;
    }
    // 目录列表 / 文件内容回执只回给发起请求的浏览器。以前是无差别广播，
    // 任何人点开一个文件，所有登录用户都收到全文。
    if (msg.type === 'dir_entries') {
      this._deliverDirectory(machineId, msg);
      return;
    }
    if (msg.type === 'file_content') {
      this._deliverFileRead(machineId, msg);
      return;
    }
    if (msg.type === 'rename_error' || (msg.type === 'pty_error' && msg.action === 'rename_session')) {
      this._finishRename(machineId, msg.sessionId, { ...msg, type: 'rename_error', machineId });
      return;
    }
    if (REPLY_TYPES[msg.type]) {
      this._deliverReply(machineId, msg);
      return;
    }
    if (msg.type === 'pty_killed' || (msg.type === 'pty_error' && msg.action === 'stop_terminal')) {
      this._stopResult(machineId, msg);
      return;
    }
    if (msg.type === 'terminal_launch_wait') {
      if (typeof msg.waiting !== 'boolean' || typeof msg.sessionId !== 'string' || !Number.isSafeInteger(msg.browserId)) return;
      const browser = this.browsers.get(msg.browserId);
      if (browser && browser.watching.has(owners.key(machineId, msg.sessionId)) && this._canAccess(browser, machineId, msg.sessionId)) {
        this._sendTo(browser, { type: msg.type, machineId, sessionId: msg.sessionId, waiting: msg.waiting });
      }
      return;
    }
    if (msg.type === 'pty_error' && msg.browserId) {
      this._sendTo(this.browsers.get(msg.browserId), { ...msg, machineId });
      return;
    }
    // 上传回执：同一会话可能有多个观众，路径只回给按下 Cmd+V 的那个浏览器
    if (msg.type === 'file_uploaded') {
      this._sendTo(this.browsers.get(msg.browserId), { ...msg, machineId });
      return;
    }
    // active_sessions 是前端会话列表的真正数据源 —— 隔离的本体。
    if (msg.type === 'active_sessions_delta') {
      const machine = this.machines.get(machineId);
      if (!machine?.sessionsKnown || !machine.capabilities.includes(SESSION_DELTA_CAPABILITY)) return;
      const sessions = applySessionDelta(machine.sessions, msg);
      if (!sessions) return;
      msg = { type: 'active_sessions', sessions };
    }
    if (msg.type === 'active_sessions') {
      const m = this.machines.get(machineId);
      const firstReport = !!m && !m.sessionsKnown;
      if (m) {
        if (!Array.isArray(msg.sessions)) return;
        this._notifier.onActiveSessions(machineId, msg.sessions);
        const earlier = m.sessions;
        m.sessions = msg.sessions;
        m.sessionsKnown = true;
        this._workerSpawns.sessions(machineId);
        this._reattachViewers(machineId, m.sessions, firstReport);
        this._confirmStops(machineId, m);
        for (const session of m.sessions) {
          const sessionId = session.sessionId || session.id;
          const launch = projectFolders.pendingLaunch(machineId, sessionId);
          if (!launch) continue;
          try {
            projectFolders.confirmLaunch(machineId, sessionId);
          } catch (error) {
            for (const b of this.browsers.values()) if (b.user.username === launch.owner) {
              this._folderWriteFailed(b, { type: 'open_terminal', machineId, sessionId }, error);
            }
          }
        }
        // 旧归属补导：旧文件夹导入时没在跑、现在才出现的会话（崩溃恢复）。要在广播之前，投影才带得上
        this._safely('项目文件夹 importLegacyAssignments', () => projectFolders.importLegacyAssignments(machineId, m.sessions));
        this._safely('自动挂项目目录', () => this._mountRoots(machineId, m.sessions, earlier));
      }
      this._broadcast({ ...msg, machineId });
      this._scheduleSessionStatusFlush();
      this.notifyStreams.changed();
      this._agents.onSessionsUpdated(machineId, firstReport);   // 等会话状态（phase）变化的 wait
      this._tasks.onSessionsUpdated(machineId);    // 跟随 conversationId、补发派活、自动释放、自动指派
      return;
    }
    // 开发机本地的旧文件夹树。界面只认 relay 上的项目文件夹，这条消息不再下发给浏览器，只用来导入。
    if (msg.type === 'folders') {
      const m = this.machines.get(machineId);
      if (!m) return;
      // 归属反推只在这台机器连上后的首轮跑一次。开发机总是先发 active_sessions
      // 再发 folders（_sendActiveSessions 成对发送），所以这时归属证据已经齐了。
      if (!m.legacyFoldersClaimed) {
        this._claimLegacyFolders(machineId, msg.folders);
        m.legacyFoldersClaimed = true;
      }
      this._safely('项目文件夹 importLegacyFolders', () => this._importLegacyFolders(machineId, msg.folders));
      return;
    }
    // 不带 browserId 的 pty_error：开发机执行某条转发命令（pty_input / pty_resize / rename 等，
    // 这些消息里没有 browserId）失败的回执，relay 不知道是谁发起的。只给看得见这个会话的人 ——
    // 以前无差别广播，会话名和报错原文会漏给所有登录用户。
    if (msg.type === 'pty_error') {
      this._broadcast({ ...msg, machineId }, null, b => this._canSeeSessionEvent(b, machineId, [msg.sessionId]));
    }
  }

  /**
   * 开发机的 hook_event 同时带着 Claude UUID（sessionId）和所在窗口（tmuxSession）。
   * 用窗口对应的会话归属登记 UUID，后续仅带 UUID 的事件也能送给主人。
   *
   * zmx 窗口名有两种来路：dashboard 建的是 cc-<sessionId>，手动建的就是 sessionId 本身，
   * 所以两种 key 都查。只在 UUID 还无主、且 zmx 那头恰好对应**一个**主人时登记 ——
   * 已有主的 UUID 绝不改归属，对不上或对出两个人都不下结论。
   * 只从开发机连接进来（hook_event 不在 BROWSER_POLICY 里，浏览器发了也会被丢弃）。
   */
  _inferHookSessionOwner(machineId, msg) {
    const { sessionId, tmuxSession } = msg;
    if (typeof sessionId !== 'string' || !sessionId || typeof tmuxSession !== 'string' || !tmuxSession) return;
    if (sessionId === tmuxSession || owners.getOwner(machineId, sessionId)) return;
    const keys = tmuxSession.startsWith('cc-') ? [tmuxSession, tmuxSession.slice(3)] : [tmuxSession];
    const found = new Set(keys.map(k => owners.getOwner(machineId, k)).filter(Boolean));
    if (found.size !== 1) return;
    owners.setOwner(machineId, sessionId, [...found][0]);
  }

  /**
   * 入站鉴权：按 BROWSER_POLICY 判定，未登记的消息类型一律拒绝。
   * 前端过滤只是障眼法 —— 不在这里拦，对方改个 sessionId 就能操作别人的会话。
   */
  _authorize(browser, msg) {
    // hasOwn：msg.type 是外部输入，'constructor' 之类会顺着原型链查到 Object 的成员
    const policy = Object.hasOwn(BROWSER_POLICY, msg.type) ? BROWSER_POLICY[msg.type] : null;
    if (!policy) return false;
    if (!policy.noMachine && (typeof msg.machineId !== 'string' || !msg.machineId)) return false;
    if (policy.open) return true;
    if (policy.documentSession) {
      if (msg.sessionId == null || this._canReadSessionDocument(browser, msg.machineId, msg.sessionId)) return true;
      this._sendTo(browser, { type: REPLY_MATCH[msg.type].reply, machineId: msg.machineId, path: msg.path, requestId: msg.requestId,
        code: 'session_forbidden', error: 'You do not have access to this session' });
      return false;
    }

    if (policy.task) {
      const taskId = policy.task(msg);
      if (typeof taskId !== 'string' || !taskId || !this._tasks.canBrowserSee(browser, taskId)) {
        this._denyTask(browser, msg);
        return false;
      }
    }
    if (policy.taskSession) {
      const sessionId = policy.taskSession(msg);
      if (sessionId !== undefined && (typeof msg.machineId !== 'string' || !msg.machineId || typeof sessionId !== 'string'
        || !sessionId || !this._canAccess(browser, msg.machineId, sessionId))) {
        this._denyTask(browser, msg);
        return false;
      }
    }

    if (policy.migration) {
      const sessionId = policy.migrationSession?.(msg);
      const id = policy.migrationId?.(msg);
      const okSession = !policy.migrationSession || (typeof msg.machineId === 'string' && msg.machineId && typeof sessionId === 'string'
        && sessionId && this._canAccess(browser, msg.machineId, sessionId));
      const okId = !policy.migrationId || (typeof id === 'string' && id && this._migrations.canBrowserSee(browser, id));
      if (!okSession || !okId) {
        this._denyMigration(browser, msg);
        return false;
      }
      return true;
    }

    if (policy.optionalSession) {
      const sessionId = policy.optionalSession(msg);
      if (sessionId != null) {
        if (typeof msg.machineId !== 'string' || !msg.machineId || typeof sessionId !== 'string' || !sessionId) return false;
        if (!this._canAccess(browser, msg.machineId, sessionId)) {
          this._denyAccess(browser, msg.type, msg.machineId, sessionId);
          return false;
        }
      }
    }

    if (FOLDER_TREE_TYPES.has(msg.type) && msg.machineId != null) {
      this._sendTo(browser, { type: 'folder_error', action: msg.type, error: LEGACY_PAGE_ERROR, code: 'legacy_page_folders' });
      return false;
    }
    for (const folderId of (policy.folders ? policy.folders(msg) : [])) {
      if (folderId == null || projectFolders.ownsFolder(browser.user.username, folderId)) continue;
      this._denyFolder(browser, msg, folderId);
      // 页面上的改动是先改本地再等回推的：被拒的那一下（目标文件夹刚在别的页面被删了之类）
      // 要把权威的树和这台机器的会话重推一次，本地才会改回去，不会把原本在别的文件夹里的会话显示成没归类
      this._resyncFolders(browser, msg.machineId);
      return false;
    }
    if (policy.session) {
      const sessionId = policy.session(msg);
      if (typeof sessionId !== 'string' || !sessionId) return false;
      if (policy.claimSession && msg.create === true && this._workerSpawns.reserved(msg.machineId, sessionId)) {
        this._denyAccess(browser, msg.type, msg.machineId, sessionId);
        return false;
      }
      if (policy.composerReply && (typeof msg.requestId !== 'string' || !msg.requestId)) return false;
      if (policy.claimSession && msg.create === true && this.machines.get(msg.machineId)?.sessionsKnown === false
        && !owners.getOwner(msg.machineId, sessionId) && isClaimableSessionId(sessionId)) {
        // Only queues the form. Recheck folders, identity and inventory before granting a viewer or ownership.
        return true;
      }
      if (policy.claimSession && msg.create === true && this._isUnclaimedNewSession(msg.machineId, sessionId)) {
        // 无主、且机器确认没有这个会话 = 新建，归创建者所有
        if (!isClaimableSessionId(sessionId)) {
          this._denyAccess(browser, msg.type, msg.machineId, sessionId);
          return false;
        }
        owners.claimOwner(msg.machineId, sessionId, browser.user.username);
      } else if (!this._canAccess(browser, msg.machineId, sessionId)) {
        // 台账里已有主人时绝不改归属：非主人、非管理员、未被共享的一律拒绝
        if (policy.composerReply) {
          this._sendTo(browser, { type: policy.composerReply, machineId: msg.machineId, sessionId, requestId: msg.requestId, code: 'session_forbidden' });
        } else this._denyAccess(browser, msg.type, msg.machineId, sessionId);
        return false;
      }
      if (policy.ownerOnly && !owners.canControl(browser.user, msg.machineId, sessionId, { ownOnly: !!browser.ownOnly })) {
        this._denyAccess(browser, msg.type, msg.machineId, sessionId);
        return false;
      }
    }
    return true;
  }

  /** @param bytes 这一帧的负载字节数（ws 收到的 Buffer 长度；直接调用时按 raw 现算） */
  handleBrowserMessage(browserId, raw, bytes = Buffer.byteLength(raw)) {
    let msg;
    try { msg = JSON.parse(raw); } catch { msg = null; }
    const browser = this.browsers.get(browserId);
    // 收到的每一帧都记（被拒的也占了带宽）；目标机器只认在线的，免得浏览器随便填的 machineId 撑大统计
    if (browser) {
      const target = typeof msg?.machineId === 'string' && this.machines.has(msg.machineId) ? msg.machineId : null;
      this.traffic.ingress('b2m', msg?.type, bytes, browser.user.username, target);
    }
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
    if (STRING_FIELDS.some(f => msg[f] != null && typeof msg[f] !== 'string')) return;
    if (!browser) return;
    if (msg.position !== undefined && (!Number.isSafeInteger(msg.position) || msg.position < 0)) {
      this._sendTo(browser, { type: 'folder_error', action: msg.type, code: 'folder_invalid_position', error: 'Invalid folder position' });
      this._resyncFolders(browser, msg.machineId);
      return;
    }
    if (msg.type === 'pin_folder' && (typeof msg.folderId !== 'string' || !msg.folderId || typeof msg.pinned !== 'boolean')) return;
    if (msg.type === 'pin_in_folder' && typeof msg.pinned !== 'boolean') return;
    if (msg.type === 'set_title_source' && msg.source !== 'hare' && msg.source !== 'agent') return;
    if (msg.type === 'read_session_completion' && (typeof msg.completionId !== 'string' || !msg.completionId)) return;
    if (msg.type === 'open_terminal' && msg.create !== undefined && typeof msg.create !== 'boolean') return;
    if (msg.type === 'open_terminal' && msg.direct !== undefined && typeof msg.direct !== 'string') return;
    if (msg.type === 'close_terminal') {
      const key = owners.key(msg.machineId, msg.sessionId);
      if (browser.pendingOpens.delete(key) && !browser.watching.has(key)) return;
    }
    if (!this._authorize(browser, msg)) return;
    if (msg.type.startsWith('show_')) {
      this.shows.browser(browser, msg);
      return;
    }

    const watchKey = () => owners.key(msg.machineId, msg.sessionId);

    if (msg.type === 'account_quota_refresh') {
      this._requestQuota(browser, msg.force === true);
    } else if (msg.type === 'set_visibility_scope') {
      this._setVisibilityScope(browserId, msg.ownOnly);
    } else if (msg.type === 'read_session_completion') {
      const username = browser.user.username;
      if (this._notifier.read(msg.machineId, msg.sessionId, msg.completionId, username)) {
        this._pushSessions(username, msg.machineId);
        this.notifyStreams.changed();
      }
      this._flushSessionStatus(browser);
    } else if (msg.type === 'open_terminal') {
      // 带着刚签的订阅号 = 这个会话的输出改由开发机直推；没带 = 走 relay（直连断了退回来时，旧订阅在这里收回）
      this.direct.open(browser, watchKey(), msg.direct);
      const machine = this.machines.get(msg.machineId);
      if (!machine && msg.create === true) {
        this._sendTo(browser, { type: 'pty_error', machineId: msg.machineId, sessionId: msg.sessionId, code: 'machine_unavailable', error: 'Machine unavailable' });
        return;
      }
      if (!machine?.sessionsKnown && msg.create === true) {
        browser.pendingOpens.set(watchKey(), msg);
        this._sendTo(browser, { type: 'terminal_launch_wait', machineId: msg.machineId, sessionId: msg.sessionId, waiting: true });
        return;
      }
      const viewerSize = sanitizeSize(msg.cols, msg.rows);
      if (!machine?.sessionsKnown || (msg.create !== true && !this._machineHasSession(msg.machineId, msg.sessionId))) {
        browser.watching.set(watchKey(), viewerSize);
        if (!browser.pendingOpens.has(watchKey())) browser.pendingOpens.set(watchKey(), null);
        return;
      }
      browser.pendingOpens.delete(watchKey());
      this._forwardTerminal(browserId, browser, msg, viewerSize);
    } else if (msg.type === 'terminal_input') {
      const sent = this._toMachine(msg.machineId, { type: 'pty_input', sessionId: msg.sessionId, data: msg.data });
      // 输入框的一行带着 requestId：开发机已经不在，页面还没听说，让它把这一行放回输入框
      if (!sent && msg.requestId) this._sendTo(browser, { type: 'terminal_input_lost', machineId: msg.machineId, sessionId: msg.sessionId, requestId: msg.requestId });
    } else if (msg.type === 'terminal_resize') {
      const size = sanitizeSize(msg.cols, msg.rows);
      if (!size) return;          // 容器没布局好时算出来的假尺寸，丢掉
      browser.watching.set(watchKey(), size);
      this._syncSessionSize(msg.machineId, msg.sessionId, { force: !!msg.declare });
    } else if (msg.type === 'release_size') {
      // 面板切到后台：撤销它的尺寸声明，但**保留观众身份**。
      // 用 set(key, null) 而不是 delete —— delete 会让 _viewerCount 少一个，
      // 凑够 0 就误发 pty_close 把还开着的终端流掐断。
      if (!browser.watching.has(watchKey())) return;
      browser.watching.set(watchKey(), null);
      this._syncSessionSize(msg.machineId, msg.sessionId);
    } else if (msg.type === 'list_dir' || msg.type === 'read_file') {
      // 标签页可独立生成相同的请求号，转给 daemon 时为每次读取另分配唯一编号。
      const read = { type: msg.type, path: msg.path, requestId: randomUUID() };
      if (msg.type === 'read_file') {
        if (msg.sessionId != null) read.sessionId = msg.sessionId;
        if (typeof msg.knownMtime === 'number') read.knownMtime = msg.knownMtime;
        if (msg.includeProjectRoot === true) read.includeProjectRoot = true;
      }
      const sent = read.type === 'list_dir' ? this._toMachine(msg.machineId, read) : this._requestFileRead(msg.machineId, read, browserId);
      if (sent) this._expectReply(browserId, msg.machineId, read, msg.requestId ?? null);
      // 开发机不在线：当场回一条，页面不会一直停在「加载中…」。旧页面只看 error，所以 code 和 error 都带上
      else this._sendTo(browser, { type: REPLY_MATCH[msg.type].reply, machineId: msg.machineId, path: msg.path,
        requestId: msg.requestId, code: 'machine_unavailable', error: 'Machine unavailable' });
    } else if (msg.type === 'list_agent_skills') {
      const { sessionId, machineId, requestId } = msg;
      const reply = { type: 'agent_skills', machineId, sessionId, requestId };
      const machine = this.machines.get(machineId);
      if (!machine) this._sendTo(browser, { ...reply, code: 'machine_unavailable' });
      else if (!this._machineHasSession(machineId, sessionId)) this._sendTo(browser, { ...reply, code: 'session_not_found' });
      else if (!machine.capabilities.includes('agent-skills/1')) this._sendTo(browser, { ...reply, code: 'agent_skills_upgrade' });
      else if (this._toMachine(machineId, { type: msg.type, sessionId, requestId })) this._expectReply(browserId, machineId, msg);
      else this._sendTo(browser, { ...reply, code: 'machine_unavailable' });
    } else if (msg.type === 'direct_ticket') {
      const reply = { type: 'direct_ticket', machineId: msg.machineId, sessionId: msg.sessionId, requestId: msg.requestId };
      const issued = this._machineHasSession(msg.machineId, msg.sessionId)
        ? this.direct.issue(browser, msg.machineId, msg.sessionId, watchKey()) : null;
      this._sendTo(browser, issued ? { ...reply, ...issued } : { ...reply, code: 'direct_unavailable' });
    } else if (msg.type === 'list_composer_targets') {
      this._listComposerTargets(browser, msg);
    } else if (msg.type === 'close_terminal') {
      // 关闭浏览器 tab：最后一个观众走了才断 PTY，zmx 始终保留（claude 继续跑）
      this._releaseViewer(browser, watchKey());
    } else if (msg.type === 'stop_terminal') {
      const machine = this.machines.get(msg.machineId);
      if (machine?.ws.readyState !== 1) {
        // 确认框开着的时候机器下线了：什么都没停，所有人的置顶、归类原样留着
        this._sendTo(browser, {
          type: 'pty_error', action: 'stop_terminal', machineId: msg.machineId, sessionId: msg.sessionId,
          error: 'Machine unavailable', code: 'machine_unavailable',
        });
        return;
      }
      const expectsResult = machine.capabilities.includes('stop-result/1');
      const stop = { id: randomUUID(), machineId: msg.machineId, sessionId: msg.sessionId, actor: browser.user.username, expectsResult };
      try { pins.saveStop(stop.id, stop); } catch (error) {
        this._folderWriteFailed(browser, msg, error);
        return;
      }
      machine.stopRequests.set(stop.id, { sessionId: msg.sessionId, actor: stop.actor, browserId, state: expectsResult ? 'pending' : 'sent' });
      this._toMachine(msg.machineId, { type: 'pty_kill', sessionId: msg.sessionId, browserId, requestId: stop.id });
    } else if (TASK_BROWSER_TYPES.has(msg.type)) {
      this._tasks.handleBrowser(browser, msg);
    } else if (MIGRATION_BROWSER_TYPES.has(msg.type)) {
      this._migrations.handleBrowser(browser, msg);
    } else if (msg.type === 'doc_annotation') {
      void this.localDocs.browser(browser, msg);
    } else if (sitePreview.BROWSER_TYPES.has(msg.type)) {
      this.site.handleBrowser(browser, msg);
    } else if (msg.type === 'list_project_docs') {
      // knownHash：浏览器上次拿到的清单哈希，开发机清单没变就只回 unchanged（旧 daemon 不认，照回整份）
      const read = { type: 'list_project_docs', cwd: msg.cwd, requestId: randomUUID(),
        ...(typeof msg.knownHash === 'string' && msg.knownHash.length <= 128 && { knownHash: msg.knownHash }) };
      this._requestDocs(browser, browserId, msg, read);
    } else if (msg.type === 'read_project_asset') {
      // knownMtime：浏览器手里那份的修改时间，文件没变就只回 unchanged（旧 daemon 不认，照回内容）
      const read = { type: msg.type, cwd: msg.cwd, path: msg.path, sessionId: msg.sessionId, requestId: randomUUID(),
        ...(typeof msg.knownMtime === 'number' && { knownMtime: msg.knownMtime }) };
      this._requestDocs(browser, browserId, msg, read);
    } else if (msg.type === 'upload_file') {
      // 粘贴/拖入的文件：relay 只做转发，不落盘 —— 文件必须躺在跑 claude 的那台机器上
      const sent = this._toMachine(msg.machineId, {
        type: 'upload_file', browserId,
        sessionId: msg.sessionId, uploadId: msg.uploadId,
        name: msg.name, data: msg.data,
      });
      if (!sent) {
        this._sendTo(browser, {
          type: 'file_uploaded', uploadId: msg.uploadId,
          machineId: msg.machineId, sessionId: msg.sessionId,
          name: msg.name, error: 'Machine unavailable', code: 'machine_unavailable',
        });
      }
    } else if (msg.type === 'set_needs_you_hidden') {
      const { username } = browser.user;
      if (pins.setNeedsYouHidden(username, msg.machineId, msg.sessionId, msg.hidden)) {
        this._pushSessions(username, msg.machineId);
        this.notifyStreams.changed();
      }
    } else if (msg.type === 'pin_session') {
      this._setPinned(browser, msg.machineId, msg.sessionId, msg.pinned);
    } else if (msg.type === 'list_session_messages') {
      this._sendTo(browser, this._agents.listMessage(msg));
    } else if (msg.type === 'list_session_questions') {
      this._sendTo(browser, this._agents.questions.listMessage());
    } else if (msg.type === 'answer_session_question') {
      const error = this._agents.questions.answer(browser, msg);
      this._sendTo(browser, {
        type: 'session_question_result', ...(msg.requestId != null ? { requestId: msg.requestId } : {}),
        questionId: typeof msg.questionId === 'string' ? msg.questionId : null, ...(error ? { error } : {}),
      });
    } else if (msg.type === 'mark_messages_seen') {
      if (!Array.isArray(msg.messageIds) || !msg.messageIds.every(id => typeof id === 'string')) return;
      // 已读记在用户名下：同一个人的桌面、手机、别的标签页都要立刻看到未读数变化
      if (this._agents.markRead(browser.user.username, msg.machineId, msg.sessionId, msg.messageIds)) {
        const list = this._agents.listAllMessages();
        for (const b of this.browsers.values()) {
          if (b.user.username === browser.user.username) this._sendTo(b, list);
        }
      }
    } else if (msg.type === 'move_session' || msg.type === 'pin_in_folder' || FOLDER_TREE_TYPES.has(msg.type)) {
      try {
        if (msg.type === 'move_session') this._moveSession(browser, msg);
        else if (msg.type === 'pin_in_folder') this._pinInFolder(browser, msg);
        else this._editFolderTree(browser, msg);
      } catch (e) {
        this._folderWriteFailed(browser, msg, e);
      }
    } else if (msg.type === 'rename_session') {
      // 会话重命名：透传给目标开发机，由 ws-client 改 zmx 名。保留前缀先在这里拒掉（老 daemon 不用升级）
      const name = sanitizeTmuxName(msg.newName);
      if (this._workerSpawns.reserved(msg.machineId, name)) {
        this._sendTo(browser, { type: 'rename_error', machineId: msg.machineId, sessionId: msg.sessionId,
          code: 'rename_name_taken', params: { name } });
      } else if (name.startsWith(RESERVED_TMUX_PREFIX)) {
        this._sendTo(browser, {
          type: 'rename_error', machineId: msg.machineId, sessionId: msg.sessionId,
          error: `「${RESERVED_TMUX_PREFIX}」开头的名字留给 Dashboard 新建的会话，换一个名字`,
          code: 'reserved_session_name', params: { prefix: RESERVED_TMUX_PREFIX },
        });
      } else if (name === msg.sessionId && this.machines.has(msg.machineId)) {
        // The daemon does not emit a rename result when the public name stays the same.
        if (this._machineHasSession(msg.machineId, msg.sessionId)) {
          // The row may show the agent's title: typing the id then means "show this name", which only the daemon can record.
          // An older daemon would really rename the zmx session behind a cc- id.
          if (this.machines.get(msg.machineId).capabilities.includes('titles/1')) this._toMachine(msg.machineId, msg);
          this._sendTo(browser, { type: 'session_action_succeeded', action: 'rename_session' });
        } else this._sendTo(browser, { type: 'rename_error', machineId: msg.machineId, sessionId: msg.sessionId,
          code: 'rename_session_not_found', params: { sessionId: msg.sessionId } });
      } else if (this._toMachine(msg.machineId, msg)) {
        // The daemon synchronously handles each rename and replies in wire order.
        // Keep one position per request even when the same tab sends two, or leaves.
        const queue = this.machines.get(msg.machineId).renameRequests;
        if (!queue.has(msg.sessionId)) queue.set(msg.sessionId, []);
        queue.get(msg.sessionId).push(browserId);
      } else {
        this._sendTo(browser, {
          type: 'rename_error', machineId: msg.machineId, sessionId: msg.sessionId,
          code: 'machine_offline', params: { machineId: msg.machineId },
        });
      }
    } else if (msg.type === 'set_title_source') {
      this._setTitleSource(browser, msg);
    }
  }

  /** 选择由开发机记在对话绑定旁边（lib/agent-titles.mts）。成功时这一行的 title 会变，不另发回执；这里只回失败。 */
  _setTitleSource(browser, { machineId, sessionId, source, requestId }) {
    const reply = { type: 'title_source_error', machineId, sessionId, requestId };
    const machine = this.machines.get(machineId);
    if (machine && !machine.capabilities.includes('titles/1')) {
      this._sendTo(browser, { ...reply, code: 'title_source_unsupported' });
    } else if (!this._toMachine(machineId, { type: 'set_title_source', sessionId, source, requestId })) {
      this._sendTo(browser, { ...reply, code: 'machine_offline', params: { machineId } });
    }
  }

  _finishRename(machineId, sessionId, reply) {
    const requests = this.machines.get(machineId).renameRequests;
    const waiting = requests.get(sessionId);
    if (!waiting) return;
    const browser = this.browsers.get(waiting.shift());
    if (!waiting.length) requests.delete(sessionId);
    if (!browser) return;
    if (reply.type === 'rename_error' && !this._canAccess(browser, machineId, sessionId)) {
      this._denyAccess(browser, 'rename_session', machineId, sessionId);
    } else this._sendTo(browser, reply);
  }

  _listComposerTargets(browser, { machineId, sessionId, requestId }) {
    const reply = { type: 'composer_targets', machineId, sessionId, requestId };
    let caller;
    try { caller = identity.resolveCaller(this, machineId, { fromSessionId: sessionId }); }
    catch (error) {
      if (!(error instanceof identity.AgentError)) throw error;
      if (error.code === 'no_owner') this._sendTo(browser, { ...reply, code: 'composer_session_no_owner' });
      else this._sendTo(browser, { ...reply, code: 'session_not_found' });
      return;
    }
    const machines = [];
    const sessions = [];
    for (const [target, machine] of this.machines) {
      if (caller.shared && target !== machineId) continue;
      machines.push(target);
      for (const entry of machine.sessions) {
        const id = sessionIdOf(entry);
        if (id && this._canAccess(browser, target, id) && identity.canReach(caller, target, id)) {
          sessions.push({ machineId: target, sessionId: id });
        }
      }
    }
    this._sendTo(browser, { ...reply, sessions, machines });
  }

  /**
   * 单条消息、一次定时任务出错只丢这一次：异常冒到 ws 事件或定时器的回调外面就是整个进程退出（磁盘满时任何写入都会抛）。
   * 开发机消息里顺带的项目文件夹写入（导入、改名、清理）也单独包一层：落盘失败时 session-folders.mts
   * 已把内存退回、下一轮上报原样重来，不能让它打断同一条消息后面的处理（会话列表照样要广播）。
   */
  _safely(label, fn) {
    try { fn(); } catch (e) { console.error(`[relay] ${label} 处理失败:`, e); }
  }

  /**
   * 开发机的状态消息改了 session-status.json 的内容时调：攒 STATUS_FLUSH_MS 再写一次（固定窗口，不是每来一条就往后推，
   * 状态一直在变也保证每秒落一次盘）。写失败时内容还是脏的，下一条消息再排一次。退出前 flushSessionStatus 补写。
   */
  _scheduleSessionStatusFlush() {
    if (this._statusFlushTimer || !this._notifier.dirty) return;
    this._statusFlushTimer = setTimeout(() => this._flushSessionStatus(), STATUS_FLUSH_MS);
    this._statusFlushTimer.unref();
  }

  /** 把攒着的会话状态立刻写下去（relay 退出前调）。 */
  flushSessionStatus() {
    this._flushSessionStatus();
  }

  _flushSessionStatus(requester) {
    clearTimeout(this._statusFlushTimer);
    this._statusFlushTimer = null;
    try {
      this._notifier.flush();
      this._statusWriteError = null;
    } catch (error) {
      const detail = error.code || error.message;
      const message = { type: 'session_status_error', code: 'session_status_save_failed', params: { detail } };
      if (this._statusWriteError?.params.detail !== detail) {
        console.error('[relay] session-status.json:', error);
        this._broadcast(message, null, b => b.user.role === 'admin');
        this._statusWriteError = message;
      }
      if (requester && requester.user.role !== 'admin') this._sendTo(requester, message);
    }
  }

  /**
   * 升级之前就鉴权：开发机凭 x-machine-token（台账 / 旧式 token），浏览器凭查询串里的登录票；都不过回 HTTP 401、不建 WebSocket。
   * 机器 token 不对时照旧再试登录票（与以前 connection 里的顺序一致）。
   * @returns {{ machine: object } | { browser: object } | null}
   */
  _authenticateUpgrade(req, url) {
    const machineToken = req.headers['x-machine-token'];
    const machine = machineToken ? authenticateMachine(machineToken, req.headers['x-machine-id']) : null;
    if (machine) return { machine };
    const payload = verifyToken(url.searchParams.get('token'));
    return payload ? { browser: payload } : null;
  }

  attachToHttpServer(server) {
    // 不限制 path，让代理转发的各种路径都能连接（如 /proxy/3000/ws）
    // maxPayload：ws 默认 100 MiB，没鉴权的连接也能一帧撑爆内存。最大的正常帧是浏览器上传 20 MB 文件（base64 后约 27 MiB，
    // 见 frontend/src/terminal-upload 的 DEFAULT_MAX_UPLOAD_MB）；开发机回的文档 / 资源按默认上限都在 11 MiB 以内
    // （lib/project-docs.js 的 DEFAULT_MAX_*_KB）。超了 ws 以 1009 关掉这条连接。压缩帧按解压后的大小算。
    const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true, maxPayload: MAX_WS_PAYLOAD });
    server.on('upgrade', (req, socket, head) => {
      // 只要路径以 /ws 结尾就接受。请求行是外部输入：`GET http://[ HTTP/1.1` 这种
      // 解析不了的 URL 会让 new URL 抛错，冒出 upgrade 回调就是整个进程退出（不需要任何凭据）。
      let url = null;
      try { url = new URL(req.url, 'http://localhost'); } catch { /* 当作路径不匹配 */ }
      if (!url || !url.pathname.endsWith('/ws')) {
        socket.destroy();
        return;
      }
      if (url.pathname.endsWith(NOTIFY_STREAM_PATH)) {
        this.notifyStreams.upgrade(req, socket, head);
        return;
      }
      const auth = this._authenticateUpgrade(req, url);
      if (!auth) {
        // 浏览器看不到这个 401（只看到没连上就 1006），前端据此去续期（relay-reconnect.ts）；
        // daemon 认 HTTP 401（lib/reconnect-backoff.mts 的 rejected）
        rejectUpgrade(socket, 401);
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req, auth, url);
      });
    });
    wss.on('connection', (ws, req, auth, url) => {
      // 必须第一个挂上：对端发来非法帧（保留 opcode、坏 UTF-8、超长）时 ws 会 emit 'error'，
      // 没有监听者的 'error' 事件直接抛成未捕获异常，进程退出 —— 任何连上来的人都能一个包打挂 relay。
      // ws 随后自己关连接，close 回调照常走清理流程，这里只记一行。
      ws.on('error', (e) => console.warn(`[relay] WebSocket 连接异常已断开: ${e.code || e.message}`));

      // 开发机连接
      const machineAuth = auth.machine;
      if (machineAuth) {
        const { machineId } = machineAuth;
        if (machineAuth.bound) {
          machineTokens.touch(machineId);
          // 台账 token 报了别的名字：按台账为准，但要留一行日志 —— 这多半是
          // 某台机器的 config.json 被抄去了另一台（machineId 没改）。
          if (machineAuth.claimed) {
            console.warn(`[relay] machine ${machineId} 的 token 报了 machineId "${machineAuth.claimed}"，按台账为准`);
          }
        } else {
          console.warn(`[relay] machine ${machineId} 用的是未绑定机器的旧 token，建议用邀请码重装（hare join）`);
        }
        // 线上字节（压缩后），docs/traffic-stats.md。要在 registerMachine 之前：它会同步发首批消息
        this.traffic.track(req.socket, 'machines', machineId);
        this.registerMachine(machineId, ws);
        this._startHeartbeat(ws, `machine(${machineId})`);
        ws.on('message', (data) => {
          // A replaced socket may still deliver buffered frames before its close event.
          if (this.machines.get(machineId)?.ws === ws) {
            this._safely(`machine(${machineId})`, () => this.handleMachineMessage(machineId, data.toString(), data.length));
          }
        });
        ws.on('close', () => this._safely(`machine(${machineId}) 断开`, () => this._handleMachineClose(machineId, ws)));
        return;
      }

      // 浏览器连接（JWT，升级前已验过）：payload 里的身份决定这条连接能看到/操作哪些会话
      const payload = auth.browser;
      // 「隐藏他人会话」随 URL 一起带上：连上后再发消息切换的话，第一份全量列表
      // 已经推出去了，管理员每次刷新都会闪一下别人的会话。
      this.traffic.track(req.socket, 'users', payload.username);   // 在 _addBrowser 之前：它会同步发首批消息
      const browserId = this._addBrowser(ws, {
        username: payload.username,
        role: payload.role || 'user',   // 存量 JWT（24h 有效期）里没有 role
      }, url.searchParams.get('ownOnly') === '1', url.searchParams.getAll('capability'), req.headers.origin);
      this._startHeartbeat(ws, `browser(#${browserId})`);
      ws.on('message', (data) => this._safely(`browser(#${browserId})`, () => this.handleBrowserMessage(browserId, data.toString(), data.length)));
      ws.on('close', () => {
        this._stopHeartbeat(ws);
        this._safely(`browser(#${browserId}) 断开`, () => this._removeBrowser(browserId));
      });
    });
  }
}

module.exports = {
  RelayServer, addMachineTokens, hasMachineToken, authenticateMachine,
  sessionIdOf, sanitizeDaemonInfo, BROWSER_POLICY,
};
