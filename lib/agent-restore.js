// Restore recorded agent conversations in existing zmx sessions.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isShellCommand } = require('./messaging/delivery');
const { loadBindings, isValidConversationId, AGENTS } = require('./agent-bindings');
const { getBaseDir } = require('./paths');
const terminal = require('./terminal/index.mts');

const DEFAULT_COMMANDS = {
  claude: 'claude --resume {id}',
  codex: 'codex --no-daemon resume {id}',
  opencode: 'opencode --session {id}',
};
const READY_POLL_MS = 400;
const STARTED_WAIT_MS = 5000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function quoteShellArg(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** 送进窗格的命令行：先 cd 回对话的工作目录（claude 按工作目录找对话记录），再用官方参数接回。 */
function buildResumeCommand(entry, templates = {}) {
  const template = templates[entry.agent] || DEFAULT_COMMANDS[entry.agent];
  if (!template || !template.includes('{id}')) throw new Error(`agent ${entry.agent} 的恢复命令模板缺少 {id}`);
  const resume = template.split('{id}').join(entry.conversationId);
  return entry.cwd ? `cd ${quoteShellArg(entry.cwd)} && ${resume}` : resume;
}

/** 全部窗格：会话名 → 窗格列表。 */
function snapshotPanes() {
  return terminal.snapshotPanes();
}

/** 抓光标所在的那一行（提示符画出来了没有）。 */
function cursorLine(paneId) {
  return terminal.cursorLine(paneId);
}

/** 往窗格里送一行命令并回车。 */
function sendLine(paneId, text) {
  return terminal.sendLine(paneId, text);
}


/** 正在跑的对话 ID 集合：claude 的进程登记 + 所有进程命令行里出现的候选 ID。 */
function liveConversations(candidateIds, { home = os.homedir() } = {}) {
  const live = new Map();   // id → 证据
  const dir = path.join(home, '.claude', 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch { /* 没装 claude */ }
  for (const f of files) {
    let info;
    try { info = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    if (!candidateIds.has(info.sessionId) || !Number.isInteger(info.pid)) continue;
    // PID 可能被系统复用：命令行里得真是 claude 才算（复用给另一个 claude 时宁可少恢复，不重复接回）
    const cmd = spawnSync('ps', ['-o', 'command=', '-p', String(info.pid)], { encoding: 'utf8' }).stdout || '';
    if (/claude/.test(cmd)) live.set(info.sessionId, `claude 进程 ${info.pid} 正在跑它`);
  }
  const ps = spawnSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  for (const line of (ps.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) === process.pid) continue;
    // zmx forks its server from the attach client. It retains the original startup argv even after the agent exits.
    if (/^(?:\S*\/)?zmx\s+attach\s/.test(m[2])) continue;
    for (const token of m[2].split(/\s+/)) {
      const id = token.includes('=') ? token.slice(token.indexOf('=') + 1) : token;
      if (candidateIds.has(id) && !live.has(id)) live.set(id, `进程 ${m[1]} 的命令行带着它`);
    }
  }
  return live;
}

/** 窗格的初始进程是不是终端前台（= shell 空闲在提示符，前台没有子进程）。 */
function shellIsForeground(pane) {
  if (!pane.pid) return false;
  const r = spawnSync('ps', ['-o', 'tpgid=', '-p', String(pane.pid)], { encoding: 'utf8' });
  return Number((r.stdout || '').trim()) === pane.pid;
}

/** 窗格此刻为什么不能送；能送返回 null。 */
function paneBlocker(pane) {
  if (pane.dead) return '窗格已退出';
  if (!isShellCommand(pane.command)) return `窗格前台在跑 ${pane.command}（不杀进程；需要时手动退出后再 restore）`;
  if (!shellIsForeground(pane)) return 'shell 前台有子进程在跑';
  return null;
}

function refreshPane(pane) {
  const fresh = terminal.zmx.snapshotPanes().get(pane.session) || [];
  return fresh.find(p => p.id === pane.id) || null;
}

function paneStarting(pane) {
  return !pane.dead && !pane.command;
}

/**
 * 等提示符画出来且两次抓屏一致；超时或期间窗格变得不可送返回原因。
 * 还在启动的窗格（paneStarting）接着等到期限，不当场判失败：迁移在目标机上新建会话后马上等它，
 */
async function waitUntilReady(pane, waitMs) {
  const deadline = Date.now() + waitMs;
  let last = null;
  for (;;) {
    const current = refreshPane(pane);
    if (!current) return '窗格已不存在';
    const blocker = paneBlocker(current);
    if (blocker && !paneStarting(current)) return blocker;
    if (!blocker) {
      const line = cursorLine(pane.id);
      if (line && line === last) return null;
      last = line;
    }
    if (Date.now() >= deadline) return blocker || '等待提示符超时';
    await sleep(READY_POLL_MS);
  }
}

/** 送完等前台换成 agent（shell 让出终端）；返回是否看到它起来了。 */
async function waitStarted(pane) {
  const deadline = Date.now() + STARTED_WAIT_MS;
  while (Date.now() < deadline) {
    const current = refreshPane(pane);
    if (current && !shellIsForeground(current)) return true;
    await sleep(200);
  }
  return false;
}

/**
 * 只读：算出每个绑定该怎么处理。
 * @returns {{ name, agent, conversationId, pane?, command?, action: 'resume'|'skip', reason? }[]}
 */
function planRestore({ bindings, panesBySession, live, onlySession = null, onlySessions = null, templates = {} }) {
  const plan = [];
  const claimed = new Set();
  // 新的在前：同一个对话（理论上台账已去重）只给最近绑定它的会话
  const entries = Object.entries(bindings).sort((a, b) => (b[1].seenAt || 0) - (a[1].seenAt || 0));
  for (const [name, entry] of entries) {
    if (onlySession && name !== onlySession) continue;
    if (onlySessions && !onlySessions.has(name)) continue;
    const item = { name, agent: entry.agent, conversationId: entry.conversationId, action: 'skip' };
    plan.push(item);
    if (!AGENTS.has(entry.agent) || !isValidConversationId(entry.conversationId)) { item.reason = '台账条目不完整'; continue; }
    if (entry.endedAt) { item.reason = 'agent 已被人主动退出（SessionEnd），不恢复'; continue; }
    // 对话已迁到别的机器（docs/agent-tasks.md 5.6 第三道闸）：这里再拉起来就是两边同时跑
    if (entry.migratedTo) { item.reason = `对话已迁移到 ${entry.migratedTo.machineId}（迁移 ${entry.migratedTo.migrationId}），不恢复`; continue; }
    const panes = panesBySession.get(name);
    if (!panes?.length) { item.reason = 'zmx 里没有这个会话'; continue; }
    if (claimed.has(entry.conversationId)) { item.reason = '同一个对话已安排在别的会话接回'; continue; }
    if (live.has(entry.conversationId)) { item.reason = `对话正在运行（${live.get(entry.conversationId)}）`; continue; }
    if (entry.cwd && !fs.existsSync(entry.cwd)) { item.reason = `工作目录不存在: ${entry.cwd}`; continue; }
    const [pane] = panes;
    item.pane = pane.id;
    const blocker = paneBlocker(pane);
    if (blocker && !paneStarting(pane)) { item.reason = blocker; continue; }
    item.command = buildResumeCommand(entry, templates);
    item.action = 'resume';
    item._pane = pane;
    claimed.add(entry.conversationId);
  }
  return plan;
}

/** SQLite 的写事务由系统文件锁互斥；即使进程崩溃也会释放，不需要删除其他进程的锁文件。 */
async function acquireRestoreLock(waitMs = 0) {
  const file = path.join(getBaseDir(), 'agent-restore.sqlite');
  const { DatabaseSync } = require('node:sqlite');
  const deadline = Date.now() + waitMs;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  for (;;) {
    try {
      db.exec('BEGIN IMMEDIATE');
      return () => db.close();
    } catch (e) {
      if (e.errcode !== 5) { db.close(); throw e; } // SQLITE_BUSY
      if (Date.now() >= deadline) { db.close(); return null; }
    }
    await sleep(READY_POLL_MS);
  }
}

/**
 * @param {{ dryRun?: boolean, session?: string, sessions?: string[], waitMs?: number, lockWaitMs?: number,
 *           bindingsFile?: string, home?: string, templates?: object, log?: (line: string) => void }} opts
 *   sessions：只处理这几个会话（zmx 重启恢复刚建回来的那几个）；lockWaitMs：另一个 restore 正在跑时最多等多久
 */
async function restoreAgents({
  dryRun = false, session = null, sessions: selected = null, waitMs = 15_000, lockWaitMs = 0, bindingsFile, home, templates = {}, log = console.log,
} = {}) {
  const release = dryRun ? () => {} : await acquireRestoreLock(lockWaitMs);
  if (!release) {
    log('另一个 agents restore 正在运行，本次跳过');
    return { plan: [], locked: true };
  }
  try {
    const { sessions } = loadBindings(bindingsFile);
    const ids = new Set(Object.values(sessions).map(e => e.conversationId).filter(Boolean));
    const options = { live: liveConversations(ids, { home }), onlySession: session, onlySessions: selected ? new Set(selected) : null, templates };
    const plan = planRestore({ ...options, bindings: sessions, panesBySession: terminal.zmx.snapshotPanes() });
    for (const item of plan) {
      const pane = item._pane;
      delete item._pane;
      if (item.action !== 'resume') {
        log(`跳过 ${item.name}（${item.agent || '?'} ${item.conversationId || '-'}）：${item.reason}`);
        continue;
      }
      if (dryRun) {
        item.screen = cursorLine(pane.id);
        log(`[dry-run] ${item.name} ${item.pane} ← ${item.command}    （光标行: ${JSON.stringify(item.screen ?? '')}）`);
        continue;
      }
      const notReady = await waitUntilReady(pane, waitMs);
      if (notReady) { item.action = 'skip'; item.reason = notReady; log(`跳过 ${item.name}：${notReady}`); continue; }
      const failed = sendLine(pane.id, item.command);
      if (failed) { item.action = 'skip'; item.reason = failed; log(`失败 ${item.name}：${failed}`); continue; }
      item.started = await waitStarted(pane);
      log(`已接回 ${item.name} ${item.pane} ← ${item.command}${item.started ? '' : '（已送出，5 秒内没看到 agent 起来，去窗格里看一眼）'}`);
    }
    return { plan, locked: false };
  } finally {
    release();
  }
}

module.exports = {
  DEFAULT_COMMANDS, acquireRestoreLock, buildResumeCommand, snapshotPanes, liveConversations, planRestore, restoreAgents,
  // 迁移（lib/migration/）复用：往空闲 shell 送恢复命令的同一套判据
  paneBlocker, waitUntilReady, sendLine, shellIsForeground, waitStarted, refreshPane, cursorLine,
};
