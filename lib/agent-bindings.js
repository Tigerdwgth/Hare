// lib/agent-bindings.js
// 对话绑定台账：tmux 会话名 → 这个会话里的 agent 当时在跑的对话（docs 见 README「崩溃恢复后接回 agent 对话」）。
//
// 为什么要它（2026-11-19 事故）：tmux server 被误杀后 resurrect 只按存档里的裸命令 `claude` / `codex` 重建，
// agent 全部以新对话启动。hook 事件里每轮都带 session_id（对话 ID）+ tmux 会话名 + 窗格 + agent，
// 但 evt 文件被 daemon 消费即删，没有任何地方记下「哪个会话在跑哪个对话」。这里把它落盘。
//
// 数据来源：daemon 消费 hooks/status.js 写的 evt（drainHookEvents → recordHookEvent）。三家的对话 ID：
//   claude：hook stdin 的 session_id（官方 hooks 文档 Common input fields），`claude --resume <id>` 接回；
//   codex：hook stdin 的 session_id（官方 hooks 文档："Current Codex session id"），`codex resume <id>` 接回；
//   opencode：插件事件的 properties.sessionID（hooks/opencode-status.mjs 转成 session_id），`opencode --session <id>`。
//
// 写盘：记录最新事件时刻，原子写 + 0600（里面有 cwd 与对话 ID）。
//
// 「结束」标记：收到某对话的 SessionEnd 就把条目标成 ended，恢复时跳过。能收到 SessionEnd 说明 agent 退出时
// 它的窗格还在 —— 是人主动退出（/exit、Ctrl-D、/clear 换了对话）。tmux server 被杀时 hook 的 worker 查不到
// tmux 会话名（status.js currentTmuxSession 失败即不写 evt），所以崩溃不会把条目标成结束。
//
// 「会话被删」：同一个 tmux server（server pid 相同）里会话消失了 = 有人 kill-session，条目删掉；
// server 换了（崩溃重建）时旧条目原样保留，正是恢复要用的。
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { getBaseDir } = require('./paths');
const { writeFileAtomic } = require('./atomic-file');

const FILE_NAME = 'agent-bindings.json';
const AGENTS = new Set(['claude', 'codex', 'opencode']);
// 对话 ID 会被拼进送往 shell 的命令行，只收这几类字符（UUID、ses_xxx、line-agent-123 都在内）
const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// zmx 会话的窗格 id 前缀（lib/terminal/zmx-backend.mts 的 PANE_PREFIX；这里不 require 它，免得台账连着整套终端后端加载）
const ZMX_PANE_PREFIX = 'zmx:';
// zmx 会话不在了之后，过多久再看一眼仍不在才算「用户关掉的」（见 reconcileZmx）
const ZMX_GONE_CONFIRM_MS = 10_000;

const isZmxEntry = (entry) => String(entry?.tmuxPane || '').startsWith(ZMX_PANE_PREFIX);
// A reboot can reuse a PID. The server that observed the hook must already have existed when it fired.
const sameTmuxServer = (entry, snapshot) => snapshot && entry.serverPid === snapshot.serverPid &&
  !(snapshot.startedAt && entry.seenAt && entry.seenAt < snapshot.startedAt);

function getBindingsPath() {
  return path.join(getBaseDir(), FILE_NAME);
}

function isValidConversationId(id) {
  return typeof id === 'string' && CONVERSATION_ID_RE.test(id);
}

const fileIdentity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

/** Only a missing file represents a new ledger. */
function loadBindings(file = getBindingsPath()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const isTable = (table) => table !== null && typeof table === 'object' && !Array.isArray(table)
      && Object.values(table).every(entry => entry && typeof entry === 'object' && !Array.isArray(entry));
    if (!parsed || !isTable(parsed.sessions) || (parsed.version !== 1 && (parsed.version !== 2 || !isTable(parsed.zmxSessions)))) {
      throw new SyntaxError('Invalid binding ledger format');
    }
    if (parsed.version === 1) {
      const sessions = Object.fromEntries(Object.entries(parsed.sessions).filter(([, e]) => !isZmxEntry(e)));
      const zmxSessions = Object.fromEntries(Object.entries(parsed.sessions).filter(([, e]) => isZmxEntry(e)));
      return { version: 1, sessions, zmxSessions };
    }
    const undo = parsed.pendingHistoryDeletion;
    if (undo !== undefined) {
      if (!undo || typeof undo.filePath !== 'string' || typeof undo.identity !== 'string'
        || !isTable(undo.sessions) || !isTable(undo.zmxSessions)) throw new SyntaxError('Invalid pending history deletion');
      let stat;
      try { stat = fs.lstatSync(undo.filePath, { bigint: true }); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (stat && fileIdentity(stat) === undo.identity) {
        parsed.sessions = { ...parsed.sessions, ...undo.sessions };
        parsed.zmxSessions = { ...parsed.zmxSessions, ...undo.zmxSessions };
      }
    }
    return parsed;
  } catch (cause) {
    if (cause.code === 'ENOENT') return { version: 2, sessions: {}, zmxSessions: {} };
    throw new Error(`Cannot load binding ledger ${file}: ${cause.message}`, { cause });
  }
}

/** Only the daemon owns the ledger. Keep bytes it cannot interpret for manual recovery. */
function openDaemonBindingLedger(log) {
  const file = getBindingsPath();
  try {
    return createBindingLedger({ file });
  } catch (error) {
    if (!(error.cause instanceof SyntaxError)) throw error;
    const archive = `${file}.bad-${randomUUID()}`;
    fs.renameSync(file, archive);
    const warning = `[HARE_BINDINGS_ARCHIVED] ${error.message}. 原台账已移到 / Original ledger saved to ${archive}`;
    log(warning);
    console.error(warning);
    return createBindingLedger({ file });
  }
}

/**
 * @param {{
 *   file?: string,
 *   paneInfo?: (paneId: string) => ({ paneIndex: string, serverPid: number, session: string } | null),
 *   now?: () => number,
 * }} [opts] paneInfo：查窗格的 window.pane 序号与 tmux server pid（daemon 里走真 tmux，见 tmuxPaneInfo；
 *   `zmx:` 开头的窗格 id 归 zmx 后端，见 lib/terminal）
 */
function createBindingLedger({ file = getBindingsPath(), paneInfo = terminalPaneInfo, now = Date.now } = {}) {
  const data = loadBindings(file);
  const tmux = Object.assign(Object.create(null), data.sessions);
  const zmx = Object.assign(Object.create(null), data.zmxSessions);
  const unseenSinceStartup = new Set(Object.values(zmx).map(entry => entry.tmuxPane));
  const table = backend => backend === 'zmx' ? zmx : tmux;
  const get = (name, backend) => backend ? table(backend)[name] : tmux[name] || zmx[name];

  let seenAtDirty = false;
  function save(pendingHistoryDeletion) {
    writeFileAtomic(file,
      `${JSON.stringify({ version: 2, sessions: tmux, zmxSessions: zmx, pendingHistoryDeletion }, null, 2)}\n`, { mode: 0o600 });
    seenAtDirty = false;
  }
  if (data.version === 1 || data.pendingHistoryDeletion) save();

  /** 把同一个对话从别的会话摘掉：一个对话同一时刻只在一个窗格里，按最新的为准（防止恢复时两处都接回）。 */
  function dropConversationElsewhere(sessions, conversationId, keepEntry) {
    let changed = false;
    for (const [name, entry] of Object.entries(sessions)) {
      if (entry !== keepEntry && entry.conversationId === conversationId) {
        delete sessions[name];
        changed = true;
      }
    }
    return changed;
  }

  /**
   * daemon 消费 hook 事件时调用。返回台账是否变了（变了才写盘）。
   * @param {{ hookEvent?, sessionId?, tmuxSession?, tmuxPane?, agent?, cwd?, timestamp? }} evt
   */
  function recordHookEvent(evt) {
    const name = evt?.tmuxSession;
    const conversationId = evt?.sessionId;
    if (!name || !AGENTS.has(evt.agent) || !isValidConversationId(conversationId)) return false;
    const firedAt = Number(evt.timestamp) || now();
    const sessions = isZmxEntry(evt) ? zmx : tmux;
    const prev = sessions[name];
    const recovered = zmx[name];
    if (sessions === tmux && recovered?.conversationId === conversationId && firedAt <= recovered.seenAt) return false;
    // hook 的 worker 是异步落盘的：比当前绑定更早触发的事件不能改它
    if (prev && (firedAt < prev.seenAt || (prev.endedAt && firedAt <= prev.endedAt))) return false;

    if (evt.hookEvent === 'SessionEnd') {
      if (!prev || prev.conversationId !== conversationId || prev.endedAt) return false;
      prev.endedAt = firedAt;
      prev.seenAt = firedAt;
      prev.updatedAt = now();
      save();
      return true;
    }

    const sameConversation = prev && !prev.endedAt && prev.conversationId === conversationId && prev.agent === evt.agent;
    // A tool can run its hook in a different directory. Keep the session's
    // directory until it starts again or recovery reads its saved record.
    const knownCwd = sameConversation ? prev.cwd : '';
    const hookCwd = typeof evt.cwd === 'string' && path.isAbsolute(evt.cwd) ? evt.cwd : '';
    const cwd = evt.hookEvent === 'SessionStart' && hookCwd ? hookCwd : knownCwd || hookCwd;
    const same = sameConversation && prev.cwd === cwd && prev.tmuxPane === (evt.tmuxPane || prev.tmuxPane);
    if (same) {
      if (prev.seenAt !== firedAt) {
        prev.seenAt = firedAt;
        seenAtDirty = true;
      }
      return false;
    }

    const entry = {
      agent: evt.agent,
      conversationId,
      cwd,
      tmuxPane: evt.tmuxPane || prev?.tmuxPane || '',
      paneIndex: prev?.paneIndex || '',
      serverPid: prev?.serverPid || 0,
      ...(prev?.resurrectPane && { resurrectPane: prev.resurrectPane }),
      seenAt: firedAt,
      updatedAt: now(),
    };
    // 窗格换了（或第一次见）才查一次 tmux：窗格编号重启后会变，恢复时靠 window.pane 序号找回位置
    if (entry.tmuxPane && (entry.tmuxPane !== prev?.tmuxPane || !entry.serverPid)) {
      const info = paneInfo(entry.tmuxPane);
      if (info && info.session === name) {
        unseenSinceStartup.delete(entry.tmuxPane);
        entry.paneIndex = info.paneIndex;
        entry.serverPid = info.serverPid;
      }
    }
    sessions[name] = entry;
    dropConversationElsewhere(tmux, conversationId, entry);
    dropConversationElsewhere(zmx, conversationId, entry);
    save();
    return true;
  }

  /** 会话改名：条目跟着迁到新名下。 */
  function rename(oldName, newName, backend = 'tmux') {
    const sessions = table(backend);
    if (!oldName || !newName || oldName === newName || !sessions[oldName]) return false;
    sessions[newName] = sessions[oldName];
    delete sessions[oldName];
    save();
    return true;
  }

  /** 用户从 Dashboard 停掉了这个 tmux 会话：它不会再被恢复，条目删掉。 */
  function removeSession(name, backend = 'tmux') {
    const sessions = table(backend);
    if (!name || !sessions[name]) return false;
    delete sessions[name];
    save();
    return true;
  }

  /** tmux → zmx 后续的对账 / 恢复必须只读到新后端。新会话已发布恢复标签，两张表一次原子写。 */
  function moveToZmx(name, real, createdAt) {
    const source = tmux[name];
    const migratedAt = now();
    zmx[name] = {
      ...source, tmuxPane: ZMX_PANE_PREFIX + real, paneIndex: '0.0', serverPid: 0, seenAt: createdAt, updatedAt: migratedAt,
      resurrectPane: { session: name, paneIndex: source.paneIndex, migratedAt },
    };
    delete tmux[name];
    save();
  }

  function setRecoveryCwd(name, backend, cwd) {
    const entry = table(backend)[name];
    if (entry.cwd === cwd) return;
    entry.cwd = cwd;
    entry.updatedAt = now();
    save();
  }

  // The durable migration journal saves the previous binding before replacing both
  // sides. A disk error must also leave the daemon's live ledger unchanged.
  function replaceMigrationBindings(name, source, target) {
    const beforeSource = tmux[name];
    const beforeTarget = zmx[name];
    const put = (entries, value) => {
      if (value) entries[name] = value;
      else delete entries[name];
    };
    put(tmux, source);
    put(zmx, target);
    try {
      save();
    } catch (error) {
      put(tmux, beforeSource);
      put(zmx, beforeTarget);
      throw error;
    }
  }

  /** The unlink commits the deletion. Readers can undo the prepared ledger until that inode is gone. */
  function deleteHistory(conversationId, filePath) {
    const bindingsFor = sessions => Object.fromEntries(Object.entries(sessions).filter(([, entry]) => entry.conversationId === conversationId));
    const sessions = bindingsFor(tmux);
    const zmxSessions = bindingsFor(zmx);
    if (!Object.keys(sessions).length && !Object.keys(zmxSessions).length) return fs.unlinkSync(filePath);
    const identity = fileIdentity(fs.lstatSync(filePath, { bigint: true }));
    dropConversationElsewhere(tmux, conversationId);
    dropConversationElsewhere(zmx, conversationId);
    let prepared = false;
    try {
      save({ filePath, identity, sessions, zmxSessions });
      prepared = true;
      fs.unlinkSync(filePath);
    } catch (err) {
      Object.assign(tmux, sessions);
      Object.assign(zmx, zmxSessions);
      if (prepared) save();
      throw err;
    }
  }

  /**
   * 按 tmux 当前的会话列表清掉「同一个 server 里被 kill 掉的会话」。server 换了的条目不动（那是崩溃，留着恢复）。
   * @param {{ serverPid: number, startedAt?: number, names: string[] } | null} snapshot 拿不到（tmux 没在跑）时传 null，什么都不做
   */
  function reconcile(snapshot) {
    if (!snapshot || !snapshot.serverPid || !snapshot.names?.length) return false;
    const alive = new Set(snapshot.names);
    let changed = false;
    for (const [name, entry] of Object.entries(tmux)) {
      if (sameTmuxServer(entry, snapshot) && !alive.has(name)) {
        delete tmux[name];
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  /**
   * zmx 会话的条目（窗格 id 是 `zmx:<zmx 会话名>`，改名不影响它）。zmx 每个会话一个守护进程，没有 tmux 那种
   * 「server 换了 = 崩溃」的判据，这里改用「daemon 亲眼看着它没了」+ 开机标识（docs/terminal-backends.md「重启恢复」）：
   *   - 本次 daemon 已经见过的会话首次消失：只记下 zmxGoneAt / zmxGoneBoot（这次开机的标识），不删 —— 关机时 zmx 的守护进程
   *     可能比 daemon 先退出，这一眼看到的是关机，不是用户关了它；
   *   - 同一个 daemon 再看一眼、距第一次已过 ZMX_GONE_CONFIRM_MS 仍不在：确认是这次开机里被结束的（用户关掉 / exit），删掉；
   *   - 会话又出现了（重启恢复建回来了）：清掉标记。
   * 没被标记过就消失的（daemon 没在跑时没了）、标记于上一次开机的（关机途中看到的），留给 daemon 启动时的恢复
   * （lib/terminal/zmx-restore.mts）。
   * @param {Set<string>} aliveZmxNames 还活着的 zmx 会话名
   * @param {{ bootId: string }} boot 这次开机的标识（lib/terminal/proc.mts 的 bootId）
   */
  function reconcileZmx(aliveZmxNames, { bootId }) {
    let changed = false;
    const at = now();
    for (const [name, entry] of Object.entries(zmx)) {
      const alive = aliveZmxNames.has(entry.tmuxPane.slice(ZMX_PANE_PREFIX.length));
      if (alive) unseenSinceStartup.delete(entry.tmuxPane);
      // An absent socket for a loaded binding can mean startup skipped recovery.
      // Only a disappearance already recorded on this boot survives a daemon restart.
      if (alive || (unseenSinceStartup.has(entry.tmuxPane) && entry.zmxGoneBoot !== bootId)) {
        if (entry.zmxGoneAt) {
          delete entry.zmxGoneAt;
          delete entry.zmxGoneBoot;
          changed = true;
        }
      } else if (!entry.zmxGoneAt || entry.zmxGoneBoot !== bootId) {
        entry.zmxGoneAt = at;
        entry.zmxGoneBoot = bootId;
        changed = true;
      } else if (at - entry.zmxGoneAt >= ZMX_GONE_CONFIRM_MS) {
        delete zmx[name];
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  /** 有没有「看到不在了、还没确认」的 zmx 条目（有就让 daemon 的状态轮询多对一次账，不必等 60 秒的全量扫描）。 */
  function hasUnconfirmedZmxGone() {
    return Object.values(zmx).some(e => e.zmxGoneAt);
  }

  /**
   * 对话迁到了别的机器（docs/agent-tasks.md 5.6 节）：条目标 migratedTo，`agents restore` 跳过它。
   * 源 tmux 会话随后被关掉、条目随 reconcile 消失；关会话失败时这个标记仍挡住崩溃恢复把它拉起来。
   */
  function markMigrated(name, migratedTo, backend) {
    const entry = get(name, backend);
    if (!entry) return false;
    entry.migratedTo = { machineId: migratedTo.machineId, migrationId: migratedTo.migrationId, at: now() };
    entry.updatedAt = now();
    save();
    return true;
  }

  /** active_sessions 用：列表里的 sessionId → 台账条目。手动会话的 sessionId 就是 tmux 名，自建会话是 cc- 前缀去掉后的名字。 */
  function forActiveSession(sessionId, dashboardTmuxName, backend = 'tmux') {
    const sessions = table(backend);
    const entry = sessions[sessionId] || (dashboardTmuxName && sessions[dashboardTmuxName(sessionId)]);
    return entry && !entry.endedAt && !entry.migratedTo ? entry : null;
  }

  return {
    file,
    get: (name, backend) => get(name, backend) || null,
    all: (backend) => backend ? { ...table(backend) } : { ...zmx, ...tmux },
    recordHookEvent, rename, removeSession, moveToZmx, setRecoveryCwd, replaceMigrationBindings, deleteHistory, reconcile, reconcileZmx, hasUnconfirmedZmxGone,
    forActiveSession, markMigrated,
    flushSeenAt: () => { if (seenAtDirty) save(); },
  };
}

/** 窗格在哪：按窗格 id 分派到它所属的终端后端（tmux 的 %12 走下面的 tmuxPaneInfo）。 */
function terminalPaneInfo(paneId) {
  return require('./terminal/index.mts').paneLocation(paneId);
}

/** 真 tmux：窗格的 window.pane 序号、所属会话与 server pid。 */
function tmuxPaneInfo(paneId) {
  const { runTmux } = require('./pty-manager');
  const r = runTmux(['display-message', '-p', '-t', paneId, '#{pid}\t#{session_name}\t#{window_index}.#{pane_index}'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const [pid, session, paneIndex] = (r.stdout || '').trim().split('\t');
  return session ? { serverPid: Number(pid) || 0, session, paneIndex } : null;
}

/** 真 tmux：server pid + 全部会话名；tmux 没在跑时 null。 */
function tmuxServerSnapshot() {
  const { runTmux } = require('./pty-manager');
  const r = runTmux(['list-sessions', '-F', '#{pid}\t#{start_time}\t#{session_name}'], { encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout) return null;
  const names = [];
  let serverPid = 0;
  let startedAt = 0;
  for (const line of r.stdout.trim().split('\n')) {
    const [pid, started, ...name] = line.split('\t');
    serverPid = Number(pid);
    startedAt = Number(started) * 1000;
    names.push(name.join('\t'));
  }
  return names.length ? { serverPid, startedAt, names } : null;
}

module.exports = {
  AGENTS, ZMX_PANE_PREFIX, ZMX_GONE_CONFIRM_MS, getBindingsPath, loadBindings, createBindingLedger, openDaemonBindingLedger, isValidConversationId, isZmxEntry,
  tmuxPaneInfo, tmuxServerSnapshot, sameTmuxServer,
};
