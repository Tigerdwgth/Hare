// lib/ws-client.js
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const WebSocket = require('ws');
const { listActiveSessions } = require('./session-registry');
const { getMachineId, loadConfig } = require('./config');
const sessionMeta = require('./session-metadata');
const { saveUpload } = require('./upload-store');
const { createPtyOutputBatcher } = require('./pty-output-batcher');
const { tmuxNameToSessionId, CAPABILITY: MESSAGING_CAPABILITY, TASKS_CAPABILITY, PUSH_CAPABILITY, MAX_TEXT } = require('./messaging/protocol');
const { realPathDeep, isBlockedPath } = require('./file-access');
const projectDocs = require('./project-docs');
const docSync = require('./doc-sync-files.mts');
const { dashboardTmuxName } = require('./pty-manager');
const { spawnTmuxSync } = require('./tmux-exec');
const { DaemonError, codeOf, paramsOf } = require('./daemon-errors.mts');
// 终端后端（docs/terminal-backends.md）：会话列表要把 tmux 与 zmx 的会话合在一起。getTmuxSessions 原来定义在本文件，
// 现在在 lib/terminal/tmux-backend.mts（代码原样），这里照旧导出。
const terminal = require('./terminal/index.mts');
const { getTmuxSessions } = terminal.tmux;
const { tmuxServerSnapshot } = require('./agent-bindings');
const { createSessionRenames } = require('./session-renames.mts');
const { loadHookStates, createHookStateSaver, sessionInstance } = require('./hook-state-store.mts');
const { STATS_CAPABILITY, createMachineStatsCollector, statsChanged } = require('./machine-stats');
const { firstGitInfo, invalidateGitInfo } = require('./git-info');
const { recentCwds } = require('./transcript-cwds');
// 版本上报（docs/install.md 第 10 节）：register 里带上代码版本、Node 与终端后端，relay 透传给 `hare doctor` / `hare upgrade`
const { buildInfo } = require('./version-info.mts');
const { terminalSettings } = require('./terminal/settings.mts');
// relay 证书校验（docs/install.md「relay 证书校验」）：默认校验，自签 / 内网 CA 配 centralServer.caFile
const relayHttp = require('./relay-http.mts');
// 断线重连的节奏：指数退避 + 抖动，按关闭原因分快慢（算法与理由见该文件开头）
const { createReconnectBackoff, classifyClose } = require('./reconnect-backoff.mts');
const { SessionListSender, SESSION_DELTA_CAPABILITY } = require('./session-delta.mts');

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

/** register 里的 daemon 字段：哪份代码、哪个 Node、新建会话用哪个终端后端。 */
function daemonInfo() {
  const { version, commit, source } = buildInfo();
  return { version, commit, source, node: process.version, platform: process.platform, arch: process.arch, backend: terminalSettings().backend };
}

// ── JSONL 工具函数（IO 优化版） ─────────────────────────────────

const PROJECTS_BASE     = path.join(os.homedir(), '.claude', 'projects');
const CODEX_SESSIONS    = path.join(os.homedir(), '.codex', 'sessions');
const CODEX_INDEX       = path.join(os.homedir(), '.codex', 'session_index.jsonl');
const GEMINI_TMP        = path.join(os.homedir(), '.gemini', 'tmp');
const GEMINI_PROJECTS   = path.join(os.homedir(), '.gemini', 'projects.json');

// relay 转下来的字段原样来自浏览器。类型不对时 Buffer.from / node-pty 直接抛异常，
// 异常从 ws 的 message 回调冒出去就是 uncaughtException，整个 daemon 退出（实测一条
// 不带 data 的 pty_input 就够了）。所以分发前先按表核对字段类型，不合格的回 pty_error。
const isStr = (v) => typeof v === 'string';
const optStr = (v) => v == null || isStr(v);
const optSize = (v) => v == null || (Number.isInteger(v) && v > 0);
const optCommand = (v) => v == null || (Array.isArray(v) && v.every(isStr));
const optStrList = (v) => v == null || (Array.isArray(v) && v.every(isStr));
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const optBool = (v) => v == null || typeof v === 'boolean';
// 人在看板上派的活没有发送会话：msg_deliver 的 from 为 null、改带 fromUser（docs/agent-tasks.md 2.5 节）
const optObj = (v) => v == null || isObj(v);
const isOffset = (v) => Number.isInteger(v) && v >= 0;
const deliverText = (v) => isStr(v) && v.length <= MAX_TEXT;
const SESSION_ONLY = { sessionId: isStr };
// read_file / list_dir / upload_file / site_*（lib/site-files.mts）不在表里：它们的处理函数自己接异常，并用各自的回执类型报错
const MESSAGE_FIELDS = {
  ...docSync.DOC_SYNC_FIELDS,
  list_agent_skills: { sessionId: isStr, requestId: isStr },
  local_doc_check: { requestId: isStr, path: isStr },
  pty_open: { sessionId: isStr, cols: optSize, rows: optSize, command: optCommand, cwd: optStr },
  launch_worker: { sessionId: v => typeof v === 'string' && /^worker-[0-9a-f-]+$/.test(v),
    agent: v => ['claude', 'codex', 'opencode'].includes(v), cwd: isStr },
  inspect_worker: SESSION_ONLY,
  pty_input: { sessionId: isStr, data: isStr },
  pty_resize: { sessionId: isStr, cols: optSize, rows: optSize },
  pty_scroll_bottom: SESSION_ONLY,
  pty_close: SESSION_ONLY,
  pty_kill: { sessionId: isStr, browserId: optSize, requestId: optStr },
  delete_session: SESSION_ONLY,
  rename_session: { sessionId: isStr, newName: isStr },
  move_session: { sessionId: isStr, folderId: optStr },
  create_folder: { name: optStr, parentId: optStr, folderId: optStr },
  rename_folder: { folderId: isStr, newName: optStr },
  delete_folder: { folderId: isStr },
  move_folder: { folderId: isStr, parentId: optStr },
  // 会话间消息（lib/messaging/）：relay 下发给本机执行的动作与回执
  relay_hello: { capabilities: optStrList },
  agent_result: { requestId: isStr },
  msg_deliver: {
    messageId: isStr, sessionId: isStr, text: deliverText, from: optObj, threadId: optStr, expectReply: optBool,
    taskId: optStr, taskKind: optStr, fromUser: optStr,
    // 回信推送（msg-push/1）：回的是哪一条、是不是自动回复、原消息开头
    replyTo: optStr, auto: optBool, replyToText: optStr, questionId: optStr,
  },
  msg_cancel: { messageId: isStr },
  pty_capture: { requestId: isStr, sessionId: isStr, lines: optSize, pane: optStr },
  // agent 对话迁移（lib/migration/，docs/agent-tasks.md 第 5 节）：relay 编排的步骤与文件块
  migrate_step: { migrationId: isStr, step: isStr, args: optObj },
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

// 回到最新输出失败仍是操作错误：
// 前端按 action 区分「操作失败弹提示」与「会话被拒关掉 tab」，换了名字就会落进后者。
const ERROR_ACTIONS = {
  pty_scroll_bottom: 'scroll_to_bottom',
  pty_kill: 'stop_terminal',
};

// 文件列表缓存：避免每次都递归遍历目录
let _fileListCache = [];
let _fileListCacheTime = 0;
const FILE_LIST_CACHE_TTL = 15_000; // 15s 缓存目录结构

function findJsonlFiles(dir) {
  const now = Date.now();
  if (now - _fileListCacheTime < FILE_LIST_CACHE_TTL && _fileListCache.length > 0) {
    return _fileListCache;
  }
  const results = [];
  try {
    _findJsonlRecursive(dir, results, 0);
  } catch {}
  _fileListCache = results;
  _fileListCacheTime = now;
  return results;
}

function _findJsonlRecursive(dir, results, depth) {
  if (depth > 6) return; // 防止过深递归
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) _findJsonlRecursive(full, results, depth + 1);
      else if (entry.name.endsWith('.jsonl')) results.push(full);
    }
  } catch {}
}

// ── scanActiveSessions：以 tmux session 为真实数据源 ──────────
// tmux session 存在 = 进程在运行，不依赖 .jsonl mtime（进程空闲不写文件）

function inferActiveSessionTool(sessionId, startCommand = '') {
  const sid = String(sessionId || '').trim().toLowerCase();
  const cmd = String(startCommand || '').trim().toLowerCase();

  const newMatch = sid.match(/^new-([a-z0-9]+)-/);
  if (newMatch?.[1]) {
    return newMatch[1] === 'cc' ? 'claude' : newMatch[1];
  }

  for (const tool of ['claude', 'codex', 'opencode', 'gemini', 'zsh', 'bash', 'fish', 'dash', 'ksh', 'sh', 'vim']) {
    const pattern = new RegExp(`(^|[^a-z])${tool}([^a-z]|$)`);
    if (pattern.test(cmd)) return tool;
  }

  return 'unknown';
}

function mergeActiveSessionMetadata(tmuxSessions, enriched) {
  return tmuxSessions.map((t) => {
    const meta = enriched.get(t.sessionIdPrefix);
    return {
      sessionId: meta?.sessionId || t.sessionIdPrefix,
      cwd: meta?.cwd || t.cwd,
      mtime: meta?.mtime || t.activityMs || Date.now(),
      tool: meta ? 'claude' : inferActiveSessionTool(t.sessionIdPrefix, t.startCommand),
      createdAt: t.createdMs,
      // 只有非 tmux 的会话带这个字段（没有 = tmux）：旧前端不认识它，tmux 会话的消息体一个字不变
      ...(t.backend && t.backend !== 'tmux' ? { backend: t.backend } : {}),
    };
  });
}

/**
 * 运行中会话 + claude 对话记录的索引（会话行的 git 标记要读记录尾部的 cwd，见 _refreshGitInfo）。
 * @returns {{ sessions: object[], transcripts: { bySession: Map<string, string>, byConversation: Map<string, string> } }}
 *   bySession       sessionId → 按 tmux 名配上的那份记录
 *   byConversation  对话 ID（文件名去掉 .jsonl）→ 记录路径；同名文件取最近写过的那份
 */
function scanActiveSessionsWithTranscripts() {
  const transcripts = { bySession: new Map(), byConversation: new Map() };
  // 1. 以 tmux 为准，获取所有运行中的 session（含手动创建的非 dashboard 会话）；zmx 在用时它的会话并进来
  const tmuxSessions = terminal.listSessions();
  if (tmuxSessions.length === 0) return { sessions: [], transcripts };

  // 2. 扫描 .jsonl 文件，建立 sessionIdPrefix → { sessionId, cwd, mtime, file } 映射
  const files = findJsonlFiles(PROJECTS_BASE);
  const enriched = new Map(); // sessionIdPrefix(16chars) → metadata
  const newest = new Map();   // 对话 ID → 已收进 byConversation 的那份的 mtime
  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      const conversationId = path.basename(file, '.jsonl');
      if (!(newest.get(conversationId) >= stat.mtimeMs)) {
        newest.set(conversationId, stat.mtimeMs);
        transcripts.byConversation.set(conversationId, file);
      }
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, 4096, 0);
      fs.closeSync(fd);
      const head = buf.toString('utf-8', 0, bytesRead);
      for (const line of head.split('\n')) {
        if (!line.trim()) continue;
        try {
          const d = JSON.parse(line);
          if (d.sessionId && d.cwd) {
            // tmuxName 用的 prefix = sessionId 去掉非字母数字连字符后取前48位（与 pty-manager.tmuxName 一致）
            const prefix = d.sessionId.replace(/[^a-zA-Z0-9-]/g, '').slice(0, 48);
            if (!enriched.has(prefix)) {
              enriched.set(prefix, { sessionId: d.sessionId, cwd: d.cwd, mtime: stat.mtimeMs, file });
            }
            break;
          }
        } catch {}
      }
    } catch {}
  }

  // 3. 合并：Claude session 优先用 .jsonl 元数据，其余工具直接用 tmux 元数据
  for (const t of tmuxSessions) {
    const meta = enriched.get(t.sessionIdPrefix);
    if (meta) transcripts.bySession.set(meta.sessionId, meta.file);
  }
  return { sessions: mergeActiveSessionMetadata(tmuxSessions, enriched), transcripts };
}

function scanActiveSessions() {
  return scanActiveSessionsWithTranscripts().sessions;
}

// ── Codex session 历史扫描 ────────────────────────────────────

function _loadCodexThreadNames() {
  const map = new Map();
  try {
    const lines = fs.readFileSync(CODEX_INDEX, 'utf-8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const d = JSON.parse(line);
        if (d.id && d.thread_name) map.set(d.id, d.thread_name);
      } catch {}
    }
  } catch {}
  return map;
}

// session_meta may contain the complete base instructions. Stop at the first
// newline and decode once, including UTF-8 characters split across reads.
function readFirstRecord(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const parts = [];
    for (;;) {
      const block = Buffer.allocUnsafe(8192);
      const n = fs.readSync(fd, block);
      if (!n) break;
      const data = block.subarray(0, n);
      const end = data.indexOf(10);
      parts.push(end < 0 ? data : data.subarray(0, end));
      if (end >= 0) break;
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  } finally { fs.closeSync(fd); }
}

function scanCodexHistory() {
  if (!fs.existsSync(CODEX_SESSIONS)) return [];
  const threadNames = _loadCodexThreadNames();
  const files = [];
  _findJsonlRecursive(CODEX_SESSIONS, files, 0);
  const seen = new Map();
  for (const file of files) {
    try {
      const d = readFirstRecord(file);
      if (d.type !== 'session_meta' || !d.payload?.id || !d.payload?.cwd) continue;
      const { id, cwd, timestamp, git } = d.payload;
      seen.set(id, {
        sessionId: id,
        cwd,
        timestamp: timestamp || '',
        gitBranch: git?.branch || '',
        summary: threadNames.get(id) || '',
        filePath: file,
        tool: 'codex',
      });
    } catch {}
  }
  return [...seen.values()];
}

// ── Gemini session 历史扫描 ───────────────────────────────────

function scanGeminiHistory() {
  if (!fs.existsSync(GEMINI_TMP)) return [];
  // 构建 slug → cwd 映射（优先用 .project_root 文件，其次 projects.json）
  let slugToCwd = {};
  try {
    const gp = JSON.parse(fs.readFileSync(GEMINI_PROJECTS, 'utf-8'));
    for (const [cwd, slug] of Object.entries(gp.projects || {})) slugToCwd[slug] = cwd;
  } catch {}

  const sessions = [];
  try {
    for (const entry of fs.readdirSync(GEMINI_TMP, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const slug = entry.name;
      const chatsDir = path.join(GEMINI_TMP, slug, 'chats');
      if (!fs.existsSync(chatsDir)) continue;

      // .project_root 文件比 projects.json 更准确
      let cwd = slugToCwd[slug] || '';
      try {
        const pr = path.join(GEMINI_TMP, slug, '.project_root');
        if (fs.existsSync(pr)) cwd = fs.readFileSync(pr, 'utf-8').trim();
      } catch {}

      for (const f of fs.readdirSync(chatsDir)) {
        if (!f.endsWith('.json')) continue;
        const filePath = path.join(chatsDir, f);
        try {
          const content = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          const { sessionId, startTime, messages = [] } = content;
          if (!sessionId) continue;
          let summary = '';
          for (const msg of messages) {
            if (msg.type === 'user' && Array.isArray(msg.content)) {
              summary = (msg.content[0]?.text || '').slice(0, 60);
              break;
            }
          }
          sessions.push({
            sessionId,
            cwd,
            timestamp: startTime || '',
            gitBranch: '',
            summary,
            filePath,
            tool: 'gemini',
          });
        } catch {}
      }
    }
  } catch {}
  return sessions;
}

// ── scanSessionHistory（带 mtime 缓存，只读变化的文件） ──────

const _historyCache = new Map(); // file → { mtime, data }
let _historyCacheResult = null;
let _historyCacheTime = 0;
const HISTORY_CACHE_TTL = 60_000; // 60s 内不重新扫描

async function scanSessionHistory() {
  const now = Date.now();
  if (_historyCacheResult && now - _historyCacheTime < HISTORY_CACHE_TTL) {
    return _historyCacheResult;
  }

  const files = findJsonlFiles(PROJECTS_BASE);
  const sessions = new Map();
  const aliveFiles = new Set(files);

  // 清理已删除文件的缓存
  for (const key of _historyCache.keys()) {
    if (!aliveFiles.has(key)) _historyCache.delete(key);
  }

  for (const file of files) {
    try {
      const stat = fs.statSync(file);
      const cached = _historyCache.get(file);
      if (cached && cached.mtime === stat.mtimeMs) {
        // 文件未变化，复用缓存
        if (cached.data) sessions.set(cached.data.sessionId, cached.data);
        continue;
      }

      // 文件变化或新文件，只读前 4KB 提取元数据
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(4096);
      const bytesRead = fs.readSync(fd, buf, 0, 4096, 0);
      fs.closeSync(fd);
      const head = buf.toString('utf-8', 0, bytesRead);
      const lines = head.split('\n');

      let data = null;
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const d = JSON.parse(line);
          if (d.sessionId && d.cwd) {
            let summary = '';
            // 在已读取的部分中找 user message
            for (const l2 of lines) {
              try {
                const d2 = JSON.parse(l2);
                if (d2.type === 'user' && d2.message?.content) {
                  const c = d2.message.content;
                  summary = Array.isArray(c)
                    ? (c.find(x => x.type === 'text')?.text || '').slice(0, 60)
                    : String(c).slice(0, 60);
                  break;
                }
              } catch {}
            }
            data = {
              sessionId: d.sessionId,
              cwd: d.cwd,
              timestamp: d.timestamp || '',
              gitBranch: d.gitBranch || '',
              summary,
              filePath: file
            };
            break;
          }
        } catch {}
      }

      _historyCache.set(file, { mtime: stat.mtimeMs, data });
      if (data) sessions.set(data.sessionId, data);
    } catch {}
  }

  // 合并 Codex 和 Gemini 历史
  const claudeSessions = [...sessions.values()].map(s => ({ ...s, tool: 'claude' }));
  const codexSessions  = scanCodexHistory();
  const geminiSessions = scanGeminiHistory();

  _historyCacheResult = [...claudeSessions, ...codexSessions, ...geminiSessions]
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  _historyCacheTime = now;
  return _historyCacheResult;
}

// 使历史缓存失效（删除 session 后调用）
function invalidateHistoryCache() {
  _historyCacheResult = null;
  _historyCacheTime = 0;
  _historyCache.clear();
  _fileListCacheTime = 0;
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

const ACTIVE_POLL_INTERVAL = 60_000; // 60s 全量扫描（tmux + jsonl），捕获新会话/cwd 变化
const STATUS_POLL_INTERVAL = 2_500;  // 2.5s 轻量状态轮询，只刷新红绿灯 isRunning（纯内存，无 IO）
const HOOK_RUNNING_TTL_MS = 10 * 60_000;  // 不在 tmux 里的 running 状态最长保活 10min（没有活跃度可查）
const HOOK_SILENCE_LIMIT_MS = 15_000;     // 工作中的 agent 持续刷新动画（实测最大静默 1s），静默这么久说明已被打断或崩溃
const WS_PING_INTERVAL    = 30_000; // 30s 发一次应用层 ping
// 负载上报（docs/agent-tasks.md 4.1 节）：15 秒采一次、变化才发、至少 60 秒一次；agent CLI 版本启动时与每小时探测
const STATS_INTERVAL       = 15_000;
const STATS_HEARTBEAT      = 60_000;
const AGENT_VERSION_REFRESH = 3_600_000;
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
//   idle：   Stop / StopFailure / Interrupt，或 Notification 的 idle_prompt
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
   * @param {{ rejectUnauthorized: boolean, ca?: string[] }} [opts.tls] wss:// 的证书校验（lib/relay-http.mts 的 relayTlsOptions）；
   *   不给 = 按系统 CA 校验
   * @param {string|null} [opts.hookStateFile] hook 状态落盘的文件（lib/hook-state-store.mts）；不给就只存在内存里（测试）
   * @param {{ policy?, random?, now? }} [opts.reconnect] 重连退避的参数、随机源与时钟（lib/reconnect-backoff.mts；测试注入用）
   * @param {{ intervalMs?, heartbeatMs?, agentRefreshMs?, collector?, now? }} [opts.stats] 负载上报的周期与采集器（测试注入用；
   *   默认 15s / 60s / 1h，采集器默认 createMachineStatsCollector，磁盘路径 = defaultWorkDir、~ 与配置 stats.diskPaths）
   */
  constructor({ url, machineToken, machineId, defaultWorkDir, ptyManager, agentBindings = null, tls = { rejectUnauthorized: true }, reconnect = {}, stats = {}, hookStateFile = null }) {
    this._url = url;
    this._token = machineToken;
    this._tls = tls;
    this._lastError = null;   // 这条连接最近一次 'error'：close 时据此判断是不是证书没过
    this._machineId = machineId || getMachineId();
    this._defaultWorkDir = defaultWorkDir || '';
    this._pty = ptyManager;
    this._ws = null;
    this._reconnectTimer = null;
    this._reconnectEnabled = true;
    this._backoff = createReconnectBackoff(reconnect);
    this._scanDebounce = null;
    this._sessionSender = new SessionListSender();
    this._relaySessionDelta = false;
    this._lastFoldersHash = ''; // folders 的 diff 检测（周期轮询只在文件夹树变了时才发）
    this._lastEnrichedBase = []; // 上一轮全量扫描的会话基础列表（不含 isRunning），供状态轮询复用
    this._startingWorkers = new Set();
    this._lastTmuxSig = null; // 上一轮 tmux 会话集合签名，状态轮询用它廉价检测「新会话/会话退出」
    // sessionId → 这个会话所在的 git 仓库 / 分支 / 工作树（lib/git-info.js 的输出）；全量扫描后异步算出来（_refreshGitInfo）
    this._sessionGit = new Map();
    this._gitRefreshSeq = 0;
    // sessionId → { state:'running'|'done', ts }。由 Claude Code hooks（status.js）经
    // daemon 转发后写入（updateHookState）。红绿灯计算时 hook 状态优先，PTY 活跃度兜底。
    // 给了 hookStateFile 就落盘、重启后读回（lib/hook-state-store.mts）：否则 daemon 一重启，空闲着的 agent 会话全变成
    // 「没收到过 hook」，发给它们的消息 / 派活一直排队到有人去那个会话里说话为止。
    this._hookStates = hookStateFile ? loadHookStates(hookStateFile) : new Map();
    this._hookStateSaver = hookStateFile ? createHookStateSaver(hookStateFile, () => this._hookStates) : null;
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
    // 最近的会话改名（lib/session-renames.mts）：改名前触发、改名后才消费的 hook 事件按它换成新名
    this._renames = createSessionRenames();
    this._pingTimer = null;
    this._pongTimer = null;
    this._lastPong = 0;
    // 终端输出合批：协议不变（仍是 base64 的 pty_data），只是一条消息里装的字节多了，新旧 relay/前端都兼容
    this._ptyOut = createPtyOutputBatcher({
      send: (sessionId, data) => this._send({ type: 'pty_data', sessionId, data }),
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
    console.log(`[ws-client] 尝试连接到: ${this._url}`);
    const wsOptions = {
      headers: {
        'x-machine-token': this._token,
        'x-machine-id': this._machineId
      },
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
      this._relaySessionDelta = false;
      ws.send(JSON.stringify({
        type: 'register', machineId: this._machineId, defaultWorkDir: this._defaultWorkDir || os.homedir(),
        // 旧 relay 不认这个字段，忽略即可；新 relay 据此判断这台机器能不能收消息（设计 5.4 节）、能不能被派活
        // （tasks/1：派活走消息投递，所以跟着消息模块一起声明）、有没有负载数据（stats/1）
        // msg-push/1：认得回信与任务进展的投递（relay 据此把回信粘回发送会话，而不是只放进收件箱）
        capabilities: [...(this._messaging ? [MESSAGING_CAPABILITY, TASKS_CAPABILITY, PUSH_CAPABILITY, 'spawn/1'] : []), STATS_CAPABILITY, SESSION_DELTA_CAPABILITY, docSync.DOC_SYNC_FEATURE, 'local-docs/1', 'agent-skills/1', 'file-read-id/1', 'stop-result/1',
          ...(this._migration ? [this._migration.CAPABILITY] : []), ...(this._site ? [siteFiles.CAPABILITY] : [])],
        // 旧 relay 不认，忽略；新 relay 存在机器表里，`hare upgrade` 据此确认新版本真的连上了
        daemon: daemonInfo(),
      }));
      this._sendSessionList();
      this._sendActiveSessions();
      this._startActiveSessionPoller();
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

  _sendSessionList() {
    try {
      const sessions = listActiveSessions().map(s => ({ id: s.sessionId, cwd: s.cwd }));
      this._send({ type: 'session_list', sessions });
    } catch {
      this._send({ type: 'session_list', sessions: [] });
    }
  }

  // 由 Claude Code hooks（status.js）经 daemon 转发后调用，更新某会话的 hook 状态。
  // state: 'running'（UserPromptSubmit）/ 'done'（Stop）。状态变化时立刻按内存里的会话列表
  // 重算红绿灯并下发（不必等 2.5s 状态轮询）。只是灯变了，不全量重扫：从前每次变灯都
  // 重扫 tmux + 读全部 jsonl 头（workbox 上 950 个文件、约 30ms 同步 IO）并连带重发 folders。
  // 列表里还没有的新会话由状态轮询的会话集合检测接住，那一轮全量扫描会带上这里登记的状态。
  //
  // extra 来自 hooks/status.js：hookEvent / notificationType 用来算 phase，pane 是 agent 所在窗格（%12），
  // agent 是哪家（claude / codex / opencode）。老版本 status.js 写的 evt 没有这些字段，phase 照样能算（按 state）。
  updateHookState(sessionId, state, tmuxSession, firedAt = Date.now(), extra = {}) {
    if (state !== 'running' && state !== 'done') return;
    const phase = phaseForHook(state, extra.hookEvent, extra.notificationType);
    // 列表里的 sessionId 可能是 agent 给的 UUID、手动会话的 tmux 名，或 dashboard 会话去掉
    // cc- 前缀后的名字（见 getTmuxSessions），三种都登记，哪个对得上用哪个。
    const keys = [sessionId, tmuxSession];
    if (tmuxSession?.startsWith('cc-')) keys.push(tmuxSession.slice(3));
    let changed = false;
    const instance = tmuxSession && this._hookStateSaver ? sessionInstance(tmuxSession, extra.pane) : undefined;
    for (const key of keys) {
      if (!key) continue;
      const prev = this._hookStates.get(key);
      if (prev && firedAt < prev.ts) continue;   // hook 是异步的，迟到的旧事件不能盖掉新状态
      const agent = extra.hookEvent === 'SessionEnd' ? 'shell' : (extra.agent || prev?.agent);
      this._hookStates.set(key, {
        state, phase, ts: firedAt, tmux: tmuxSession || prev?.tmux,
        pane: extra.pane || prev?.pane, agent, instance,
      });
      if (!prev || prev.state !== state || prev.phase !== phase || prev.agent !== agent) changed = true;
    }
    this._hookStateSaver?.schedule();
    if (changed) this._sendRunningStates();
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
    this._hookStateSaver?.schedule();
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
    // 不在 tmux 里的 running 没有活跃度可查，保活超时后同灯一样作废
    const stale = hook.state === 'running' && !hook.tmux && now - hook.ts > HOOK_RUNNING_TTL_MS;
    return { phase: stale ? 'unknown' : (hook.phase || 'unknown'), pane: hook.pane || null, agent: hook.agent || null };
  }

  humanInputAt(sessionId) {
    return this._humanInputAt.get(sessionId) || 0;
  }

  /**
   * daemon 消费 hook 事件时最先调用：事件是在某次改名之前触发的（报的还是旧名），把 tmuxSession 换成现在的名字，
   * 后面的红绿灯、绑定台账、消息投递、转给浏览器的 hook_event 才都落在改名后的会话上。
   */
  currentHookSession(evt) {
    if (evt?.tmuxSession) evt.tmuxSession = this._renames.current(evt.tmuxSession, Number(evt.timestamp));
    return evt;
  }

  /** daemon 消费 hook 事件时调用：记下「这个 tmux 会话在跑哪个对话」，变了就把列表重发（带 conversationId）。 */
  recordAgentBinding(evt) {
    if (this._bindings?.recordHookEvent(evt)) this._sendRunningStates();
  }

  consumeMigrationHook(evt) {
    return require('./terminal/migrate-to-zmx.mts').observeMigrationHook(evt, this._bindings);
  }

  async migrateToZmx(params) {
    const { MessagingError } = require('./messaging/protocol');
    if (this._terminalMigration) throw new MessagingError('migration_in_progress', '本机已有迁移命令正在执行');
    this._terminalMigration = true;
    const { drainHookEvents } = require('./daemon');
    const { getIpcDir, getLegacyIpcDir } = require('./ipc');
    const drain = () => {
      for (const dir of [getIpcDir(), getLegacyIpcDir()]) if (dir) drainHookEvents(dir, this);
    };
    try {
      return await require('./terminal/migrate-sessions.mts').runMigrations(params, {
        ledger: this._bindings, templates: loadConfig().agentRestore?.commands || {},
        hookInfo: key => {
          const info = this.hookInfo(key);
          return info && { ...info, timestamp: this._hookStates.get(key).ts };
        }, drain,
        committed: evt => {
          if (evt) this.updateHookState(evt.sessionId, evt.hookState || 'done', evt.tmuxSession, evt.timestamp, {
            hookEvent: evt.hookEvent, notificationType: evt.notificationType, pane: evt.tmuxPane, agent: evt.agent,
          });
          this._sendActiveSessions();
        },
      });
    } finally {
      this._terminalMigration = false;
    }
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

  isConnected() {
    return !!this._ws && this._ws.readyState === WebSocket.OPEN;
  }

  // 每个 tmux 会话最后一次窗格输出的时间（ms）。
  _readTmuxActivity() {
    const r = spawnTmuxSync(['list-windows', '-a', '-F', '#{window_activity}\t#{session_name}'], { encoding: 'utf8', timeout: 3000 });
    const activity = new Map();
    for (const line of (r.stdout || '').split('\n')) {
      const tab = line.indexOf('\t');
      if (tab < 0) continue;
      const name = line.slice(tab + 1);
      activity.set(name, Math.max(activity.get(name) ?? 0, Number(line.slice(0, tab)) * 1000));
    }
    return activity;
  }

  // Esc 打断或进程崩溃时可能收不到结束事件。工作中的 agent 一直在刷新动画，窗格静默就说明已经停了。
  // 转成 done 后不会因后续输出（如 attach 重绘）复亮，只有下一条 hook 才能重新点亮。
  _expireSilentHooks(now = Date.now()) {
    const running = [...this._hookStates.values()].filter(h => h.state === 'running' && h.tmux);
    if (running.length === 0) return;
    const activity = this._readTmuxActivity();
    // 不在 tmux 里的 running 会话再问 zmx（按屏幕内容有没有变算活跃度；zmx 没在用时是空表）
    const elsewhere = running.map(h => h.tmux).filter(name => !activity.has(name));
    if (elsewhere.length) {
      for (const [name, at] of terminal.zmxActivity(elsewhere)) activity.set(name, at);
    }
    for (const hook of running) {
      const lastSignal = Math.max(hook.ts, activity.get(hook.tmux) ?? 0);
      if (now - lastSignal > HOOK_SILENCE_LIMIT_MS) { hook.state = 'done'; hook.phase = 'unknown'; }
    }
  }

  // 扫描运行中会话，并合并 dashboard 分组归属（folderId）+ 红绿灯状态（isRunning）。
  // isRunning：true=运行中（红灯）/ false=空闲（绿灯）。每个会话都有该字段，都显示灯。
  _enrichedActiveSessions() {
    const scan = scanActiveSessionsWithTranscripts();
    // Polls and browser scans can run while a new pane still has the tmux server's cwd.
    const sessions = scan.sessions.filter(s => !this._startingWorkers.has(s.sessionId));
    // 同一个 tmux server 里被 kill 掉的会话从对话台账里摘掉（server 换了 = 崩溃，条目留着给恢复用）
    if (this._bindings) {
      this._bindings.reconcile(tmuxServerSnapshot());
      this._reconcileZmxBindings();
    }
    const assignments = sessionMeta.getAssignments();
    const now = Date.now();
    const enriched = sessions.map(s => {
      const base = { ...s, folderId: assignments[s.sessionId] || null };
      base.isRunning = this._computeIsRunning(s.sessionId, now);
      Object.assign(base, this._messagingFields(s, now), this._conversationFields(s), this._gitFields(s));
      return base;
    });
    // 缓存基础会话列表（不含 isRunning），供轻量状态轮询复用，避免高频重扫 tmux/jsonl
    this._lastEnrichedBase = sessions.map(s => ({ ...s, folderId: assignments[s.sessionId] || null }));
    this._refreshGitInfo(sessions, scan.transcripts);
    return enriched;
  }

  // zmx 会话的台账对账（agent-bindings.js 的 reconcileZmx）：会话不在了先标记、隔一阵再看仍不在才摘，
  // 关机途中先退出的 zmx 会话留给开机后的恢复（docs/terminal-backends.md「重启恢复」）。拿不到名单时不动。
  _reconcileZmxBindings() {
    const zmxAlive = terminal.zmxAliveSessions();
    if (zmxAlive) this._bindings.reconcileZmx(zmxAlive, { bootId: terminal.currentBootId() });
  }

  // 会话所在的 git 仓库 / 分支 / 链接工作树（docs/git-worktree-display.md）。只读上一次全量扫描存下的结果，
  // 绝不在这里读文件或起 git（2.5 秒的状态轮询也走这里）；不在 git 工作区里、或结果还没出来时不加字段。
  _gitFields(s) {
    const git = this._sessionGit.get(s.sessionId);
    return git ? { git } : {};
  }

  // 这个会话的 claude 对话记录：对话台账（hook 报上来的「这个 tmux 会话在跑哪个对话」）优先 —— 手动起名的会话只有它能对上；
  // 台账里没有的，用按 tmux 名配上的那份。台账说里面跑的不是 claude 时没有记录可读。
  _transcriptFor(s, transcripts) {
    const entry = this._bindings?.forActiveSession(s.sessionId, dashboardTmuxName, s.backend);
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
    return { phase: hook?.phase || 'unknown', agent: resolveAgent(hook, s.tool) };
  }

  // 这个会话里 agent 正在跑的对话 ID（崩溃后 `hare agents restore` 靠它接回）。没有绑定时不加字段。
  _conversationFields(s) {
    const entry = this._bindings?.forActiveSession(s.sessionId, dashboardTmuxName, s.backend);
    return entry ? { conversationId: entry.conversationId } : {};
  }

  // 全量重扫一轮 active_sessions（含 folderId）+ folders（文件夹树，含空文件夹）并下发。
  //   force=true（默认）：连上 relay、浏览器要列表（scan_active）、改名/分组操作之后 ——
  //     relay 不缓存 folders，新来的浏览器只能靠这一发拿到，必须无条件发。
  //   force=false：周期轮询与会话集合变化，各自只在内容变了时才发。从前 folders 跟着每一轮
  //     都发，文件夹几乎从不变，workbox 一天白发上千条。
  // 两条消息顺序固定：relay 靠先到的 active_sessions 给存量文件夹补登归属。
  _sendActiveSessions({ force = true } = {}) {
    try {
      const enriched = this._enrichedActiveSessions();
      this._reportActive(enriched, force);
      const folders = sessionMeta.listFolders();
      const foldersHash = JSON.stringify(folders);
      if (force || foldersHash !== this._lastFoldersHash) {
        this._lastFoldersHash = foldersHash;
        this._send({ type: 'folders', folders });
      }
    } catch {}
  }

  // 任何一条消息处理失败都只回一条 pty_error，绝不让异常冒出 ws 回调把 daemon 带走
  // （node-pty spawn 失败、tmux/文件操作抛错都走这里）。
  async _handleMessage(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    try {
      if (Object.hasOwn(docSync.DOC_SYNC_FIELDS, msg.type)) { this._docSync.handle(msg); return; }
      assertMessageFields(msg);
      if (msg.type === 'launch_worker') { await this._launchWorker(msg); return; }
      this._dispatch(msg);
    } catch (error) {
      console.error(`[ws-client] ${msg.type} failed:`, error.message);
      if (msg.type === 'list_agent_skills') {
        this._send({ type: 'agent_skills', requestId: msg.requestId, sessionId: msg.sessionId, ...errorFields(error) });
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
        action: ERROR_ACTIONS[msg.type] || msg.type,
        sessionId: isStr(msg.sessionId) ? msg.sessionId : undefined,
        ...errorFields(error),
      });
    }
  }

  async _launchWorker(msg) {
    // A replay on a new connection shares the outstanding launch and its eventual reply.
    if (this._startingWorkers.has(msg.sessionId)) return;
    const target = terminal.locateExisting(msg.sessionId);
    if (!target.exists) {
      this._startingWorkers.add(msg.sessionId);
      try {
        const argv = require('./terminal/codex-launch.mts').paneLocalCommand([msg.agent]);
        const started = await terminal.createShellSession(target.name, { cwd: msg.cwd, tool: msg.agent, argv: ['/usr/bin/env', ...argv] });
        if (!started.ok) throw new DaemonError('spawn_failed', started.error);
      } finally {
        this._startingWorkers.delete(msg.sessionId);
      }
    }
    this._send({ type: 'worker_launched', sessionId: msg.sessionId });
    this._sendActiveSessions();
  }

  _dispatch(msg) {
    if (msg.type === 'relay_hello') {
      this._relaySessionDelta = Array.isArray(msg.capabilities) && msg.capabilities.includes(SESSION_DELTA_CAPABILITY);
    }
    if (msg.type === 'inspect_worker') {
      this._send({ type: 'worker_presence', sessionId: msg.sessionId,
        exists: this._startingWorkers.has(msg.sessionId) || terminal.locateExisting(msg.sessionId).exists });
    } else if (msg.type === 'pty_open') {
      const { isNew } = this._pty.create(msg.sessionId, {
        cols: msg.cols, rows: msg.rows,
        command: msg.command,
        cwd: msg.cwd,
        // 输出按会话合批后再发（见 pty-output-batcher.js）；结束标记前先把残余发完
        onData: (data) => this._ptyOut.push(msg.sessionId, data),
        onExit: () => this._ptyOut.end(msg.sessionId),
      });
      // 新建 tmux/PTY 成功后立即全量重扫并广播 active_sessions：
      // Dashboard 启动按钮建的新会话无需等 60s 全量轮询或手动刷新页面，即可出现在侧栏。
      if (isNew) {
        this._sendActiveSessions({ force: false });
      }
    } else if (msg.type === 'pty_input') {
      const data = Buffer.from(msg.data, 'base64').toString();
      this._pty.write(msg.sessionId, data);
      // 有人在 dashboard 里打字：投递器 10 秒内不往这个会话粘贴（避免和人的草稿拼成一条）
      this._humanInputAt.set(msg.sessionId, Date.now());
      this._messaging?.onHumanInput(msg.sessionId);
    } else if (this._migration?.RELAY_TYPES.has(msg.type)) {
      this._migration.handleRelayMessage(msg);
    } else if (this._messaging?.RELAY_TYPES.has(msg.type)) {
      this._messaging.handleRelayMessage(msg);
    } else if (this._site && siteFiles.RELAY_TYPES.has(msg.type)) {
      this._site.handle(msg);
    } else if (msg.type === 'pty_resize') {
      this._pty.resize(msg.sessionId, msg.cols, msg.rows);
    } else if (msg.type === 'pty_scroll_bottom') {
      const action = 'scroll_to_bottom';
      try {
        this._pty.scrollToBottom(msg.sessionId);
      } catch (error) {
        console.error(`[ws-client] ${action} failed for ${msg.sessionId}:`, error.message);
        this._send({
          type: 'pty_error',
          browserId: msg.browserId,
          action,
          sessionId: msg.sessionId,
          ...errorFields(error),
        });
      }
    } else if (msg.type === 'pty_close') {
      // 断开浏览器连接，但保留 tmux session（claude 继续跑）
      this._pty.destroy(msg.sessionId);
    } else if (msg.type === 'pty_kill') {
      // 真正终止 claude 进程（kill tmux session）；用户主动停掉的会话不再参与崩溃恢复
      let name, backend;
      try {
        backend = this._bindings && terminal.locate(msg.sessionId).backend;
        name = this._pty.destroyWithTmux(msg.sessionId);
      } catch (error) {
        throw new DaemonError('stop_failed', error.message, { detail: error.message });
      }
      const receipt = { sessionId: msg.sessionId, requestId: msg.requestId, browserId: msg.browserId };
      this._send({ type: 'pty_killed', ...receipt });
      try {
        this._bindings?.removeSession(name, backend);
      } catch (error) {
        this._send({ type: 'pty_error', action: 'stop_terminal', ...receipt,
          code: 'stop_cleanup_failed', error: error.message, params: { detail: error.message } });
      }
      this._sendActiveSessions();
    } else if (msg.type === 'scan_history') {
      this._debouncedScanHistory();
    } else if (msg.type === 'scan_active') {
      this._sendActiveSessions();
    } else if (msg.type === 'list_dir') {
      this._listDir(msg.path, msg.requestId);
    } else if (msg.type === 'list_agent_skills') {
      void this._listAgentSkills(msg);
    } else if (msg.type === 'delete_session') {
      this._deleteSession(msg.sessionId);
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
      // 真改 tmux 会话名；成功后迁移分组归属（sessionId 会变成新名）
      const result = this._pty.renameTmuxSession(msg.sessionId, msg.newName);
      if (result.ok) {
        this._renames.record(result.oldTmuxName, result.newTmuxName);
        this._renameHookState(result.oldTmuxName, result.newTmuxName);
        this._bindings?.rename(result.oldTmuxName, result.newTmuxName, terminal.backendOfSession(result.newTmuxName));
        if (result.newTmuxName && result.newTmuxName !== msg.sessionId) {
          if (this._humanInputAt.has(msg.sessionId)) {
            this._humanInputAt.set(result.newTmuxName, this._humanInputAt.get(msg.sessionId));
            this._humanInputAt.delete(msg.sessionId);
          }
          this._messaging?.rename(msg.sessionId, result.newTmuxName);
          sessionMeta.reassignSession(msg.sessionId, result.newTmuxName);
          // 告知 relay 真实的新名，让会话归属台账跟着迁移（relay 无法自行推算 tmux 清洗后的名字）
          this._send({
            type: 'session_renamed',
            oldSessionId: msg.sessionId,
            newSessionId: result.newTmuxName,
          });
        }
        this._sendActiveSessions();
      } else {
        this._send({ type: 'rename_error', sessionId: msg.sessionId, error: result.error, ...(result.code ? { code: result.code } : {}), ...(result.params ? { params: result.params } : {}) });
      }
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

  async _listAgentSkills({ requestId, sessionId }) {
    const reply = { type: 'agent_skills', requestId, sessionId };
    try {
      // 浏览器提供的 cwd、harness 不能用来选择要读的文件。取当前窗格目录，hook 有证据时优先于启动命令。
      const dashboardName = dashboardTmuxName(sessionId);
      const sessions = terminal.listSessions();
      const live = sessions.find(s => s.sessionIdPrefix === sessionId) ?? sessions.find(s => s.tmuxName === dashboardName);
      if (!live) { this._send({ ...reply, code: 'session_not_found' }); return; }
      if (!path.isAbsolute(live.cwd)) { this._send({ ...reply, code: 'path_not_absolute' }); return; }
      const last = this._lastEnrichedBase.find(s => s.sessionId === sessionId);
      const tool = last ? last.tool : inferActiveSessionTool(sessionId, live.startCommand);
      const agent = resolveAgent(this.hookInfo(sessionId), tool);
      const harness = agent === 'unknown' ? tool : agent;
      const { listAgentSkills } = require('./agent-skills.mts');
      const skills = await listAgentSkills(harness, live.cwd);
      this._send({ ...reply, skills });
    } catch {
      // Parser diagnostics can quote the daemon user's private configuration.
      this._send({ ...reply, code: 'agent_skills_read_failed' });
    }
  }

  // debounce：多个浏览器同时请求 scan_history 时只执行一次
  _debouncedScanHistory() {
    if (this._scanDebounce) return;
    this._scanDebounce = setTimeout(() => {
      this._scanDebounce = null;
      scanSessionHistory().then(sessions => {
        this._send({ type: 'session_history', sessions });
      });
    }, 200);
  }

  // 回执的 path 原样带回请求里的值：relay 按它把回执配对回发起的浏览器
  _listDir(dirPath, requestId) {
    const target = dirPath || os.homedir();
    const reply = extra => this._send({ type: 'dir_entries', path: dirPath, directory: target, requestId, ...extra });
    try {
      if (isBlockedPath(realPathDeep(target), loadConfig().fileAccess || {})) {
        reply({ entries: [], error: 'Access denied', code: 'access_denied' });
        return;
      }
      reply({ entries: listDir(target) });
    } catch (e) {
      const code = { ENOENT: 'file_not_found', ENOTDIR: 'not_a_directory', EPERM: 'access_denied', EACCES: 'access_denied' }[e.code] || 'directory_read_failed';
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
      if (isBlockedPath(resolved, access)) {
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
      reply({ error: e.message, ...(codeOf(e) ? { code: codeOf(e), params: paramsOf(e) } : {}) });
    }
  }

  /** 项目文档清单（docs/project-docs.md）。回执原样带回 requestId，relay 按它配对回发起的浏览器。 */
  async _listProjectDocs(msg) {
    const reply = (extra) => this._send({ type: 'project_docs', requestId: msg.requestId, cwd: msg.cwd, ...extra });
    try {
      const { root, git } = await projectDocs.resolveProjectRoot(msg.cwd);
      reply(await projectDocs.listProjectDocs({ root, git, access: loadConfig().fileAccess || {} }));
    } catch (e) {
      reply({ error: e.message, ...(codeOf(e) ? { code: codeOf(e), params: paramsOf(e) } : {}) });
    }
  }

  /** 文档引用的图片 / 样式 / 脚本：项目根由 cwd 现算（不信浏览器报的根），只给读根里面的。 */
  async _readProjectAsset(msg) {
    const reply = (extra) => this._send({ type: 'project_asset', requestId: msg.requestId, cwd: msg.cwd, path: msg.path, ...extra });
    try {
      const { root } = await projectDocs.resolveProjectRoot(msg.cwd);
      reply(projectDocs.readProjectAsset({ root, path: msg.path, access: loadConfig().fileAccess || {} }));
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

  async _deleteSession(sessionId) {
    try {
      invalidateHistoryCache();
      const sessions = await scanSessionHistory();
      const target = sessions.find(s => s.sessionId === sessionId);
      if (!target) throw new DaemonError('file_not_found', '历史文件不存在');
      if (this._bindings) this._bindings.deleteHistory(sessionId, target.filePath);
      else fs.unlinkSync(target.filePath);
    } catch (error) {
      const failure = error instanceof DaemonError ? error :
        new DaemonError('history_delete_failed', `删除历史失败：${error.message}`, { detail: error.message });
      this._send({ type: 'pty_error', action: 'delete_session', sessionId, ...errorFields(failure) });
      return;
    }
    invalidateHistoryCache();
    this._send({ type: 'session_deleted', sessionId });
    this._send({ type: 'session_history', sessions: await scanSessionHistory() });
  }

  // ── 客户端心跳：主动检测 relay 是否存活 ─────────────────────
  _startClientHeartbeat() {
    this._stopClientHeartbeat();
    this._lastPong = Date.now();
    this._pingTimer = setInterval(() => {
      if (!this._ws || this._ws.readyState !== WebSocket.OPEN) return;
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
      const diskPaths = [this._defaultWorkDir || home, home, ...loadConfig().stats.diskPaths];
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
    this._activePoller = setInterval(() => this._pollActiveOnce(), ACTIVE_POLL_INTERVAL);
    this._startStatusPoller();
  }

  // 60 秒一轮的全量扫描。先作废 git 缓存：切分支、新建 / 删除工作树没有事件可听，靠这一轮重新问 git，
  // 所以会话行上的分支 / 工作树标记最迟一分钟跟上。问 git 是异步的，结果变了再补发一次（_refreshGitInfo）。
  _pollActiveOnce() {
    invalidateGitInfo();
    this._sendActiveSessions({ force: false });
  }

  // 轻量状态轮询：高频（2.5s）只刷新红绿灯 isRunning，不重新扫描 tmux/jsonl。
  // 复用上一轮全量扫描缓存的会话列表（_lastEnrichedBase），逐个会话从内存里的 _hookStates
  // 重算 isRunning。仅当某会话 isRunning 发生变化时才重发 active_sessions。
  // 为什么保留这个轮询：hook 状态变化大多由 updateHookState 主动触发重发，但窗格静默和
  // 保活超时是「被动」状态变化，没有触发点，只能靠这个轮询捕获并刷新。
  // 无状态会话不写 isRunning 字段（与 _enrichedActiveSessions 保持一致），前端据此不显示灯。
  // 注意：复用同一个 _sessionSender，与慢速全量 poller 不冲突——两者算出的
  // hash 结构一致，谁先发都会更新 hash，后者发现无变化自然跳过。
  _startStatusPoller() {
    this._stopStatusPoller();
    this._statusPoller = setInterval(() => this._pollStatusOnce(), STATUS_POLL_INTERVAL);
  }

  // 当前 tmux 会话集合的签名（会话名排序后拼接）。只做一次 `tmux list-panes`，用于廉价检测
  // 「会话集合是否发生增删」。抽成独立方法便于单测注入替身。
  _currentTmuxSignature() {
    return [...getTmuxSessions().map(t => t.tmuxName), ...terminal.zmxSessionNames()].sort().join('|');
  }

  // 一次状态轮询：先廉价检测 tmux 会话集合是否变化——新建/退出的会话（含在开发机终端里
  // 裸跑的 claude、非 Dashboard 启动的会话）借此在 ≤2.5s 内被发现，无需等 60s 全量轮询或
  // 手动刷新页面。集合未变时，退回原有「纯内存重算红绿灯」逻辑（零 IO），仅刷新 isRunning。
  _pollStatusOnce() {
    // 有「看到不在了、还没确认」的 zmx 台账条目时每轮都对一次账，用户关掉的会话十来秒内就从台账里摘掉
    if (this._bindings?.hasUnconfirmedZmxGone()) this._reconcileZmxBindings();
    const tmuxSig = this._currentTmuxSignature();
    if (tmuxSig !== this._lastTmuxSig) {
      this._lastTmuxSig = tmuxSig;
      this._sendActiveSessions({ force: false }); // 内部全量重扫 tmux+jsonl，有变化才广播
      return;
    }
    const now = Date.now();
    this._expireSilentHooks(now);
    this._sendRunningStates(now);
  }

  // 用上一轮全量扫描的会话列表重算红绿灯，变了才发 active_sessions（纯内存，不碰 tmux/jsonl）。
  _sendRunningStates(now = Date.now()) {
    const base = this._lastEnrichedBase;
    if (!base || base.length === 0) return; // 还没有过全量扫描，跳过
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
    this._hookStateSaver?.flush();
    this._reconnectEnabled = false;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    this._stopActiveSessionPoller();
    this._stopClientHeartbeat();
    this._stopStatsReporter();
    if (this._stats.agentTimer) { clearInterval(this._stats.agentTimer); this._stats.agentTimer = null; }
    if (this._scanDebounce) clearTimeout(this._scanDebounce);
    this._ptyOut.clear();
    if (this._ws) this._ws.close();
  }
}

module.exports = {
  WsClient,
  scanSessionHistory,
  scanActiveSessions,
  scanActiveSessionsWithTranscripts,
  getTmuxSessions,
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
