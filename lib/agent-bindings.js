// Persistent agent conversation bindings for Hare zmx sessions.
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
function getBindingsPath() {
  return path.join(getBaseDir(), FILE_NAME);
}

function isValidConversationId(id) {
  return typeof id === 'string' && CONVERSATION_ID_RE.test(id);
}

const fileIdentity = stat => `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;

/** Only a missing file represents a new ledger. */
function readBindings(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const isTable = (table) => table !== null && typeof table === 'object' && !Array.isArray(table)
      && Object.values(table).every(entry => entry && typeof entry === 'object' && !Array.isArray(entry));
    if (!parsed || !isTable(parsed.sessions) || ![1, 2, 3].includes(parsed.version) || (parsed.version === 2 && !isTable(parsed.zmxSessions))) {
      throw new SyntaxError('Invalid binding ledger format');
    }
    const undo = parsed.pendingHistoryDeletion;
    if (undo !== undefined) {
      if (!undo || typeof undo.filePath !== 'string' || typeof undo.identity !== 'string'
        || !isTable(undo.sessions) || (parsed.version === 2 && !isTable(undo.zmxSessions))) throw new SyntaxError('Invalid pending history deletion');
      let stat;
      try { stat = fs.lstatSync(undo.filePath, { bigint: true }); }
      catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (stat && fileIdentity(stat) === undo.identity) {
        parsed.sessions = { ...parsed.sessions, ...undo.sessions };
        if (parsed.version === 2) parsed.zmxSessions = { ...parsed.zmxSessions, ...undo.zmxSessions };
      }
    }
    if (parsed.version === 3 && !Object.values(parsed.sessions).every(isZmxEntry)) throw new SyntaxError('Invalid zmx pane in binding ledger');
    return parsed;
  } catch (cause) {
    if (cause.code === 'ENOENT') return { version: 2, sessions: {}, zmxSessions: {} };
    throw new Error(`Cannot load binding ledger ${file}: ${cause.message}`, { cause });
  }
}

function normalizeBindings(file) {
  const data = readBindings(file);
  const discarded = data.version === 2 ? Object.entries(data.sessions) : [];
  const entries = data.version === 2 ? data.zmxSessions : data.sessions;
  const sessions = Object.create(null);
  let needsSave = data.version !== 2 || !!data.pendingHistoryDeletion;
  for (const [name, entry] of Object.entries(entries)) {
    if (!isZmxEntry(entry)) {
      discarded.push([name, entry]);
      continue;
    }
    const { paneIndex, serverPid, resurrectPane, ...binding } = entry;
    if (paneIndex !== undefined || serverPid !== undefined || resurrectPane !== undefined) needsSave = true;
    sessions[name] = binding;
  }
  return { version: data.version, sessions, discarded, needsSave };
}

function loadBindings(file = getBindingsPath()) {
  const { version, sessions } = normalizeBindings(file);
  return { version, sessions: { ...sessions } };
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

function createBindingLedger({ file = getBindingsPath(), now = Date.now } = {}) {
  const { sessions, discarded, needsSave } = normalizeBindings(file);
  const unseenSinceStartup = new Set(Object.values(sessions).map(entry => entry.tmuxPane));
  let seenAtDirty = false;
  function save(pendingHistoryDeletion) {
    writeFileAtomic(file,
      `${JSON.stringify({ version: 2, sessions: {}, zmxSessions: sessions, pendingHistoryDeletion }, null, 2)}\n`, { mode: 0o600 });
    seenAtDirty = false;
  }
  if (discarded.length) {
    // CLI callers can also open the ledger before the daemon. Preserve the audit trail before replacing it.
    const lines = discarded.map(([session, { agent, conversationId }]) =>
      `[${new Date().toISOString()}] Discarding tmux binding ${JSON.stringify({ session, agent, conversationId })}\n`);
    fs.appendFileSync(path.join(path.dirname(file), 'daemon.log'), lines.join(''), { mode: 0o600 });
  }
  if (needsSave || discarded.length) save();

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
    if (!name || !isZmxEntry(evt) || !AGENTS.has(evt.agent) || !isValidConversationId(conversationId)) return false;
    const firedAt = Number(evt.timestamp) || now();
    const prev = sessions[name];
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
      seenAt: firedAt,
      updatedAt: now(),
    };
    sessions[name] = entry;
    dropConversationElsewhere(sessions, conversationId, entry);
    save();
    return true;
  }

  /** 会话改名：条目跟着迁到新名下。 */
  function rename(oldName, newName) {
    if (!oldName || !newName || oldName === newName || !sessions[oldName]) return false;
    sessions[newName] = sessions[oldName];
    delete sessions[oldName];
    save();
    return true;
  }

  /** 用户从 Dashboard 停掉了这个 zmx 会话：它不会再被恢复，条目删掉。 */
  function removeSession(name) {
    if (!name || !sessions[name]) return false;
    delete sessions[name];
    save();
    return true;
  }

  function setRecoveryCwd(name, cwd) {
    const entry = sessions[name];
    if (entry.cwd === cwd) return;
    entry.cwd = cwd;
    entry.updatedAt = now();
    save();
  }

  /** The unlink commits the deletion. Readers can undo the prepared ledger until that inode is gone. */
  function deleteHistory(conversationId, filePath) {
    const removed = Object.fromEntries(Object.entries(sessions).filter(([, entry]) => entry.conversationId === conversationId));
    if (!Object.keys(removed).length) return fs.unlinkSync(filePath);
    const identity = fileIdentity(fs.lstatSync(filePath, { bigint: true }));
    dropConversationElsewhere(sessions, conversationId);
    let prepared = false;
    try {
      save({ filePath, identity, sessions: {}, zmxSessions: removed });
      prepared = true;
      fs.unlinkSync(filePath);
    } catch (err) {
      Object.assign(sessions, removed);
      if (prepared) save();
      throw err;
    }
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
    for (const [name, entry] of Object.entries(sessions)) {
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
        delete sessions[name];
        changed = true;
      }
    }
    if (changed) save();
    return changed;
  }

  /** 有没有「看到不在了、还没确认」的 zmx 条目（有就让 daemon 的状态轮询多对一次账，不必等 60 秒的全量扫描）。 */
  function hasUnconfirmedZmxGone() {
    return Object.values(sessions).some(e => e.zmxGoneAt);
  }

  /**
   * 对话迁到了别的机器（docs/agent-tasks.md 5.6 节）：条目标 migratedTo，`agents restore` 跳过它。
   * 源 zmx 会话随后被关掉、条目随 reconcile 消失；关会话失败时这个标记仍挡住崩溃恢复把它拉起来。
   */
  function markMigrated(name, migratedTo) {
    const entry = sessions[name];
    if (!entry) return false;
    entry.migratedTo = { machineId: migratedTo.machineId, migrationId: migratedTo.migrationId, at: now() };
    entry.updatedAt = now();
    save();
    return true;
  }

  /** active_sessions 用：列表里的 sessionId → 台账条目。手动会话的 sessionId 就是会话名，自建会话是 cc- 前缀去掉后的名字。 */
  function forActiveSession(sessionId, dashboardTmuxName) {
    const entry = sessions[sessionId] || (dashboardTmuxName && sessions[dashboardTmuxName(sessionId)]);
    return entry && !entry.endedAt && !entry.migratedTo ? entry : null;
  }

  return {
    file,
    get: name => sessions[name] || null,
    all: () => ({ ...sessions }),
    recordHookEvent, rename, removeSession, setRecoveryCwd, deleteHistory, reconcileZmx, hasUnconfirmedZmxGone,
    forActiveSession, markMigrated,
    flushSeenAt: () => { if (seenAtDirty) save(); },
  };
}

module.exports = {
  AGENTS, ZMX_PANE_PREFIX, ZMX_GONE_CONFIRM_MS, getBindingsPath, loadBindings, createBindingLedger, openDaemonBindingLedger, isValidConversationId, isZmxEntry,
};
