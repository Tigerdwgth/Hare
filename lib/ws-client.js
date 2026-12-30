// lib/ws-client.js
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const WebSocket = require('ws');
const { AccountQuotaCollector } = require('./account-quota/collector.mts');
const { getMachineId, loadConfig, defaultConfig } = require('./config');
const { parseLaunchOptions } = require('./launch-options.mts');
const sessionMeta = require('./session-metadata');
const { saveUpload } = require('./upload-store');
const { createPtyOutputBatcher } = require('./pty-output-batcher');
const { tmuxNameToSessionId, sanitizeTmuxName, workerSessionName, CAPABILITY: MESSAGING_CAPABILITY, PUSH_CAPABILITY, MAX_TEXT } = require('./messaging/protocol');
const { realPathDeep, isBlockedRequest } = require('./file-access');
const projectDocs = require('./project-docs');
const { ProjectDocsLister } = require('./project-docs-list.mts');
const docSync = require('./doc-sync-files.mts');
const { dashboardTmuxName, getCleanEnv } = require('./pty-manager');
const { DaemonError, codeOf, paramsOf } = require('./daemon-errors.mts');
const terminal = require('./terminal/index.mts');
const { SessionInput } = require('./terminal/zmx-input.mts');
const { changeSession } = require('./terminal/session-lock.mts');
const { createSessionRenames } = require('./session-renames.mts');
const { STATS_CAPABILITY, createMachineStatsCollector, statsChanged } = require('./machine-stats');
const { firstGitInfo, invalidateGitInfo } = require('./git-info');
const { recentCwds } = require('./transcript-cwds');
const { lastInterrupt } = require('./claude-interrupt.mts');
// 版本上报（docs/install.md 第 10 节）：register 里带上代码版本、Node 与终端后端，relay 透传给 `hare doctor` / `hare upgrade`
const { buildInfo } = require('./version-info.mts');
// relay 证书校验（docs/install.md「relay 证书校验」）：默认校验，自签 / 内网 CA 配 centralServer.caFile
const relayHttp = require('./relay-http.mts');
// 断线重连的节奏：指数退避 + 抖动，按关闭原因分快慢（算法与理由见该文件开头）
const { createReconnectBackoff, classifyClose } = require('./reconnect-backoff.mts');
const { SessionListSender, SESSION_DELTA_CAPABILITY } = require('./session-delta.mts');
const { SessionTitles, TITLES_CAPABILITY } = require('./agent-titles.mts');

/** 每种断开原因在日志里怎么说。 */
const RECONNECT_REASON = {
  network: '连接断开',
  restart: 'relay 在重启',
  rejected: 'relay 拒绝了这台机器的令牌（无效或已被撤销）：管理员重新签发指名本机的邀请码（hare invite --machine-id <本机>）后 hare join；在此之前慢慢重试',
  tls: 'relay 的证书没通过校验（见上一行的修法，改完重启 daemon）；在此之前慢慢重试',
  superseded: '同一个 machineId 的另一个连接顶替了这一条：多半是两台机器用了同一个 machineId，或这台机器上起了两个 daemon；慢慢重试，免得互相顶掉',
};
// 直接浏览 HTML 看板（docs/project-docs.md 第 11 节）。这部分是 TypeScript（.mts），Node ≥ 22.18 才能直接跑：
// 低版本 Node 上不加载、不声明 site/1，daemon 其余功能照常 —— relay 看不到这个能力，前端退回单文件方式显示 HTML
const siteFiles = process.features.typescript ? require('./site-files.mts') : null;
const { AGENT_MODEL_CAPABILITY, readAgentModel } = require('./agent-model.mts');
const { SHOW_CAPABILITY, resolveShowTarget } = require('./show-target.mts');
const { DIRECT_CAPABILITY, RELAY_FEED_CAPABILITY } = require('./direct-ticket.mts');
const { RelayList } = require('./relay-list.mts');
const { RELAY_NODE_CAPABILITY } = require('./relay-node.mts');

/** register 里的 daemon 字段：哪份代码、哪个 Node、新建会话用哪个终端后端。 */
function daemonInfo() {
  const { version, commit, source } = buildInfo();
  return { version, commit, source, node: process.version, platform: process.platform, arch: process.arch, backend: 'zmx' };
}

// ── JSONL 工具函数（IO 优化版） ─────────────────────────────────

const PROJECTS_BASE     = path.join(os.homedir(), '.claude', 'projects');

// relay 转下来的字段原样来自浏览器。类型不对时 Buffer.from / node-pty 直接抛异常，
// 异常从 ws 的 message 回调冒出去就是 uncaughtException，整个 daemon 退出（实测一条
// 不带 data 的 pty_input 就够了）。所以分发前先按表核对字段类型，不合格的回 pty_error。
const isStr = (v) => typeof v === 'string';
const launchId = v => typeof v === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(v);
const optStr = (v) => v == null || isStr(v);
const optSize = (v) => v == null || (Number.isInteger(v) && v > 0);
const optCommand = (v) => v == null || (Array.isArray(v) && v.every(isStr));
const optStrList = (v) => v == null || (Array.isArray(v) && v.every(isStr));
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const optBool = (v) => v == null || typeof v === 'boolean';
// 人从网页发的消息没有发送会话：msg_deliver 的 from 为 null、改带 fromUser
const optObj = (v) => v == null || isObj(v);
const isOffset = (v) => Number.isInteger(v) && v >= 0;
const deliverText = (v) => isStr(v) && v.length <= MAX_TEXT;
const SESSION_ONLY = { sessionId: isStr };
// read_file / list_dir / upload_file / site_*（lib/site-files.mts）不在表里：它们的处理函数自己接异常，并用各自的回执类型报错
const MESSAGE_FIELDS = {
  ...docSync.DOC_SYNC_FIELDS,
  account_quota_refresh: {},
  list_agent_skills: { sessionId: isStr, requestId: isStr },
  read_agent_model: { sessionId: isStr, requestId: isStr },
  local_doc_check: { requestId: isStr, path: isStr },
  show_resolve: { requestId: isStr, sessionId: isStr, target: isStr, cwd: isStr, title: optStr },
  pty_open: { sessionId: isStr, cols: optSize, rows: optSize, command: optCommand, cwd: optStr, create: optBool, attachOnly: optBool },
  launch_worker: { sessionId: v => isStr(v) && v.length > 0 && v === workerSessionName(v), launchId,
    agent: v => ['claude', 'codex', 'opencode'].includes(v), cwd: isStr,
    first: v => isStr(v?.messageId) && isStr(v.threadId) && isStr(v.text) && isStr(v.from?.machineId) && isStr(v.from.sessionId) },
  inspect_worker: { sessionId: isStr, launchId: v => v === undefined || launchId(v) },
  pty_input: { sessionId: isStr, data: isStr },
  // 终端直连（lib/direct-terminal.mts）：relay 下发的签名密钥与收回订阅
  direct_key: { key: isStr, instance: isStr },
  direct_close: { subId: isStr, code: optStr },
  relay_feed: { sessionId: isStr, on: v => typeof v === 'boolean' },
  pty_resize: { sessionId: isStr, cols: optSize, rows: optSize },
  pty_close: SESSION_ONLY,
  pty_kill: { sessionId: isStr, browserId: optSize, requestId: optStr },
  rename_session: { sessionId: isStr, newName: isStr },
  set_title_source: { sessionId: isStr, source: v => v === 'hare' || v === 'agent' },
  move_session: { sessionId: isStr, folderId: optStr },
  create_folder: { name: optStr, parentId: optStr, folderId: optStr },
  rename_folder: { folderId: isStr, newName: optStr },
  delete_folder: { folderId: isStr },
  move_folder: { folderId: isStr, parentId: optStr },
  // 会话间消息（lib/messaging/）：relay 下发给本机执行的动作与回执
  relay_hello: { capabilities: optStrList, cluster: optObj },
  agent_result: { requestId: isStr },
  msg_deliver: {
    messageId: isStr, sessionId: isStr, text: deliverText, from: optObj, threadId: optStr, expectReply: optBool,
    fromUser: optStr,
    workerLaunchId: v => v === undefined || launchId(v),
    // 回信推送（msg-push/1）：回的是哪一条、是不是自动回复、原消息开头
    replyTo: optStr, auto: optBool, replyToText: optStr,
  },
  msg_cancel: { messageId: isStr },
  pty_capture: { requestId: isStr, sessionId: isStr, lines: optSize, pane: optStr },
  // agent 对话迁移（lib/migration/，docs/machine-load-and-migration.md 第 5 节）：relay 编排的步骤与文件块
  migrate_step: { migrationId: isStr, step: isStr, args: optObj },
  // 可接任的开发机（docs/multi-relay.md 第 8 节，lib/relay-node.mts）：自检 / 加入（config 里有集群密钥）/ 退出
  relay_node_prepare: {},
  relay_node_join: { config: isObj },
  relay_node_leave: {},
  migrate_pull: { migrationId: isStr, fileId: isStr, offset: isOffset },
  migrate_chunk: { migrationId: isStr, fileId: isStr, offset: isOffset, data: optStr, eof: optBool, error: optStr },
};

/** 字段类型不合格时抛带 code 的错（字段类型错误是协议问题，给稳定的 code 让前端按语言说）。 */
function assertMessageFields(msg) {
  const fields = MESSAGE_FIELDS[msg.type];
  if (!fields) return;
  for (const [key, ok] of Object.entries(fields)) {
    if (!ok(msg[key])) throw new DaemonError('invalid_message_field', `字段 ${key} 类型不合法（${typeof msg[key]}）`, { field: key });
  }
}

/** 回执里带上抛错的 code / params（不是 DaemonError 就只带 error 原文）。 */
function errorFields(error) {
  const code = codeOf(error);
  const params = paramsOf(error);
  return { error: error.message, ...(code ? { code } : {}), ...(params ? { params } : {}) };
}

// 把开发机协议的操作名映射回浏览器的请求，失败时保留终端并提示发起者。
const ERROR_ACTIONS = {
  pty_kill: 'stop_terminal',
};

// 文件列表缓存：避免每次都递归遍历目录
let _fileListCache = [];
let _fileListCacheTime = 0;
const FILE_LIST_CACHE_TTL = 15_000; // 15s 缓存目录结构

async function findJsonlFiles(dir) {
  const now = Date.now();
  if (now - _fileListCacheTime < FILE_LIST_CACHE_TTL && _fileListCache.length > 0) {
    return _fileListCache;
  }
  const results = [];
  await _findJsonlRecursive(dir, results, 0);
  _fileListCache = results;
  _fileListCacheTime = now;
  return results;
}

async function _findJsonlRecursive(dir, results, depth) {
  if (depth > 6) return; // 防止过深递归
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await _findJsonlRecursive(full, results, depth + 1);
    else if (entry.name.endsWith('.jsonl')) results.push(full);
  }
}

// ── scanActiveSessions：以 zmx session 为真实数据源 ──────────
// zmx session 存在 = 进程在运行，不依赖 .jsonl mtime（进程空闲不写文件）

function inferActiveSessionTool(sessionId, startCommand = '') {
  const sid = String(sessionId || '').trim().toLowerCase();
  const cmd = String(startCommand || '').trim().toLowerCase();

  const newMatch = sid.match(/^new-([a-z0-9]+)-/);
  if (newMatch?.[1]) {
    return newMatch[1] === 'cc' ? 'claude' : newMatch[1];
  }

  for (const tool of ['claude', 'codex', 'opencode', 'agy', 'zsh', 'bash', 'fish', 'dash', 'ksh', 'sh', 'vim']) {
    const pattern = new RegExp(`(^|[^a-z])${tool}([^a-z]|$)`);
    if (pattern.test(cmd)) return tool;
  }

  return 'unknown';
}

function mergeActiveSessionMetadata(terminalSessions, enriched) {
  return terminalSessions.map((t) => {
    const meta = enriched.get(t.sessionIdPrefix);
    return {
      sessionId: meta?.sessionId || t.sessionIdPrefix,
      cwd: meta?.cwd || t.cwd,
      mtime: meta?.mtime || t.activityMs || Date.now(),
      tool: t.workerLaunchId ? t.startCommand : (meta ? 'claude' : inferActiveSessionTool(t.sessionIdPrefix, t.startCommand)),
      createdAt: t.createdMs,
      backend: 'zmx',
      // 窗口编号：对不上对话 ID（如还没发话的 codex、裸 codex）的会话，靠它在右键菜单里给一个能认的编号
      ...(t.zmxName && { zmxName: t.zmxName }),
      ...(t.workerLaunchId && { workerLaunchId: t.workerLaunchId }),
    };
  });
}

/**
 * 运行中会话 + claude 对话记录的索引（会话行的 git 标记要读记录尾部的 cwd，见 _refreshGitInfo）。
 * @returns {Promise<{ sessions: object[], transcripts: { bySession: Map<string, string>, byConversation: Map<string, string> } }>}
 *   bySession       sessionId → 按 zmx 会话名配上的那份记录
 *   byConversation  对话 ID（文件名去掉 .jsonl）→ 记录路径；同名文件取最近写过的那份
 */
async function scanActiveSessionsWithTranscripts(bindings, terminalSessions) {
  const transcripts = { bySession: new Map(), byConversation: new Map() };
  // 1. 列出当前 Hare socket 目录的 zmx 会话，包括在该目录手动创建的会话。
  if (terminalSessions.length === 0) return { sessions: [], transcripts };

  // Claude 用对话 ID 给记录命名。只打开活动会话和它们绑定的对话记录。
  const activeIds = new Set(terminalSessions.filter(t => !t.workerLaunchId).map(t => t.sessionIdPrefix));
  const conversationIds = new Set();
  if (bindings) {
    for (const t of terminalSessions) {
      const entry = bindings.forActiveSession(t.sessionIdPrefix, dashboardTmuxName, t.workerLaunchId);
      if (entry && entry.agent === 'claude') conversationIds.add(entry.conversationId);
    }
  }
  const files = await findJsonlFiles(PROJECTS_BASE);
  const enriched = new Map(); // sessionIdPrefix → metadata
  const newest = new Map();   // 对话 ID → 已收进 byConversation 的那份的 mtime
  for (const file of files) {
    const conversationId = path.basename(file, '.jsonl');
    const prefix = conversationId.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 48);
    const active = activeIds.has(prefix);
    if (!active && !conversationIds.has(conversationId)) continue;
    try {
      const stat = await fs.promises.stat(file);
      if (!(newest.get(conversationId) >= stat.mtimeMs)) {
        newest.set(conversationId, stat.mtimeMs);
        transcripts.byConversation.set(conversationId, file);
      }
      if (!active) continue;
      const head = await readHead(file, 4096);
      for (const line of head.split('\n')) {
        if (!line.trim()) continue;
        try {
          const d = JSON.parse(line);
          if (d.sessionId === conversationId && d.cwd) {
            if (!enriched.has(prefix)) {
              enriched.set(prefix, { sessionId: d.sessionId, cwd: d.cwd, mtime: stat.mtimeMs, file });
            }
            break;
          }
        } catch {}
      }
    } catch {}
  }

  // 3. 合并：Claude session 优先用 .jsonl 元数据，其余工具直接用 zmx 元数据
  for (const t of terminalSessions) {
    const meta = enriched.get(t.sessionIdPrefix);
    if (meta) transcripts.bySession.set(meta.sessionId, meta.file);
  }
  return { sessions: mergeActiveSessionMetadata(terminalSessions, enriched), transcripts };
}

async function readHead(file, bytes) {
  const handle = await fs.promises.open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(bytes), 0, bytes, 0);
    return buffer.toString('utf-8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function scanActiveSessions() {
  return (await scanActiveSessionsWithTranscripts(null, await terminal.listSessions())).sessions;
}

function listDir(dirPath) {
  const all = fs.readdirSync(dirPath, { withFileTypes: true }).filter(e => !e.name.startsWith('.'));
  const dirs = all.filter(e => e.isDirectory())
    .map(e => ({ name: e.name, path: path.join(dirPath, e.name), type: 'dir' }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const files = all.filter(e => e.isFile())
    .map(e => ({ name: e.name, path: path.join(dirPath, e.name), type: 'file' }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return [...dirs, ...files];
}

// ── WsClient ─────────────────────────────────────────────────

const ACTIVE_POLL_INTERVAL = 60_000; // 60s 全量扫描 zmx 会话和对话记录，捕获新会话/cwd 变化
const STATUS_POLL_INTERVAL = 2_500;  // 2.5s 轻量状态轮询，只刷新红绿灯 isRunning（子进程都是异步的，不卡事件循环）
const HOOK_RUNNING_TTL_MS = 10 * 60_000;  // 未关联 zmx 会话的 running 状态最长保活 10min（没有活跃度可查）
const HOOK_SILENCE_LIMIT_MS = 15_000;     // 工作中的 agent 持续刷新动画（实测最大静默 1s），静默这么久说明已被打断或崩溃
const WS_PING_INTERVAL    = 30_000; // 30s 发一次应用层 ping
// 负载上报（docs/machine-load-and-migration.md 4.1 节）：15 秒采一次、变化才发、至少 60 秒一次；agent CLI 版本启动时与每小时探测
const STATS_INTERVAL       = 15_000;
const STATS_HEARTBEAT      = 60_000;
const AGENT_VERSION_REFRESH = 3_600_000;
const WS_HANDSHAKE_TIMEOUT = 15_000; // relay 接了连接却不应答（进程卡住、网络断在半路）：等这么久就当没连上，换下一台
const WS_PONG_TIMEOUT     = 15_000; // 15s 内没收到 pong 就断开重连

// 灯的状态纯函数。只有 agent 的 hook 能点亮黄灯：dashboard attach 会触发整屏重绘，
// 所以输出活跃度不能用来点亮，只能用来发现「早就不动了」（见 _expireSilentHooks）。
//   - hookState === 'running' → true（黄灯，正在工作）
//   - 其他一切（done / 没装 hook / 还没上报）→ false（绿灯，空闲）
function resolveIsRunning(hookState) {
  return hookState === 'running';
}

// 投递门控要比灯更细的状态（设计 3.2 节）。灯只有两态，「干完了等输入」和「等权限确认」都是绿灯，
// 往等权限的窗格里粘贴会被当成对确认框的回答，所以 phase 要把它们分开：
//   running：UserPromptSubmit / 工具心跳
//   idle：   Stop / StopFailure / Interrupt（Claude 的由 _detectInterrupt 从对话记录认出来），或 Notification 的 idle_prompt
//   waiting：PermissionRequest，或 Notification 的 permission_prompt / elicitation_dialog
//   unknown：从没收到过 hook、SessionEnd（agent 退出了），或 running 被「窗格静默」熄灭（可能卡在某个界面，不当 idle）
// ask_user：hooks/status.js 把 AskUserQuestion / ExitPlanMode / request_user_input 的 PreToolUse 记成它
const WAITING_NOTIFICATIONS = new Set(['permission_prompt', 'elicitation_dialog', 'ask_user']);
function phaseForHook(state, hookEvent, notificationType) {
  if (state === 'running') return 'running';
  if (hookEvent === 'SessionEnd') return 'unknown';
  if (hookEvent === 'PermissionRequest') return 'waiting';
  if (hookEvent === 'PreToolUse') return WAITING_NOTIFICATIONS.has(notificationType) ? 'waiting' : 'idle';
  if (hookEvent === 'Notification') return WAITING_NOTIFICATIONS.has(notificationType) ? 'waiting' : 'idle';
  return 'idle';
}

/** 系统的错误号 → 浏览器按当前语言说的那句话 */
const FILE_ERRORS = { ENOENT: 'file_not_found', EPERM: 'access_denied', EACCES: 'access_denied' };

const SHELL_TOOLS = new Set(['shell', 'sh', 'zsh', 'bash', 'fish', 'dash', 'ksh']);
/** 会话里跑的是哪家 agent：hook 报过的为准；没有 hook 证据时只能认出 shell，其余算 unknown。 */
function resolveAgent(hook, tool) {
  if (hook) return hook.agent || tool || 'unknown';
  return SHELL_TOOLS.has(tool) ? 'shell' : 'unknown';
}

class WsClient {
  /**
   * @param {object} opts
   * @param {string} opts.url relay 的 WebSocket 地址
   * @param {string} opts.machineToken
   * @param {string} [opts.machineId] 不给就用本机的机器名
   * @param {string} [opts.defaultWorkDir]
   * @param {import('./pty-manager.js').PtyManager} opts.ptyManager
   * @param {object|null} [opts.agentBindings] 会话 ↔ agent 对话的台账（lib/agent-bindings.js）
   * @param {boolean} [opts.deferSessionReports] Wait for startup recovery before publishing the first session list.
   * @param {{ rejectUnauthorized: boolean, ca?: string[] }} [opts.tls] wss:// 的证书校验（lib/relay-http.mts 的 relayTlsOptions）；
   *   不给 = 按系统 CA 校验
   * @param {import('./hook-state-store.mts').HookStateStore|null} [opts.hookStates] 落盘的 hook 状态；不给就只存在内存里（测试）
   * @param {string|null} [opts.relayListFile] 多入口 relay 的地址表落盘的文件（lib/relay-list.mts）；不给就只连 url 这一台
   * @param {{ policy?, random?, now? }} [opts.reconnect] 重连退避的参数、随机源与时钟（lib/reconnect-backoff.mts；测试注入用）
   * @param {number} [opts.handshakeTimeout] 连上 TCP 后最多等 relay 应答握手多少毫秒（测试注入用）
   * @param {{ intervalMs?, heartbeatMs?, agentRefreshMs?, collector?, now? }} [opts.stats] 负载上报的周期与采集器（测试注入用；
   *   默认 15s / 60s / 1h，采集器默认 createMachineStatsCollector，磁盘路径 = defaultWorkDir、~ 与配置 stats.diskPaths）
   */
  constructor({ url, machineToken, machineId, defaultWorkDir, ptyManager, agentBindings = null, deferSessionReports = false, tls = { rejectUnauthorized: true }, reconnect = {}, handshakeTimeout = WS_HANDSHAKE_TIMEOUT, stats = {}, hookStates = null, relayListFile = null, quotaCrs = [], projectRoots = null }) {
    this._url = url;
    // 多入口 relay（docs/multi-relay.md 第 6 节）：集群告诉过的几台 relay 依次试，主在最前；这一轮没连上就换下一台
    this._relays = relayListFile ? new RelayList(relayListFile, url) : null;
    this._urlIndex = 0;
    this._helloListeners = [];
    this._opened = false;
    this._token = machineToken;
    this._tls = tls;
    this._config = null;      // 上一次读成功的配置（_readConfig）
    this._lastError = null;   // 这条连接最近一次 'error'：close 时据此判断是不是证书没过
    this._machineId = machineId || getMachineId();
    this._quota = new AccountQuotaCollector(this._machineId, quotaCrs);
    this._quotaSending = null;
    this._daemonInfo = daemonInfo();   // 第一次要问 git：在连接之前问好
    this._defaultWorkDir = defaultWorkDir || '';
    this._pty = ptyManager;
    this._ws = null;
    this._reconnectTimer = null;
    this._reconnectEnabled = true;
    this._backoff = createReconnectBackoff(reconnect);
    this._handshakeTimeout = handshakeTimeout;
    this._sessionSender = new SessionListSender();
    this._deferSessionReports = deferSessionReports;
    this._sessionRecovery = deferSessionReports ? Promise.withResolvers() : null;
    this._relaySessionDelta = false;
    this._lastFoldersHash = ''; // folders 的 diff 检测（周期轮询只在文件夹树变了时才发）
    this._lastEnrichedBase = []; // 上一轮全量扫描的会话基础列表（不含 isRunning），供状态轮询复用
    // 扫描要等子进程，等的时候会话可能改了名、停了，或者换了一条连接：这时 +1，更早开始的扫描作废重来（_sendActiveSessions）
    this._listEpoch = 0;
    this._listedEpoch = 0;     // _lastEnrichedBase 是哪一代的
    this._scanWanted = null;   // 还要扫一轮：{ watchScreens }
    this._listForced = false;  // 下一份清单不管变没变都要发
    this._scanning = null;     // 进行中的扫描；同时只有一个
    this._renaming = new Set();   // 进行中的改名
    this._zmxInventory = new terminal.zmx.SessionInventory();
    this._startingWorkers = new Map();
    this._lastSessionSignature = null; // 上一轮 zmx 会话集合签名，状态轮询用它检测新建或退出的会话
    this._statusPollInFlight = null;   // 进行中的那一轮状态轮询（异步 zmx list）
    this._statusPollEpoch = 0;         // 停轮询时 +1：断线前起的那一轮回来后丢掉
    // sessionId → 这个会话所在的 git 仓库 / 分支 / 工作树（lib/git-info.js 的输出）；全量扫描后异步算出来（_refreshGitInfo）
    this._sessionGit = new Map();
    this._projectDocs = new ProjectDocsLister();   // 文档清单：没变只回 unchanged，几个观众合并扫描
    this._gitRefreshSeq = 0;
    // sessionId → { state:'running'|'done', ts }。由 Claude Code hooks（status.js）经
    // daemon 转发后写入（updateHookState）。红绿灯计算时 hook 状态优先，PTY 活跃度兜底。
    // 给了 hookStates 就落盘、重启后读回（lib/hook-state-store.mts）：否则 daemon 一重启，空闲着的 agent 会话全变成
    // 「没收到过 hook」，发给它们的消息 / 派活一直排队到有人去那个会话里说话为止。
    this._hookStateStore = hookStates;
    this._hookStates = hookStates?.states ?? new Map();
    // sessionId → 最近一次有人从 dashboard 往这个会话打字的时刻。投递器据此避开人的草稿（10 秒窗口）
    this._humanInputAt = new Map();
    // 会话间消息（lib/messaging/index.js 的 attachMessaging 挂上来）；没挂时不声明能力、相关消息忽略
    this._messaging = null;
    // agent 对话迁移（lib/migration/index.js 的 attachMigration 挂上来）；没挂时不声明 migrate/2
    this._migration = null;
    // 直接浏览：按 relay 的 site_* 消息读项目里的文件、分块回传（lib/site-files.mts）；黑名单与上限每次现读配置
    this._site = siteFiles?.createSiteServer({ send: (m) => this._send(m), getAccess: () => loadConfig().fileAccess || {} }) || null;
    // 对话绑定台账（lib/agent-bindings.js）：daemon 传进来；没传时（单测）不记、active_sessions 不带 conversationId
    this._docSync = new docSync.DocSyncFiles(m => this._send(m), () => loadConfig().fileAccess);
    this._bindings = agentBindings;
    // 会话在 agent 里的名字（lib/agent-titles.mts）：每次拼会话行之前 refresh 一次，_conversationFields 取结果
    this._titles = agentBindings && new SessionTitles(agentBindings);
    // 会话实际在哪个项目目录里干活（lib/project-roots.mts）：按工具调用的目录数出来，随会话行报给 relay
    this._projectRoots = projectRoots;
    if (projectRoots) projectRoots.onChange = () => this._sendRunningStates();
    // 最近的会话改名（lib/session-renames.mts）：改名前触发、改名后才消费的 hook 事件按它换成新名
    this._renames = createSessionRenames();
    this._pingTimer = null;
    this._pongTimer = null;
    this._lastPong = 0;
    // 终端输出合批：协议不变（仍是 base64 的 pty_data），只是一条消息里装的字节多了，新旧 relay/前端都兼容
    // 终端直连（attachDirect 挂上来）：同一批输出也推给直连订阅了这个会话的浏览器
    this._direct = null;
    this._relayNode = null;
    // relay 说没人经它看的会话（relay_feed off）：输出只推给直连订阅，不再往 relay 发一份（docs/direct-terminal.md）
    this._relayFeedOff = new Set();
    this._ptyOut = createPtyOutputBatcher({
      send: (sessionId, data) => {
        if (!this._relayFeedOff.has(sessionId)) this._send({ type: 'pty_data', sessionId, data });
        this._direct?.output(sessionId, data);
      },
    });
    this._stats = {
      intervalMs: stats.intervalMs ?? STATS_INTERVAL,
      heartbeatMs: stats.heartbeatMs ?? STATS_HEARTBEAT,
      agentRefreshMs: stats.agentRefreshMs ?? AGENT_VERSION_REFRESH,
      now: stats.now || Date.now,
      collector: stats.collector || null, // 第一次连上时才建（不连 relay 的单测不跑任何采集子进程）
      timer: null,          // 15 秒周期（随连接起停：断线不采不发）
      agentTimer: null,     // 每小时刷新 agent 版本（随 WsClient 生命周期，重连不重复建）
      agentsReady: null,    // 第一次版本探测的 Promise：首份上报等它完成，免得开头缺 agents、紧接着又因版本表变化再发一次
      inFlight: false,
      lastSent: null,
      lastSentAt: 0,
    };
  }

  connect() {
    this._reconnectTimer = null;
    if (this._relays) {
      const list = this._relays.candidates();
      this._url = list[this._urlIndex % list.length];
    }
    this._opened = false;
    console.log(`[ws-client] 尝试连接到: ${this._url}`);
    const wsOptions = {
      headers: {
        'x-machine-token': this._token,
        'x-machine-id': this._machineId
      },
      handshakeTimeout: this._handshakeTimeout,
      ...this._tls,
    };
    this._lastError = null;

    // 如果是 Tailscale userspace-networking 模式，使用 SOCKS5 代理
    if (process.env.TAILSCALE_SOCKS5 && process.env.TAILSCALE_SOCKS5 !== 'disabled') {
      const { SocksProxyAgent } = require('socks-proxy-agent');
      const proxyUrl = process.env.TAILSCALE_SOCKS5;
      wsOptions.agent = new SocksProxyAgent(proxyUrl);
      console.log('[ws-client] 使用 SOCKS5 代理');
    }

    const ws = new WebSocket(this._url, wsOptions);
    this._ws = ws;

    ws.on('open', () => {
      console.log(`[ws-client] ✅ WebSocket 连接成功`);
      this._backoff.opened();
      this._opened = true;
      this._urlIndex = 0;
      this._relaySessionDelta = false;
      this._relayFeedOff.clear();   // 新连接上的 relay 不知道之前停过哪些，一律从照发开始
      ws.send(JSON.stringify({
        type: 'register', machineId: this._machineId, defaultWorkDir: this._defaultWorkDir || os.homedir(),
        // 旧 relay 不认这个字段，忽略即可；新 relay 据此判断这台机器能不能收消息（设计 5.4 节）、有没有负载数据（stats/1）
        // msg-push/1：认得回信的投递（relay 据此把回信粘回发送会话）
        capabilities: [...(this._messaging ? [MESSAGING_CAPABILITY, PUSH_CAPABILITY, 'spawn/3'] : []), STATS_CAPABILITY, SESSION_DELTA_CAPABILITY, SHOW_CAPABILITY, docSync.DOC_SYNC_FEATURE, 'local-docs/1', 'agent-skills/1', AGENT_MODEL_CAPABILITY, 'file-read-id/1', 'stop-result/1', 'quota/1', RELAY_FEED_CAPABILITY,
          ...(this._titles ? [TITLES_CAPABILITY] : []),
          ...(this._migration ? [this._migration.CAPABILITY] : []), ...(this._site ? [siteFiles.CAPABILITY] : []),
          ...(this._direct?.urls.length ? [DIRECT_CAPABILITY] : []), ...(this._relayNode ? [RELAY_NODE_CAPABILITY] : [])],
        // 终端直连的地址（浏览器能连上就不绕 relay，docs/direct-terminal.md）；旧 relay 不认，忽略
        ...(this._direct?.urls.length ? { direct: { urls: this._direct.urls } } : {}),
        // 旧 relay 不认，忽略；新 relay 存在机器表里，`hare upgrade` 据此确认新版本真的连上了
        daemon: this._daemonInfo,
        // 这台机器专有的启动选项（配置文件 launchOptions，每次连上时现读，改了配置重连即生效）
        launchOptions: this._launchOptions(),
      }));
      this._listEpoch += 1;   // 新连接上的第一份必须是完整清单
      if (!this._deferSessionReports) this._startSessionReports();
      this._startClientHeartbeat();
      this._startStatsReporter();
    });

    ws.on('message', (data) => this._handleMessage(data.toString()));

    // relay 发来的 WebSocket 协议层 ping → ws 库自动回 pong
    // 但我们也监听 pong 来更新 lastPong 时间戳（用于主动检测）
    ws.on('pong', () => { this._lastPong = Date.now(); });
    ws.on('ping', () => { this._lastPong = Date.now(); }); // relay ping 也算活跃

    ws.on('close', (code, reason) => {
      console.log(`[ws-client] ❌ WebSocket 连接关闭: code=${code}, reason=${reason}`);
      const tlsCode = relayHttp.tlsVerifyCode(this._lastError);
      if (tlsCode) {
        console.error(`[ws-client] ❌ ${relayHttp.describeTlsFailure(tlsCode, this._url)}，不会连上。二选一：\n${relayHttp.tlsFixes()}`);
      }
      // 还没发出去的终端输出已经没地方发了，丢弃（重连后浏览器重开终端会拿到整屏重绘）
      this._ptyOut.clear();
      this._messaging?.onDisconnected();
      this._migration?.onDisconnected();
      this._site?.closeAll();
      this._docSync.close();
      this._stopActiveSessionPoller();
      this._stopClientHeartbeat();
      this._stopStatsReporter();
      // 没连上就换下一台 relay（连上过又断了，下一次还是从主开始试）
      if (!this._opened) this._urlIndex++;
      if (this._reconnectEnabled) {
        const kind = classifyClose(code, { tlsFailed: !!tlsCode, errorMessage: this._lastError?.message || '' });
        const { delayMs, attempt } = this._backoff.closed(kind);
        console.log(`[ws-client] ${RECONNECT_REASON[kind]}，${(delayMs / 1000).toFixed(1)} 秒后重连（连续第 ${attempt + 1} 次）`);
        this._reconnectTimer = setTimeout(() => this.connect(), delayMs);
      }
    });

    ws.on('error', (err) => {
      this._lastError = err;
      console.error(`[ws-client] ❌ WebSocket 错误:`, err.message);
    });
  }

  enableSessionReports() {
    if (!this._deferSessionReports) return;
    this._deferSessionReports = false;
    if (this._ws?.readyState === WebSocket.OPEN) this._startSessionReports();
  }

  finishSessionRecovery() {
    this._sessionRecovery.resolve();
    this._sessionRecovery = null;
    this.enableSessionReports();
  }

  _startSessionReports() {
    this._sendActiveSessions();
    this._startActiveSessionPoller();
  }

  // 由 Claude Code hooks（status.js）经 daemon 转发后调用，更新某会话的 hook 状态。
  // state: 'running'（UserPromptSubmit）/ 'done'（Stop）。状态变化时立刻按内存里的会话列表
  // 重算红绿灯并下发（不必等 2.5s 状态轮询）。只是灯变了，不全量重扫：从前每次变灯都
  // 重扫 zmx + 读全部 jsonl 头（workbox 上 950 个文件、约 30ms 同步 IO）并连带重发 folders。
  // 列表里还没有的新会话由状态轮询的会话集合检测接住，那一轮全量扫描会带上这里登记的状态。
  //
  // extra 来自 hooks/status.js：hookEvent / notificationType 用来算 phase，pane 是 agent 所在窗格（%12），
  // agent 是哪家（claude / codex / opencode）。老版本 status.js 写的 evt 没有这些字段，phase 照样能算（按 state）。
  updateHookState(sessionId, state, tmuxSession, firedAt = Date.now(), extra = {}) {
    if (state !== 'running' && state !== 'done') return;
    const phase = phaseForHook(state, extra.hookEvent, extra.notificationType);
    // 列表里的 sessionId 可能是 agent 给的 UUID、手动会话的 zmx 名，或 dashboard 会话去掉
    // cc- 前缀后的名字（见 scanActiveSessions），三种都登记，哪个对得上用哪个。
    const keys = [sessionId, tmuxSession];
    if (tmuxSession?.startsWith('cc-')) keys.push(tmuxSession.slice(3));
    let changed = false;
    const instance = tmuxSession && this._hookStateStore ? this._hookInstance(tmuxSession, extra) : undefined;
    for (const key of keys) {
      if (!key) continue;
      const prev = this._hookStates.get(key);
      if (prev && firedAt < prev.ts) continue;   // hook 是异步的，迟到的旧事件不能盖掉新状态
      const agent = extra.hookEvent === 'SessionEnd' ? 'shell' : (extra.agent || prev?.agent);
      // The relay can replay the last stop/wait after reconnect. Running heartbeats
      // already have a list field and must not turn every tool call into a list update.
      const statusHook = state === 'done' && extra.hookEvent
        ? { hookEvent: extra.hookEvent, notificationType: extra.notificationType, timestamp: firedAt }
        : undefined;
      this._hookStates.set(key, {
        state, phase, ts: firedAt, statusHook, tmux: tmuxSession || prev?.tmux,
        pane: extra.pane || prev?.pane, agent, transcript: extra.transcript || prev?.transcript, instance,
      });
      if (!prev || prev.state !== state || prev.phase !== phase || prev.agent !== agent
        || prev.statusHook?.timestamp !== statusHook?.timestamp) changed = true;
    }
    this._hookStateStore?.schedule();
    if (changed) this._sendRunningStates();
  }

  /**
   * 这条事件来自哪个会话实例（daemon 重启后据此认出同名的新会话）：hook 自己查过，写在事件里。
   * 不是 hook 来的事件（从对话记录里认出的打断）沿用同一个窗格上次的。
   */
  _hookInstance(name, { pane, session }) {
    if (session) return this._hookStateStore.instanceOf(session);
    const prev = this._hookStates.get(name);
    return prev?.pane === pane ? prev.instance : undefined;
  }

  _renameHookState(oldName, newName) {
    if (oldName === newName) return;
    const oldState = this._hookStates.get(oldName);
    if (!oldState) return;
    for (const [key, state] of this._hookStates) {
      if (state.tmux !== oldName) continue;
      if (key === oldName || key === tmuxNameToSessionId(oldName)) this._hookStates.delete(key);
      state.tmux = newName;
    }
    this._hookStates.set(newName, oldState);
    this._hookStates.set(tmuxNameToSessionId(newName), oldState);
    this._hookStateStore?.schedule();
  }

  _computeIsRunning(sessionId, now = Date.now()) {
    const hook = this._hookStates.get(sessionId);
    let hookState = hook?.state;
    if (hookState === 'running' && !hook.tmux && now - hook.ts > HOOK_RUNNING_TTL_MS) {
      hookState = undefined;
    }
    return resolveIsRunning(hookState);
  }

  /** 投递门控与读输出用的会话状态（phase / agent 所在窗格 / 哪家 agent）；从没收到过 hook 时 null。 */
  hookInfo(sessionId, now = Date.now()) {
    const hook = this._hookStates.get(sessionId);
    if (!hook) return null;
    // 不在 zmx 里的 running 没有活跃度可查，保活超时后同灯一样作废
    const stale = hook.state === 'running' && !hook.tmux && now - hook.ts > HOOK_RUNNING_TTL_MS;
    return { phase: stale ? 'unknown' : (hook.phase || 'unknown'), pane: hook.pane || null, agent: hook.agent || null };
  }

  humanInputAt(sessionId, real) {
    // 很长的粘贴慢慢送，送到最后一段才算写完。标签关了、会话改了名也还在送，所以按 zmx 里的名字查
    return Math.max(this._humanInputAt.get(sessionId) || 0, real ? SessionInput.pacedAt(real) : 0);
  }

  /**
   * daemon 消费 hook 事件时最先调用：事件是在某次改名之前触发的（报的还是旧名），把 tmuxSession 换成现在的名字，
   * 后面的红绿灯、绑定台账、消息投递、转给浏览器的 hook_event 才都落在改名后的会话上。
   */
  currentHookSession(evt) {
    if (evt?.tmuxSession) evt.tmuxSession = this._renames.current(evt.tmuxSession, Number(evt.timestamp));
    return evt;
  }

  /** daemon 消费 hook 事件时记下 zmx 会话中的对话，变更时重新发送带 conversationId 的列表。 */
  recordAgentBinding(evt) {
    if (this._bindings?.recordHookEvent(evt)) this._sendRunningStates();
    if (evt.hookEvent === 'PreToolUse' && evt.sessionId && evt.cwd) void this._projectRoots?.add(evt.sessionId, evt.cwd);
  }

  /** daemon 消费 hook 事件时调用（先 updateHookState 再调这里）：投递器据此投递 / 采集自动回复。 */
  onHookEvent(evt) {
    this._messaging?.onHookEvent(evt);
    this._migration?.onHookEvent(evt);   // 迁移目标机的验证：等新会话里同一对话答完迁移说明
  }

  attachMessaging(hub) {
    this._messaging = hub;
  }

  attachMigration(hub) {
    this._migration = hub;
  }

  /** 终端直连服务（lib/direct-terminal.mts）：连 relay 之前挂上，register 里才会报它的地址。 */
  attachDirect(server) {
    this._direct = server;
  }

  /** 可接任的开发机（lib/relay-node.mts）：挂上后 register 声明 relay-node/1，relay 才会发自检 / 加入 / 退出。 */
  attachRelayNode(node) {
    this._relayNode = node;
  }

  /** 每收到一次 relay_hello（每次连上 relay）就回调一次（开发机自带的 Dashboard 入口据此判断本机是不是 relay 节点）。 */
  onRelayHello(cb) {
    this._helloListeners.push(cb);
  }

  /** 此刻连着（或正在连）的 relay 地址（ws(s)://…）。 */
  get relayUrl() {
    return this._url;
  }

  /** 依次会去连的 relay 地址：集群告诉过的几台（主在前）加配置里那台。 */
  relayCandidates() {
    return this._relays ? this._relays.candidates() : [this._url];
  }

  /** 有人在 dashboard 里打字（经 relay 或直连）：写进会话，并让投递器 10 秒内不往这个会话粘贴（避免和人的草稿拼成一条）。 */
  writeHumanInput(sessionId, base64) {
    this._pty.write(sessionId, Buffer.from(base64, 'base64').toString());
    this._humanInputAt.set(sessionId, Date.now());
    this._messaging?.onHumanInput(sessionId);
  }

  get machineId() {
    return this._machineId;
  }

  isConnected() {
    return !!this._ws && this._ws.readyState === WebSocket.OPEN;
  }

  /** 把 hook 事件转给 relay（通知、浏览器里的小人与提示音）。本轮的回答不在其中。 */
  forwardHookEvent({ hookEvent, hookState, sessionId, tmuxSession, cwd, notificationType, timestamp }) {
    this._send({ type: 'hook_event', hookEvent, hookState, sessionId, tmuxSession, cwd, notificationType, timestamp });
  }

  // 还没空闲的 Claude 会话：对话记录的末尾是打断，就补上 Claude 没发的那个 Interrupt，走和 Codex 一样的路。
  // 读文件期间来了新的 hook 时 _hookStates 里已经换成新对象，这次的结论作废。
  async _detectInterrupt(hook) {
    const timestamp = await lastInterrupt(hook);
    if (timestamp === null || timestamp < hook.ts || this._hookStates.get(hook.tmux) !== hook) return;
    const evt = {
      hookEvent: 'Interrupt', hookState: 'done', sessionId: path.basename(hook.transcript, '.jsonl'), tmuxSession: hook.tmux, timestamp,
    };
    this.updateHookState(evt.sessionId, evt.hookState, evt.tmuxSession, timestamp, { hookEvent: evt.hookEvent, pane: hook.pane });
    this.onHookEvent(evt);
    this.forwardHookEvent(evt);
  }

  _detectInterrupts() {
    for (const [name, hook] of this._hookStates) {
      if (name !== hook.tmux || hook.agent !== 'claude' || hook.phase === 'idle' || !hook.transcript) continue;
      this._detectInterrupt(hook).catch(err => console.error(`[ws-client] 读不了 ${hook.transcript}:`, err.message));
    }
  }

  // Esc 打断或进程崩溃时可能收不到结束事件。工作中的 agent 一直在刷新动画，窗格静默就说明已经停了。
  // 转成 done 后不会因后续输出（如 attach 重绘）复亮，只有下一条 hook 才能重新点亮。
  // entries 是这一轮状态轮询的会话清单。取屏幕是异步的：等的时候来了新的 hook（_hookStates 换成新对象）、会话改了名、
  // 或者断线了，那一条的结论作废，下一轮再看。
  async _expireSilentHooks(entries, now = Date.now()) {
    const running = [...this._hookStates].filter(([, h]) => h.state === 'running' && h.tmux)
      .map(([key, hook]) => ({ key, hook, name: hook.tmux }));
    if (running.length === 0) return;
    const epoch = this._statusPollEpoch;
    const activity = await terminal.zmx.activity(entries, running.map(r => r.name));
    if (epoch !== this._statusPollEpoch) return;
    for (const { key, hook, name } of running) {
      if (this._hookStates.get(key) !== hook || hook.tmux !== name) continue;
      const lastSignal = Math.max(hook.ts, activity.get(name) ?? 0);
      if (now - lastSignal > HOOK_SILENCE_LIMIT_MS) { hook.state = 'done'; hook.phase = 'unknown'; }
    }
  }

  // 扫描运行中会话，并合并 dashboard 分组归属（folderId）+ 红绿灯状态（isRunning）。
  // isRunning：true=运行中（红灯）/ false=空闲（绿灯）。每个会话都有该字段，都显示灯。
  // 等子进程的时候会话改了名、停了或者换了连接：扫到的已经不作数，返回 null。
  async _enrichedActiveSessions({ watchScreens = false } = {}) {
    // 改名改到一半时扫到的可能是新名字，要排在 session_renamed 后面
    while (this._renaming.size) await Promise.allSettled(this._renaming);
    const epoch = this._listEpoch;
    const { sessions: terminalSessions, alive } = terminal.zmxActive()
      ? await this._zmxInventory.scan({ watchScreens }) : { sessions: [], alive: null };
    const scan = await scanActiveSessionsWithTranscripts(this._bindings, terminalSessions);
    const bootId = await terminal.currentBootId();
    this._titles?.setTerminals(terminalSessions);
    await this._titles?.look();
    if (epoch !== this._listEpoch) return null;

    // Polls and browser scans can run while a new pane still has the zmx server's cwd.
    const sessions = scan.sessions.filter(s => !this._startingWorkers.has(s.sessionId));
    // zmx 会话的台账对账（agent-bindings.js 的 reconcileZmx）：会话不在了先标记、隔一阵再看仍不在才摘，
    // 关机途中先退出的 zmx 会话留给开机后的恢复（docs/terminal-backends.md「重启恢复」）
    if (alive) this._bindings?.reconcileZmx(alive, { bootId });
    const assignments = sessionMeta.getAssignments();
    const now = Date.now();
    const enriched = sessions.map(s => {
      const base = { ...s, folderId: assignments[s.sessionId] || null };
      base.isRunning = this._computeIsRunning(s.sessionId, now);
      Object.assign(base, this._messagingFields(s, now), this._conversationFields(s), this._gitFields(s));
      return base;
    });
    // 缓存基础会话列表（不含 isRunning），供轻量状态轮询复用，避免高频重扫 zmx/jsonl
    this._lastEnrichedBase = sessions.map(s => ({ ...s, folderId: assignments[s.sessionId] || null }));
    this._listedEpoch = epoch;
    this._refreshGitInfo(sessions, scan.transcripts);
    return enriched;
  }

  // 会话所在的 git 仓库 / 分支 / 链接工作树（docs/git-worktree-display.md）。只读上一次全量扫描存下的结果，
  // 绝不在这里读文件或起 git（2.5 秒的状态轮询也走这里）；不在 git 工作区里、或结果还没出来时不加字段。
  _gitFields(s) {
    const git = this._sessionGit.get(s.sessionId);
    return git ? { git } : {};
  }

  // 这个会话的 claude 对话记录：对话台账（hook 报上来的「这个 zmx 会话在跑哪个对话」）优先 —— 手动起名的会话只有它能对上；
  // 台账里没有的，用按 zmx 名配上的那份。台账说里面跑的不是 claude 时没有记录可读。
  _transcriptFor(s, transcripts) {
    const entry = this._bindings?.forActiveSession(s.sessionId, dashboardTmuxName, s.workerLaunchId);
    if (entry && entry.agent !== 'claude') return undefined;
    return (entry && transcripts.byConversation.get(entry.conversationId)) || transcripts.bySession.get(s.sessionId);
  }

  // 全量扫描之后异步算出每个会话的 git 信息，有变化时按内存里的列表重发一次 active_sessions ——
  // 新会话的标记因此在第一次扫描后几十毫秒内补上，不用等下一轮。算出来之前沿用上一轮的结果，标记不闪没。
  //   claude：对话记录尾部出现过的 cwd 从新到旧一个个问 git，取最近一个落在 git 工作区里的（会话是在主目录启动、
  //     再 cd 进项目 / 进工作树干活的；临时 cd 到非仓库目录不让标记消失）；尾部一个仓库目录都没有才看启动目录。
  //   其余（codex 等）：没有逐条的 cwd，只有窗格当前目录（agent 进程自己的 cwd）。
  // 记录文件没变不重读，git 结果有缓存，所以平时一轮下来只有几次 stat。
  _refreshGitInfo(sessions, transcripts) {
    const seq = ++this._gitRefreshSeq;
    Promise.all(sessions.map(async (s) => {
      const file = this._transcriptFor(s, transcripts);
      const recent = file ? await recentCwds(file) : [];
      return [s.sessionId, await firstGitInfo([...recent, s.cwd])];
    })).then((pairs) => {
      if (seq !== this._gitRefreshSeq) return;   // 这期间又扫了一轮，以后面那轮为准
      const next = new Map(pairs.filter(([, git]) => git));
      const changed = next.size !== this._sessionGit.size || pairs.some(([id, git]) => git && this._sessionGit.get(id) !== git);
      this._sessionGit = next;
      if (changed) this._sendRunningStates();
    }).catch(err => console.error('[ws-client] git 信息刷新失败:', err.message));
  }

  // active_sessions 里给会话间消息用的两个字段（设计 3.2 节）：phase 供 ls 过滤与 relay 判断，
  // agent 让 relay 对 shell 会话直接回 undeliverable(not_agent)。旧前端不认识，忽略即可。
  _messagingFields(s, now) {
    const hook = this.hookInfo(s.sessionId, now);
    const statusHook = this._hookStates.get(s.sessionId)?.statusHook;
    return { phase: hook?.phase || 'unknown', agent: resolveAgent(hook, s.tool), ...(statusHook ? { statusHook } : {}) };
  }

  // 这个会话里 agent 正在跑的对话 ID（崩溃后 `hare agents restore` 靠它接回）和它在 agent 里的名字。没有绑定时不加字段。
  _conversationFields(s) {
    const entry = this._bindings?.forActiveSession(s.sessionId, dashboardTmuxName, s.workerLaunchId);
    if (!entry) return {};
    const roots = this._projectRoots?.of(entry.conversationId) ?? [];
    return { conversationId: entry.conversationId, ...this._titles.fields(s), ...(roots.length ? { roots } : {}) };
  }

  // 全量重扫一轮 active_sessions（含 folderId）+ folders（文件夹树，含空文件夹）并下发。
  //   force=true（默认）：连上 relay、浏览器要列表（scan_active）、改名/分组操作之后 ——
  //     relay 不缓存 folders，新来的浏览器只能靠这一发拿到，必须无条件发。
  //   force=false：周期轮询与会话集合变化，各自只在内容变了时才发。从前 folders 跟着每一轮
  //     都发，文件夹几乎从不变，workbox 一天白发上千条。
  // 两条消息顺序固定：relay 靠先到的 active_sessions 给存量文件夹补登归属。
  // 同时只扫一轮：扫着的时候又有人要，等它完了再扫一轮，几次要求并成一次。没扫成时 force 留给下一轮。
  // 返回的 Promise 在扫完之后完成，不会失败：出错只记日志。
  _sendActiveSessions({ force = true, watchScreens = false } = {}) {
    if (this._deferSessionReports) return Promise.resolve();
    this._listForced ||= force;
    this._scanWanted = { watchScreens: watchScreens || !!this._scanWanted?.watchScreens };
    this._scanning ??= this._scanWhileWanted();
    return this._scanning;
  }

  async _scanWhileWanted() {
    await null;   // 让调用方先记下 _scanning
    while (this._scanWanted) {
      const wanted = this._scanWanted;
      this._scanWanted = null;
      try {
        const enriched = await this._enrichedActiveSessions(wanted);
        if (enriched) this._reportList(enriched);
        else this._scanWanted ??= wanted;
      } catch (error) {
        console.error('[ws-client] Cannot report active sessions:', error.message);
        this._lastSessionSignature = null;   // 下一次状态轮询再扫
      }
    }
    this._scanning = null;
  }

  _reportList(enriched) {
    const force = this._listForced;
    this._listForced = false;
    this._reportActive(enriched, force);
    const folders = sessionMeta.listFolders();
    const foldersHash = JSON.stringify(folders);
    if (force || foldersHash !== this._lastFoldersHash) {
      this._lastFoldersHash = foldersHash;
      this._send({ type: 'folders', folders });
    }
  }

  // 任何一条消息处理失败都只回一条 pty_error，绝不让异常冒出 ws 回调把 daemon 带走
  // （node-pty spawn 失败、zmx/文件操作抛错都走这里）。
  async _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    try {
      if (Object.hasOwn(docSync.DOC_SYNC_FIELDS, msg.type)) { this._docSync.handle(msg); return; }
      assertMessageFields(msg);
      // A competing restore can enable reports while it still owns the restore lock.
      const recovery = this._sessionRecovery;   // 下面等 zmx 的时候恢复可能就完了
      if (recovery && (msg.type === 'launch_worker' || msg.type === 'pty_open')) {
        if (msg.type === 'pty_open' && (await this._openTerminal(msg, true) || msg.attachOnly)) return;
        const launch = msg.type === 'pty_open' && msg.create && Number.isInteger(msg.browserId);
        const receipt = { type: 'terminal_launch_wait', sessionId: msg.sessionId, browserId: msg.browserId };
        if (launch) this._send({ ...receipt, waiting: true });
        await recovery.promise;
        if (launch) this._send({ ...receipt, waiting: false });
      }
      if (msg.type === 'show_resolve') {
        const item = await resolveShowTarget(msg, loadConfig().fileAccess);
        this._send({ type: 'show_resolved', requestId: msg.requestId, item });
        return;
      }
      if (msg.type === 'launch_worker') { await this._launchWorker(msg); return; }
      await this._dispatch(msg);
    } catch (error) {
      console.error(`[ws-client] ${msg.type} failed:`, error.message);
      if (msg.type === 'show_resolve') {
        this._send({ type: 'show_resolved', requestId: msg.requestId, ...errorFields(error) });
        return;
      }
      if (msg.type === 'list_agent_skills') {
        this._send({ type: 'agent_skills', requestId: msg.requestId, sessionId: msg.sessionId, ...errorFields(error) });
        return;
      }
      if (msg.type === 'read_agent_model') {
        this._send({ type: 'agent_model', requestId: msg.requestId, sessionId: msg.sessionId, ...errorFields(error) });
        return;
      }
      if (msg.type === 'msg_deliver' && isStr(msg.messageId)) {
        this._send({ type: 'msg_undeliverable', messageId: msg.messageId, sessionId: msg.sessionId, reason: 'delivery_failed' });
        return;
      }
      this._send({
        type: 'pty_error',
        browserId: msg.browserId,
        ...(isStr(msg.requestId) && { requestId: msg.requestId }),
        ...(msg.type === 'launch_worker' && launchId(msg.launchId) && { launchId: msg.launchId }),
        action: ERROR_ACTIONS[msg.type] || msg.type,
        sessionId: isStr(msg.sessionId) ? msg.sessionId : undefined,
        ...errorFields(error),
      });
    }
  }

  /**
   * 连上 relay 时现读配置文件。用户手改到一半、少个括号时读不出来：沿用上一次读到的，
   * 这里抛错会从 ws 的 open 回调冒出去，带走整个 daemon。
   */
  _readConfig() {
    try {
      this._config = loadConfig();
    } catch (e) {
      console.error(`[ws-client] 配置文件读不出来，先沿用上一次的（hare doctor 会指出哪里坏了）: ${e.message}`);
      this._config ??= defaultConfig();
    }
    return this._config;
  }

  /** 配置里的启动选项；不合法的项不上报，在日志里写明哪一项、为什么。 */
  _launchOptions() {
    const { options, rejected } = parseLaunchOptions(this._readConfig().launchOptions);
    for (const why of rejected) console.warn(`[ws-client] 配置 launchOptions ${why}，没有上报`);
    return options;
  }

  async _launchWorker(msg) {
    const conflict = () => new DaemonError('name_conflict', `会话名已被占用: ${msg.sessionId}`, { name: msg.sessionId });
    const name = 'cc-' + msg.sessionId;
    const target = terminal.zmx.findBySessionId(msg.sessionId, await this.sessionEntries({ requireAll: true }));
    const starting = this._startingWorkers.get(msg.sessionId);
    if (starting === msg.launchId) return;
    if (starting) throw conflict();
    if (target) {
      if (target.workerLaunchId !== msg.launchId) throw conflict();
    } else {
      if (this._bindings && (this._bindings.get(name) || this._bindings.get(msg.sessionId))) throw conflict();
      this._startingWorkers.set(msg.sessionId, msg.launchId);
      try {
        const argv = require('./terminal/codex-launch.mts').paneLocalCommand([msg.agent]);
        if (msg.agent === 'opencode') argv.push('--prompt');
        // 正文经环境变量进去：`zmx list` 原样打印会话的启动命令，里面的换行会被读成另一个会话
        const started = await terminal.createShellSession(name, {
          cwd: msg.cwd, tool: msg.agent, workerLaunchId: msg.launchId,
          argv: ['/bin/sh', '-c', 'first=$HARE_FIRST_PROMPT; unset HARE_FIRST_PROMPT; exec "$@" "$first"', 'hare-first', ...argv],
          env: { ...getCleanEnv(), HARE_FIRST_PROMPT: this._messaging.firstPrompt(msg.sessionId, msg.agent, msg.first) },
        });
        if (!started.ok) {
          if (terminal.zmx.findBySessionId(msg.sessionId, await this.sessionEntries({ requireAll: true }))) throw conflict();
          throw new DaemonError('spawn_failed', started.error, { detail: started.error });
        }
        this._hookStates.delete(msg.sessionId);
        this._hookStates.delete(name);
      } finally {
        this._startingWorkers.delete(msg.sessionId);
      }
      this._listEpoch += 1;
    }
    this._send({ type: 'worker_launched', sessionId: msg.sessionId, launchId: msg.launchId });
    this._sendActiveSessions();
  }

  async _openTerminal(msg, attachOnly) {
    const opened = await this._pty.create(msg.sessionId, {
      cols: msg.cols, rows: msg.rows, attachOnly, command: msg.command, cwd: msg.cwd,
      onData: (data) => this._ptyOut.push(msg.sessionId, data),
      onExit: () => this._ptyOut.end(msg.sessionId),
    });
    if (opened?.isNew) this._sendActiveSessions({ force: false });
    return opened !== null;
  }

  async _dispatch(msg) {
    if (msg.type === 'account_quota_refresh') return this._reportQuota(this._ws);
    if (msg.type === 'relay_hello') {
      this._relaySessionDelta = Array.isArray(msg.capabilities) && msg.capabilities.includes(SESSION_DELTA_CAPABILITY);
      this._relays?.learn(msg.cluster);
      for (const cb of this._helloListeners) cb(msg);
    }
    if (msg.type === 'inspect_worker') {
      // relay 据此判断要不要放弃这个 worker：有会话探测不到时不能说「不在」（requireAll）。
      // 正在建的时候不去列会话：要等它建完才列得出来
      const starting = () => !!msg.launchId && this._startingWorkers.get(msg.sessionId) === msg.launchId;
      const target = starting() ? undefined : terminal.zmx.findBySessionId(msg.sessionId, await this.sessionEntries({ requireAll: true }));
      const inFlight = starting();
      const exists = msg.launchId ? inFlight || target?.workerLaunchId === msg.launchId : !!target;
      this._send({ type: 'worker_presence', sessionId: msg.sessionId, launchId: msg.launchId, exists, ...(inFlight && { starting: true }) });
    } else if (msg.type === 'pty_open') {
      await this._openTerminal(msg, msg.attachOnly);
    } else if (msg.type === 'pty_input') {
      this.writeHumanInput(msg.sessionId, msg.data);
    } else if (msg.type === 'direct_key') {
      this._direct?.setKey(msg.key, msg.instance);
    } else if (msg.type === 'direct_close') {
      this._direct?.close(msg.subId, msg.code || undefined);
    } else if (msg.type === 'relay_feed') {
      if (msg.on) this._relayFeedOff.delete(msg.sessionId);
      else this._relayFeedOff.add(msg.sessionId);
    } else if (msg.type === 'relay_node_prepare') {
      await this._relayNode?.prepare();
    } else if (msg.type === 'relay_node_join') {
      await this._relayNode?.join(msg.config);
    } else if (msg.type === 'relay_node_leave') {
      await this._relayNode?.leave();
    } else if (this._migration?.RELAY_TYPES.has(msg.type)) {
      this._migration.handleRelayMessage(msg);
    } else if (this._messaging?.RELAY_TYPES.has(msg.type)) {
      this._messaging.handleRelayMessage(msg);
    } else if (this._site && siteFiles.RELAY_TYPES.has(msg.type)) {
      this._site.handle(msg);
    } else if (msg.type === 'pty_resize') {
      await this._pty.resize(msg.sessionId, msg.cols, msg.rows);
    } else if (msg.type === 'pty_close') {
      // 断开浏览器连接，但保留 zmx session（claude 继续跑）
      await this._pty.destroy(msg.sessionId);
    } else if (msg.type === 'pty_kill') {
      let name;
      try {
        name = await this._pty.stopSession(msg.sessionId);
      } catch (error) {
        throw new DaemonError('stop_failed', error.message, { detail: error.message });
      }
      this._listEpoch += 1;
      const receipt = { sessionId: msg.sessionId, requestId: msg.requestId, browserId: msg.browserId };
      this._send({ type: 'pty_killed', ...receipt });
      try {
        this._bindings?.removeSession(name);
      } catch (error) {
        this._send({ type: 'pty_error', action: 'stop_terminal', ...receipt,
          code: 'stop_cleanup_failed', error: error.message, params: { detail: error.message } });
      }
      this._sendActiveSessions();
    } else if (msg.type === 'scan_active') {
      this._sendActiveSessions();
    } else if (msg.type === 'list_dir') {
      this._listDir(msg.path, msg.requestId);
    } else if (msg.type === 'list_agent_skills') {
      void this._listAgentSkills(msg);
    } else if (msg.type === 'read_agent_model') {
      void this._readAgentModel(msg);
    } else if (msg.type === 'local_doc_check') {
      try {
        this._send({ type: 'local_doc_checked', requestId: msg.requestId, ...require('./local-document.mts').validateLocalDocument(msg.path, loadConfig().fileAccess) });
      } catch (error) { this._send({ type: 'local_doc_checked', requestId: msg.requestId, ...errorFields(error) }); }
    } else if (msg.type === 'read_file') {
      this._readFile(msg.path, msg.knownMtime, msg.requestId, msg.includeProjectRoot);
    } else if (msg.type === 'list_project_docs') {
      this._listProjectDocs(msg);
    } else if (msg.type === 'read_project_asset') {
      this._readProjectAsset(msg);
    } else if (msg.type === 'upload_file') {
      this._saveUpload(msg);
    } else if (msg.type === 'rename_session') {
      await this._renameSession(msg);
    } else if (msg.type === 'set_title_source') {
      await this._chooseTitle(msg);
    } else if (msg.type === 'move_session') {
      sessionMeta.assignSession(msg.sessionId, msg.folderId || null);
      this._sendActiveSessions();
    } else if (msg.type === 'create_folder') {
      // folderId 由 relay 下发：归属台账在服务端，id 必须两边一致
      sessionMeta.createFolder(msg.name, msg.parentId || null, msg.folderId || null);
      this._sendActiveSessions();
    } else if (msg.type === 'rename_folder') {
      sessionMeta.renameFolder(msg.folderId, msg.newName);
      this._sendActiveSessions();
    } else if (msg.type === 'delete_folder') {
      sessionMeta.deleteFolder(msg.folderId);
      this._sendActiveSessions();
    } else if (msg.type === 'move_folder') {
      sessionMeta.moveFolder(msg.folderId, msg.parentId || null);
      this._sendActiveSessions();
    }
  }

  /** 正在改名：已经告诉了 zmx，自己的记录还没迁过去。 */
  get renaming() {
    return this._renaming.size > 0;
  }

  /** 现在的会话清单，避开改名改到一半的时候：那时按旧名字已经找不到会话了，其实它还在。 */
  async sessionEntries(opts) {
    for (;;) {
      while (this.renaming) await Promise.allSettled(this._renaming);
      const entries = await terminal.sessionEntries(opts);
      if (!this.renaming) return entries;
    }
  }

  /** 真改 zmx 会话名；成功后迁移分组归属（sessionId 会变成新名）。 */
  async _renameSession(msg) {
    if (sanitizeTmuxName(msg.newName) === msg.sessionId) { await this._keepHareName(msg.sessionId); return; }
    await this._titles?.look();
    this._listEpoch += 1;
    const renaming = this._pty.renameSession(msg.sessionId, msg.newName).then(result => this._followRename(msg, result));
    this._renaming.add(renaming);
    try {
      await renaming;
    } finally {
      this._renaming.delete(renaming);
      this._sendActiveSessions();
    }
  }

  /**
   * 改成了现在的名字：名字没变，但这一行可能正显示会话里的名字，记下「以 Hare 的为准」。不能走真改名：cc- 会话的 zmx 名会被改掉。
   * 与 _chooseTitle 按先后做：后到的那个算数。
   */
  async _keepHareName(sessionId) {
    await changeSession([sessionId], async () => {
      await this._titles?.look();
      this._titles?.renamedInHare(terminal.locate(sessionId, await terminal.sessionEntries()).name);
    });
    this._sendRunningStates();
  }

  async _chooseTitle({ sessionId, source }) {
    await changeSession([sessionId], async () => {
      await this._titles?.look();
      const session = this._lastEnrichedBase.find(s => s.sessionId === sessionId);
      if (session) this._titles?.choose(session, source);
    });
    this._sendRunningStates();
  }

  /** zmx 改完了：记在旧名字下的东西迁到新名字下，再告诉 relay。这一段不能等别的，否则中间来的事件会落在旧名字上。 */
  _followRename(msg, result) {
    if (!result.ok) {
      this._send({ type: 'rename_error', sessionId: msg.sessionId, error: result.error, ...(result.code ? { code: result.code } : {}), ...(result.params ? { params: result.params } : {}) });
      return;
    }
    this._renames.record(result.oldName, result.newName);
    this._renameHookState(result.oldName, result.newName);
    this._bindings?.rename(result.oldName, result.newName);
    if (this._humanInputAt.has(msg.sessionId)) {
      this._humanInputAt.set(result.newName, this._humanInputAt.get(msg.sessionId));
      this._humanInputAt.delete(msg.sessionId);
    }
    this._messaging?.rename(msg.sessionId, result.newName);
    sessionMeta.reassignSession(msg.sessionId, result.newName);
    // 告知 relay 真实的新名，让会话归属台账跟着迁移（relay 无法自行推算 zmx 清洗后的名字）
    this._send({ type: 'session_renamed', oldSessionId: msg.sessionId, newSessionId: result.newName });
    this._titles?.renamedInHare(result.newName);
  }

  /** Which agent runs in a session. The hook knows better than the command the session was started with. */
  _harnessOf(sessionId, live) {
    const last = this._lastEnrichedBase.find(s => s.sessionId === sessionId);
    const tool = last ? last.tool : inferActiveSessionTool(sessionId, live.startCommand);
    const agent = resolveAgent(this.hookInfo(sessionId), tool);
    return agent === 'unknown' ? tool : agent;
  }

  async _readAgentModel({ requestId, sessionId }) {
    const reply = { type: 'agent_model', requestId, sessionId };
    try {
      const entries = await this.sessionEntries();
      const entry = terminal.zmx.findBySessionId(sessionId, entries) ?? terminal.zmx.findByName(dashboardTmuxName(sessionId), entries);
      if (!entry) { this._send({ ...reply, code: 'session_not_found' }); return; }
      const [live] = await terminal.zmx.listSessions([entry]);
      if (!live) { this._send({ ...reply, code: 'session_not_found' }); return; }   // 刚好这时结束了
      const harness = this._harnessOf(sessionId, live);
      if (harness !== 'claude' && harness !== 'codex') { this._send({ ...reply, code: 'agent_model_unsupported' }); return; }
      const binding = this._bindings?.forActiveSession(sessionId, dashboardTmuxName, live.workerLaunchId);
      this._send({ ...reply, ...await readAgentModel(harness, binding?.agent === harness ? binding : null) });
    } catch (error) {
      // The message can quote the user's private settings
      console.error(`[ws-client] agent model: ${error.code ?? error.name}`);
      this._send({ ...reply, code: 'agent_model_read_failed' });
    }
  }

  async _listAgentSkills({ requestId, sessionId }) {
    const reply = { type: 'agent_skills', requestId, sessionId };
    try {
      // 浏览器提供的 cwd、harness 不能用来选择要读的文件。取当前窗格目录，hook 有证据时优先于启动命令。
      const dashboardName = dashboardTmuxName(sessionId);
      const entries = await this.sessionEntries();
      const entry = terminal.zmx.findBySessionId(sessionId, entries) ?? terminal.zmx.findByName(dashboardName, entries);
      if (!entry) { this._send({ ...reply, code: 'session_not_found' }); return; }
      const [live] = await terminal.zmx.listSessions([entry]);
      if (!live) { this._send({ ...reply, code: 'session_not_found' }); return; }   // 刚好这时结束了
      if (!path.isAbsolute(live.cwd)) { this._send({ ...reply, code: 'path_not_absolute' }); return; }
      const { listAgentSkills } = require('./agent-skills.mts');
      const skills = await listAgentSkills(this._harnessOf(sessionId, live), live.cwd);
      this._send({ ...reply, skills });
    } catch {
      // Parser diagnostics can quote the daemon user's private configuration.
      this._send({ ...reply, code: 'agent_skills_read_failed' });
    }
  }

  // 回执的 path 原样带回请求里的值：relay 按它把回执配对回发起的浏览器
  _listDir(dirPath, requestId) {
    const target = dirPath || os.homedir();
    const reply = extra => this._send({ type: 'dir_entries', path: dirPath, directory: target, requestId, ...extra });
    try {
      if (isBlockedRequest(target, loadConfig().fileAccess || {})) {
        reply({ entries: [], error: 'Access denied', code: 'access_denied' });
        return;
      }
      reply({ entries: listDir(target) });
    } catch (e) {
      const code = { ...FILE_ERRORS, ENOTDIR: 'not_a_directory' }[e.code] || 'directory_read_failed';
      reply({ entries: [], error: e.message, code, params: { detail: e.message } });
    }
  }

  /**
   * 读一个文本文件。大小上限按文件类型取（markdown、html 各有各的，见 project-docs.js 的 readLimitFor）。
   * 回执带上 mtime / size；浏览器带着上次拿到的 knownMtime 来问时，文件没变就只回 unchanged，不再传正文
   *（文档面板隔几秒问一次，靠它发现 agent 改了文档）。
   */
  async _readFile(filePath, knownMtime, requestId, includeProjectRoot) {
    const reply = extra => this._send({ type: 'file_content', path: filePath, requestId, ...extra });
    try {
      const resolved = realPathDeep(filePath);
      const access = loadConfig().fileAccess || {};
      if (isBlockedRequest(filePath, access)) {
        reply({ error: 'Access denied', code: 'access_denied' });
        return;
      }
      // 只读普通文件。FIFO / 字符设备的 size 是 0，能骗过下面的大小检查：
      // 读命名管道会在 open 上一直阻塞（daemon 整个事件循环冻住，所有终端跟着卡死），
      // 读 /dev/zero、/dev/urandom 永远读不到 EOF，会把内存吃光直到进程被杀。
      const stat = fs.statSync(resolved);
      if (!stat.isFile()) {
        reply({ error: 'Not a regular file', code: 'not_regular_file' });
        return;
      }
      const limit = projectDocs.readLimitFor(resolved, access);
      if (stat.size > limit.bytes) {
        reply({ error: `File too large (${Math.ceil(stat.size / 1024)}KB > ${limit.kb}KB)`, code: 'file_too_large', params: { size: Math.ceil(stat.size / 1024), limit: limit.kb } });
        return;
      }
      const mtime = Math.round(stat.mtimeMs);
      const body = knownMtime === mtime ? { unchanged: true } : { content: fs.readFileSync(resolved, 'utf-8') };
      const project = includeProjectRoot
        ? { projectRoot: (await projectDocs.resolveProjectRoot(path.dirname(filePath))).root } : {};
      reply({ realPath: resolved, ...body, ...project, mtime, size: stat.size });
    } catch (e) {
      const code = codeOf(e) ?? FILE_ERRORS[e.code];
      reply({ error: e.message, ...(code && { code, params: paramsOf(e) }) });
    }
  }

  /**
   * 项目文档清单（docs/project-docs.md）。回执原样带回 requestId，relay 按它配对回发起的浏览器。
   * 带了 knownHash 且清单没变只回 { unchanged, hash }（lib/project-docs-list.mts）。
   */
  async _listProjectDocs(msg) {
    const reply = (extra) => this._send({ type: 'project_docs', requestId: msg.requestId, cwd: msg.cwd, ...extra });
    try {
      const { root, git } = await projectDocs.resolveProjectRoot(msg.cwd);
      const knownHash = typeof msg.knownHash === 'string' ? msg.knownHash : undefined;
      reply(await this._projectDocs.list({ root, git, access: loadConfig().fileAccess || {}, knownHash }));
    } catch (e) {
      reply({ error: e.message, ...(codeOf(e) ? { code: codeOf(e), params: paramsOf(e) } : {}) });
    }
  }

  /** 文档引用的图片 / 样式 / 脚本：项目根由 cwd 现算（不信浏览器报的根），只给读根里面的。 */
  async _readProjectAsset(msg) {
    const reply = (extra) => this._send({ type: 'project_asset', requestId: msg.requestId, cwd: msg.cwd, path: msg.path, ...extra });
    try {
      const { root } = await projectDocs.resolveProjectRoot(msg.cwd);
      reply(projectDocs.readProjectAsset({ root, path: msg.path, access: loadConfig().fileAccess || {}, knownMtime: msg.knownMtime }));
    } catch (e) {
      reply({ error: e.message, ...(codeOf(e) ? { code: codeOf(e), params: paramsOf(e) } : {}) });
    }
  }

  /**
   * 浏览器粘贴 / 拖入的文件落到本机盘上，把绝对路径回给发起的那个浏览器，
   * 由前端把路径敲进终端 —— claude 读的是**本机**路径，字节直接进 PTY 没有意义。
   * 回执必须带 browserId 定向（同一会话可能有多个观众，不能广播给所有人）。
   */
  _saveUpload(msg) {
    const reply = (extra) => this._send({
      type: 'file_uploaded',
      browserId: msg.browserId,
      uploadId: msg.uploadId,
      sessionId: msg.sessionId,
      name: msg.name,
      ...extra,
    });
    try {
      const cfg = loadConfig();
      const { path: saved, bytes } = saveUpload(
        { name: msg.name, data: msg.data },
        { maxUploadMB: cfg.fileAccess?.maxUploadMB, baseDir: cfg.fileAccess?.uploadDir },
      );
      reply({ path: saved, bytes });
    } catch (e) {
      console.error('[ws-client] upload failed:', e.message);
      reply({ error: e.message });
    }
  }

  // ── 客户端心跳：主动检测 relay 是否存活 ─────────────────────
  _startClientHeartbeat() {
    this._stopClientHeartbeat();
    this._lastPong = Date.now();
    let received = this._ws._socket.bytesRead;
    this._pingTimer = setInterval(() => {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
      // relay 的 ping / pong 排在一条大消息（转来的上传文件）后面时收不到，字节还在进来就是活着
      const { bytesRead } = this._ws._socket;
      if (bytesRead > received) this._lastPong = Date.now();
      received = bytesRead;
      // 检查上次收到 pong/ping 的时间
      if (Date.now() - this._lastPong > WS_PING_INTERVAL + WS_PONG_TIMEOUT) {
        console.warn(`[ws-client] 💀 心跳超时（${WS_PONG_TIMEOUT}ms 无响应），主动断开重连`);
        this._ws.terminate();
        return;
      }
      try { this._ws.ping(); } catch {}
    }, WS_PING_INTERVAL);
  }

  _stopClientHeartbeat() {
    if (this._pingTimer) { clearInterval(this._pingTimer); this._pingTimer = null; }
  }

  // ── 负载上报 machine_stats（lib/machine-stats.js 采集，这里只管节奏）─────────────
  _startStatsReporter() {
    this._stopStatsReporter();
    const st = this._stats;
    // relay 断线即清空这台机器的负载，所以每次连上后的第一份必发
    st.lastSent = null;
    st.lastSentAt = 0;
    if (!st.collector) {
      const home = os.homedir();
      const diskPaths = [this._defaultWorkDir || home, home, ...this._readConfig().stats.diskPaths];
      st.collector = createMachineStatsCollector({ diskPaths });
    }
    if (!st.agentTimer) {
      const refresh = () => st.collector.refreshAgents()
        .catch((err) => console.error('[ws-client] agent 版本探测失败:', err.message));
      st.agentsReady = refresh();
      st.agentTimer = setInterval(refresh, st.agentRefreshMs);
      st.agentTimer.unref?.();
    }
    const tick = () => this._statsTick();
    st.timer = setInterval(tick, st.intervalMs);
    st.agentsReady.then(tick);
  }

  _stopStatsReporter() {
    if (this._stats.timer) { clearInterval(this._stats.timer); this._stats.timer = null; }
  }

  /**
   * 采一次，有变化（statsChanged）或保底到期才发。保底按「再等一个周期就超过 heartbeatMs」判，
   * 保证两次上报的间隔不超过 heartbeatMs。采集是异步的（nvidia-smi 最多 3 秒），上一轮没完就跳过这一轮。
   */
  async _statsTick() {
    const st = this._stats;
    if (st.inFlight || !st.timer || !this.isConnected()) return;
    st.inFlight = true;
    try {
      const stats = await st.collector.collect();
      const now = st.now();
      const due = now - st.lastSentAt + st.intervalMs > st.heartbeatMs;
      if (!due && !statsChanged(st.lastSent, stats)) return;
      // 采集期间断线：不发（_sendIfOpen 返回 false），下次连上从头来
      if (st.timer && this._sendIfOpen({ type: 'machine_stats', ...stats })) {
        st.lastSent = stats;
        st.lastSentAt = now;
      }
    } catch (err) {
      console.error('[ws-client] 负载采集失败:', err.message);
    } finally {
      st.inFlight = false;
    }
  }

  _startActiveSessionPoller() {
    this._stopActiveSessionPoller();
    // diff 检测：会话列表（含 folderId）与文件夹树各自不变则不发
    this._activePoller = setInterval(() => { void this._pollActiveOnce(); }, ACTIVE_POLL_INTERVAL);
    this._startStatusPoller();
  }

  // 60 秒一轮的全量扫描。先作废 git 缓存：切分支、新建 / 删除工作树没有事件可听，靠这一轮重新问 git，
  // 所以会话行上的分支 / 工作树标记最迟一分钟跟上。问 git 是异步的，结果变了再补发一次（_refreshGitInfo）。
  _pollActiveOnce() {
    invalidateGitInfo();
    return this._sendActiveSessions({ force: false, watchScreens: true });
  }

  // 轻量状态轮询：高频（2.5s）只刷新红绿灯 isRunning，不重新扫描 zmx/jsonl。
  // 复用上一轮全量扫描缓存的会话列表（_lastEnrichedBase），逐个会话从内存里的 _hookStates
  // 重算 isRunning。仅当某会话 isRunning 发生变化时才重发 active_sessions。
  // 为什么保留这个轮询：hook 状态变化大多由 updateHookState 主动触发重发，但窗格静默和
  // 保活超时是「被动」状态变化，没有触发点，只能靠这个轮询捕获并刷新。
  // 无状态会话不写 isRunning 字段（与 _enrichedActiveSessions 保持一致），前端据此不显示灯。
  // 注意：复用同一个 _sessionSender，与慢速全量 poller 不冲突——两者算出的
  // hash 结构一致，谁先发都会更新 hash，后者发现无变化自然跳过。
  _startStatusPoller() {
    this._stopStatusPoller();
    this._statusPoller = setInterval(() => { void this._pollStatusOnce(); }, STATUS_POLL_INTERVAL);
  }

  // 一次异步的 `zmx list`：会话集合的签名（会话名排序后拼接，廉价检测「会话集合是否发生增删」）
  // 清单本身（取屏幕用），与还活着的 zmx 名（台账对账用，没有 zmx 后端时为 null）。抽成独立方法便于单测注入慢的实现。
  async _zmxSnapshot() {
    const { entries, alive } = terminal.zmxActive() ? await terminal.zmx.listSnapshot() : { entries: [], alive: null };
    // 带上 pid：会话关掉后马上用同一个名字重建，也要重扫
    return { signature: entries.map(e => `${e.name}:${e.pid}`).sort().join('|'), entries, alive };
  }

  // 一次状态轮询：先廉价检测 zmx 会话集合是否变化——新建/退出的会话（含在开发机终端里
  // 裸跑的 claude、非 Dashboard 启动的会话）借此在 ≤2.5s 内被发现，无需等 60s 全量轮询或
  // 手动刷新页面。集合未变时，只看工作中的会话屏幕还动不动（_expireSilentHooks），按内存里的 hook 状态刷新 isRunning。
  // `zmx list` 是异步子进程（以前是 spawnSync，每 2.5 秒把事件循环卡住一次，机器忙时能卡上秒级）：
  // 上一轮还没回来就不起新的，返回进行中的那一轮；停轮询（断线）后才回来的结果丢掉。出错只记日志，返回的 Promise 不会失败。
  _pollStatusOnce() {
    if (this._statusPollInFlight) return this._statusPollInFlight;
    const epoch = this._statusPollEpoch;
    this._statusPollInFlight = this._pollStatus(epoch)
      .catch((error) => console.error('[ws-client] Cannot poll active sessions:', error.message))
      .finally(() => { this._statusPollInFlight = null; });
    return this._statusPollInFlight;
  }

  async _pollStatus(epoch) {
    const { signature, entries, alive } = await this._zmxSnapshot();
    const bootId = await terminal.currentBootId();
    if (epoch !== this._statusPollEpoch) return;
    // 有「看到不在了、还没确认」的 zmx 台账条目时每轮都对一次账，用户关掉的会话十来秒内就从台账里摘掉
    if (alive && this._bindings?.hasUnconfirmedZmxGone()) this._bindings.reconcileZmx(alive, { bootId });
    if (signature !== this._lastSessionSignature || this._listedEpoch !== this._listEpoch) {
      if (signature !== this._lastSessionSignature) this._messaging?.onSessionsChanged();
      this._lastSessionSignature = signature;
      await this._sendActiveSessions({ force: false }); // 重扫 zmx 和对话记录，有变化才广播
      return;
    }
    this._detectInterrupts();
    await this._expireSilentHooks(entries);
    if (epoch === this._statusPollEpoch) this._sendRunningStates();
  }

  // 用上一轮全量扫描的会话列表重算红绿灯，变了才发 active_sessions（纯内存，不碰 zmx/jsonl）。
  _sendRunningStates(now = Date.now()) {
    const base = this._lastEnrichedBase;
    if (!base || base.length === 0) return; // 还没有过全量扫描，跳过
    if (this._listedEpoch !== this._listEpoch) return; // 清单已经旧了（改了名、停了会话、换了连接）：重扫的那一份会带上
    this._titles?.refresh();
    void this._titles?.meetNewAgents()?.then(met => { if (met) this._sendRunningStates(); });
    const enriched = base.map(s => {
      const next = { ...s };
      const isRunning = this._computeIsRunning(s.sessionId, now);
      if (isRunning !== undefined) next.isRunning = isRunning; // 无状态不加字段
      Object.assign(next, this._messagingFields(s, now), this._conversationFields(s), this._gitFields(s));
      return next;
    });
    this._reportActive(enriched, false);
  }

  _reportActive(enriched, force) {
    const message = this._sessionSender.update(enriched, this._relaySessionDelta, force);
    if (message) this._send(message);
  }

  _stopStatusPoller() {
    this._statusPollEpoch += 1;   // 进行中的那一轮回来后不再发
    if (this._statusPoller) {
      clearInterval(this._statusPoller);
      this._statusPoller = null;
    }
  }

  _stopActiveSessionPoller() {
    this._stopStatusPoller();
    if (this._activePoller) {
      clearInterval(this._activePoller);
      this._activePoller = null;
    }
  }

  async _reportQuota(ws) {
    if (this._quotaSending === ws) return;
    this._quotaSending = ws;
    try {
      const accounts = await this._quota.collect();
      if (this._ws === ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'account_quota', accounts }));
      }
    } finally {
      if (this._quotaSending === ws) this._quotaSending = null;
    }
  }

  _send(obj) {
    this._sendIfOpen(obj);
  }

  /** 发出去了返回 true；连接没开返回 false（会话间消息据此立即报 relay_unavailable，不静默挂起）。 */
  _sendIfOpen(obj) {
    if (!this.isConnected()) return false;
    this._ws.send(JSON.stringify(obj));
    return true;
  }

  disconnect() {
    this._docSync.close();
    this._hookStateStore?.flush();
    this._reconnectEnabled = false;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._stopActiveSessionPoller();
    this._stopClientHeartbeat();
    this._stopStatsReporter();
    if (this._stats.agentTimer) { clearInterval(this._stats.agentTimer); this._stats.agentTimer = null; }
    this._ptyOut.clear();
    if (this._ws) this._ws.close();
  }
}

module.exports = {
  WsClient,
  scanActiveSessions,
  scanActiveSessionsWithTranscripts,
  listDir,
  inferActiveSessionTool,
  mergeActiveSessionMetadata,
  resolveIsRunning,
  phaseForHook,
  resolveAgent,
  HOOK_SILENCE_LIMIT_MS,
  STATS_INTERVAL,
  STATS_HEARTBEAT,
  AGENT_VERSION_REFRESH,
};
