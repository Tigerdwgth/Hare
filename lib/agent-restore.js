// Restore recorded agent conversations in existing zmx sessions.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mustRun, ask } = require('./migration/proc');
const { addOpenConversationFiles } = require('./terminal/conversation-file-use.mts');
const { isShellCommand } = require('./messaging/delivery');
const { loadBindings, isValidConversationId, AGENTS, RESTORABLE_AGENTS, NOT_RESTORABLE_REASON } = require('./agent-bindings');
const { getBaseDir } = require('./paths');
const terminal = require('./terminal/index.mts');
const { foregroundGroup, processRows } = require('./terminal/proc.mts');
const { CODEX_IMAGE_ENV } = require('./terminal/codex-launch.mts');
const { quoteShellArg } = require('./shell-quote.mts');
const { waitForClaudeRestore } = require('./terminal/claude-workspace-trust.mts');

// claude 与新开会话一致（lib/pty-manager.js buildCommandString），恢复出来的也跳过权限确认。
const DEFAULT_COMMANDS = {
  claude: 'claude --dangerously-skip-permissions --resume {id}',
  codex: `${CODEX_IMAGE_ENV} codex --no-daemon resume {id}`,
  opencode: 'opencode --session {id}',
};
const READY_POLL_MS = 400;
const STARTED_WAIT_MS = 5000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 送进窗格的命令行：先 cd 回对话的工作目录（claude 按工作目录找对话记录），再用官方参数接回。 */
function buildResumeCommand(entry, templates = {}) {
  const template = templates[entry.agent] || DEFAULT_COMMANDS[entry.agent];
  if (!template || !template.includes('{id}')) throw new Error(`agent ${entry.agent} 的恢复命令模板缺少 {id}`);
  const resume = template.split('{id}').join(entry.conversationId);
  return entry.cwd ? `cd ${quoteShellArg(entry.cwd)} && ${resume}` : resume;
}

/** 候选 ID → 跳过原因。对话可能由任意启动器打开，进程既不一定在窗格里，也不一定在命令行里带 ID。 */
async function liveConversations(candidateIds, { home = os.homedir() } = {}) {
  const live = new Map();
  if (!candidateIds.size) return live;
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'sessions');
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const registrations = new Map();
  for (const f of files) {
    let info;
    try { info = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (Number.isInteger(info.pid) && candidateIds.has(info.sessionId)) registrations.set(info.pid, info.sessionId);
  }
  const { stdout: ps } = await mustRun('ps', 'ps', ['-axww', '-o', 'pid=,uid=,args='], { timeout: 30_000 });
  const processes = new Map();
  for (const line of ps.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) === process.pid) continue;
    const pid = Number(m[1]);
    if (Number(m[2]) === process.getuid()) processes.set(pid, m[3]);
    const id = registrations.get(pid);
    if (id && /claude/.test(m[3])) live.set(id, { confirmed: true, reason: `对话正在运行（claude 进程 ${pid} 正在跑它）` });
    // zmx forks its server from the attach client. It retains the original startup argv even after the agent exits.
    if (/^(?:\S*\/)?zmx\s+attach\s/.test(m[3])) continue;
    for (const token of m[3].split(/\s+/)) {
      const id = token.includes('=') ? token.slice(token.indexOf('=') + 1) : token;
      if (candidateIds.has(id) && !live.has(id)) live.set(id, { confirmed: true, reason: `对话正在运行（进程 ${m[1]} 的命令行带着它）` });
    }
  }
  if (live.size !== candidateIds.size) await addOpenConversationFiles(candidateIds, live, processes, home);
  return live;
}

/**
 * 窗格的终端前台此刻是哪个进程组：等于 pane.pid 是 shell 空闲在提示符，0 是会话已经结束，其余是 shell 里在跑的程序。
 * 机器忙得 ps 没有答案时是 undefined：说明不了什么，过一会再看。
 */
async function currentForeground(pane) {
  const { answer: rows } = await ask(processRows());
  return rows && foregroundGroup(pane.pid, rows);
}

/** 窗格此刻为什么不能送；能送返回 null。 */
function paneBlocker(pane) {
  if (pane.dead) return '窗格已退出';
  if (!isShellCommand(pane.command)) return `窗格前台在跑 ${pane.command}（不杀进程；需要时手动退出后再 restore）`;
  if (pane.foreground !== pane.pid) return 'shell 前台有子进程在跑';
  return null;
}

/** 窗格现在的样子；会话不在了或改了名返回 null。 */
async function refreshPane(pane) {
  const fresh = await terminal.paneProcess(pane.id);
  return fresh?.session === pane.session ? fresh : null;
}

function paneStarting(pane) {
  return !pane.dead && !pane.command;
}

/**
 * 等提示符画出来且两次抓屏一致；超时或期间窗格变得不可送返回原因。
 * 还在启动的窗格（paneStarting）接着等到期限，不当场判失败：迁移在目标机上新建会话后马上等它。
 * 机器忙得 zmx 或 ps 没有答案时也一样：接着看，到期限还没有才算不可送。
 * fresh：刚刚由我们新建的会话。shell 前台的程序只能是它自己的启动脚本（conda、nvm 等），等它跑完。
 */
async function waitUntilReady(pane, waitMs, { fresh = false } = {}) {
  const deadline = Date.now() + waitMs;
  let last = null;
  for (;;) {
    const { answer: current, unanswered } = await ask(refreshPane(pane));
    if (current === null) return '窗格已不存在';
    const blocker = unanswered || paneBlocker(current);
    if (blocker && !unanswered && !paneStarting(current) && !(fresh && !current.dead)) return blocker;
    if (!blocker) {
      const line = await terminal.cursorLine(pane.id);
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
    const foreground = await currentForeground(pane);
    if (foreground && foreground !== pane.pid) return true;
    await sleep(200);
  }
  return false;
}

async function claudeRestoreProblem(paneId, rootPid, conversationId, existing = false) {
  try {
    await waitForClaudeRestore({ paneId, rootPid, conversationId, existing });
    return null;
  } catch (error) {
    if (error.code === 'HARE_CLAUDE_TRUST_REQUIRED') {
      return { code: error.code, action: 'pending',
        reason: error.message + '。请打开该会话，在 Claude 中作出选择。 Open this session to review the prompt in Claude.' };
    }
    if (error.code === 'HARE_CLAUDE_RESTORE_UNVERIFIED') return { code: error.code, reason: error.message, action: 'failed' };
    throw error;
  }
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
    if (!RESTORABLE_AGENTS.has(entry.agent)) { item.reason = NOT_RESTORABLE_REASON; continue; }
    if (entry.endedAt) { item.reason = 'agent 已被人主动退出（SessionEnd），不恢复'; continue; }
    // 对话已迁到别的机器（docs/machine-load-and-migration.md 5.6 第三道闸）：这里再拉起来就是两边同时跑
    if (entry.migratedTo) { item.reason = `对话已迁移到 ${entry.migratedTo.machineId}（迁移 ${entry.migratedTo.migrationId}），不恢复`; continue; }
    const panes = panesBySession.get(name);
    if (!panes?.length) { item.reason = 'zmx 里没有这个会话'; continue; }
    if (claimed.has(entry.conversationId)) { item.reason = '同一个对话已安排在别的会话接回'; continue; }
    const [pane] = panes;
    if (live.has(entry.conversationId)) {
      item.reason = live.get(entry.conversationId).reason;
      if (entry.agent === 'claude') item._pane = pane;
      continue;
    }
    if (entry.cwd && !fs.existsSync(entry.cwd)) { item.reason = `工作目录不存在: ${entry.cwd}`; continue; }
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
    const options = { live: await liveConversations(ids, { home }), onlySession: session, onlySessions: selected ? new Set(selected) : null, templates };
    const plan = planRestore({ ...options, bindings: sessions, panesBySession: await terminal.snapshotPanes() });
    for (const item of plan) {
      const pane = item._pane;
      delete item._pane;
      if (item.action !== 'resume') {
        if (pane && !dryRun) {
          const problem = await claudeRestoreProblem(pane.id, pane.pid, item.conversationId, true);
          if (problem) {
            Object.assign(item, problem, { pane: pane.id });
            log(`[${item.code}] ${item.name} ${pane.id}：${item.reason}`);
            continue;
          }
        }
        log(`跳过 ${item.name}（${item.agent || '?'} ${item.conversationId || '-'}）：${item.reason}`);
        continue;
      }
      if (dryRun) {
        item.screen = await terminal.cursorLine(pane.id);
        log(`[dry-run] ${item.name} ${item.pane} ← ${item.command}    （光标行: ${JSON.stringify(item.screen ?? '')}）`);
        continue;
      }
      const notReady = await waitUntilReady(pane, waitMs);
      if (notReady) { item.action = 'skip'; item.reason = notReady; log(`跳过 ${item.name}：${notReady}`); continue; }
      try { await terminal.sendLine(pane.id, item.command); }
      catch (error) { item.action = 'skip'; item.reason = error.message; log(`失败 ${item.name}：${error.message}`); continue; }
      if (item.agent === 'claude') {
        const problem = await claudeRestoreProblem(pane.id, pane.pid, item.conversationId);
        if (problem) {
          Object.assign(item, problem);
          log(`[${item.code}] ${item.name} ${pane.id}：${item.reason}`);
          continue;
        }
        item.started = true;
      } else {
        item.started = await waitStarted(pane);
      }
      log(`已接回 ${item.name} ${item.pane} ← ${item.command}${item.started ? '' : '（已送出，5 秒内没看到 agent 起来，去窗格里看一眼）'}`);
    }
    return { plan, locked: false };
  } finally {
    release();
  }
}

module.exports = {
  DEFAULT_COMMANDS, acquireRestoreLock, buildResumeCommand, liveConversations, planRestore, restoreAgents, claudeRestoreProblem,
  // 迁移（lib/migration/）复用：往空闲 shell 送恢复命令的同一套判据
  waitUntilReady, currentForeground, waitStarted,
};
