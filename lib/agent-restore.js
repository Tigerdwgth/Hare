// lib/agent-restore.js
// `hare agents restore`：tmux 崩溃重建之后，按对话绑定台账（lib/agent-bindings.js）把每个会话里原来的
// agent 对话接回来。只往「空闲的 shell 窗格」里送一条官方的恢复命令，绝不杀、不打断任何正在跑的进程。
//
// 恢复参数（均以官方 --help / 文档为准）：
//   claude   `claude --resume <session-id>`   （claude --help：-r, --resume [value] Resume a conversation by session ID）
//   codex    `codex resume <SESSION_ID>`      （codex resume --help：Session id (UUID) or session name）
//   opencode `opencode --session <id>`        （opencode --help：-s, --session session id to continue）
// 可在 config.json 的 agentRestore.commands.<agent> 里换成自己的启动器（如 "mycodex resume {id}"），{id} 处填对话 ID。
//
// 「可以送」的判据（每一条都要满足；抓屏 + 查前台进程，不盲发）：
//   1. 台账条目没有 ended（人主动退出过的 agent 不复活）、tmux 里有这个会话；
//   2. 这个对话没有在任何地方活着：~/.claude/sessions/<pid>.json 里登记它的 claude 进程还活着，或任何进程的
//      命令行里带着这个对话 ID 或进程打开了它的对话文件，都算活着；OpenCode 共享库无法排除占用时也跳过；
//   3. 目标窗格不在 copy-mode、窗格的初始进程是 shell 且**它自己就是终端前台进程组**（tpgid == pane_pid）——
//      前台在跑任何子进程（包括 `bash train.sh` 这种 pane_current_command 也显示 bash 的）都不送；
//   4. 光标所在行已经画出了提示符且连续两次抓屏不变（shell 刚起来时还没读 rc 文件，先等一等）。
// 同一个对话一轮里只接回一次；同时只允许一个 restore 在跑（锁文件），tmux 恢复钩子与开机脚本都调用时不会重复送。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { addOpenConversationFiles } = require('./terminal/conversation-file-use.mts');
const { runTmux } = require('./pty-manager');
const { isShellCommand } = require('./messaging/delivery');
const { loadBindings, isValidConversationId, AGENTS } = require('./agent-bindings');
const { getBaseDir } = require('./paths');
// 终端后端分派（docs/terminal-backends.md）。下面的 tmuxSnapshotPanes / tmuxCursorLine / tmuxSendLine 是原来的
// snapshotPanes / cursorLine / sendLine（代码没动，只改了名）；不带 tmux 前缀的同名函数按后端分派：
// zmx 没在用时就是它们本身，zmx 会话（窗格 id 以 `zmx:` 开头）走 zmx 后端。
const terminal = require('./terminal/index.mts');
const { waitForClaudeRestore } = require('./terminal/claude-workspace-trust.mts');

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

/** 全部窗格：会话名 → 窗格列表（tmux 与 zmx 的合在一起）。 */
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

/** 全部窗格：会话名 → 窗格列表。 */
function tmuxSnapshotPanes() {
  const fmt = ['#{session_name}', '#{pane_id}', '#{window_index}.#{pane_index}', '#{pane_current_command}',
    '#{pane_in_mode}', '#{pane_dead}', '#{pane_pid}', '#{window_active}#{pane_active}'].join('\t');
  const r = runTmux(['list-panes', '-a', '-F', fmt], { encoding: 'utf8' });
  const bySession = new Map();
  if (r.status !== 0) return bySession;
  for (const line of (r.stdout || '').split('\n')) {
    if (!line.trim()) continue;
    const [session, id, index, command, inMode, dead, pid, active] = line.split('\t');
    if (!bySession.has(session)) bySession.set(session, []);
    bySession.get(session).push({ session, id, index, command, inMode: inMode === '1', dead: dead === '1', pid: Number(pid), active: active === '11' });
  }
  return bySession;
}

/** 台账记的窗格编号还在这个会话里就用它；崩溃后编号会变，按 window.pane 序号找；都没有用会话的活动窗格。 */
function choosePane(entry, panes) {
  return panes.find(p => p.id === entry.tmuxPane)
    || (entry.paneIndex && panes.find(p => p.index === entry.paneIndex))
    || panes.find(p => p.active)
    || panes[0];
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
  const ps = execFileSync('ps', ['-axww', '-o', 'pid=,uid=,args='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 10_000 });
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

/** 窗格的初始进程是不是终端前台（= shell 空闲在提示符，前台没有子进程）。 */
function shellIsForeground(pane) {
  if (!pane.pid) return false;
  const r = spawnSync('ps', ['-o', 'tpgid=', '-p', String(pane.pid)], { encoding: 'utf8' });
  return Number((r.stdout || '').trim()) === pane.pid;
}

/** 抓光标所在的那一行（提示符画出来了没有）。 */
function tmuxCursorLine(paneId) {
  const pos = runTmux(['display-message', '-p', '-t', paneId, '#{cursor_y}'], { encoding: 'utf8' });
  if (pos.status !== 0) return null;
  const y = (pos.stdout || '').trim();
  const cap = runTmux(['capture-pane', '-p', '-t', paneId, '-S', y, '-E', y], { encoding: 'utf8' });
  return cap.status === 0 ? (cap.stdout || '').replace(/\s+$/, '') : null;
}

/** 窗格此刻为什么不能送；能送返回 null。 */
function paneBlocker(pane) {
  if (pane.dead) return '窗格已退出';
  if (pane.inMode) return '窗格在 copy-mode';
  if (!isShellCommand(pane.command)) return `窗格前台在跑 ${pane.command}（不杀进程；需要时手动退出后再 restore）`;
  if (!shellIsForeground(pane)) return 'shell 前台有子进程在跑';
  return null;
}

function refreshPane(pane) {
  const fresh = terminal.backendOfPane(pane.id).snapshotPanes().get(pane.session) || [];
  return fresh.find(p => p.id === pane.id) || null;
}

/**
 * 窗格刚建出来、shell 还没起来：tmux fork 出窗格进程、exec 成 shell 之前，pane_current_command 还是 tmux 自己；
 * zmx 会话的首进程还没出来时读不到命令名（空串）。这两种是「还在启动」，不是「前台在跑别的程序」。
 */
function paneStarting(pane) {
  return !pane.dead && !pane.inMode && (!pane.command || pane.command === 'tmux');
}

/**
 * 等提示符画出来且两次抓屏一致；超时或期间窗格变得不可送返回原因。
 * 还在启动的窗格（paneStarting）接着等到期限，不当场判失败：迁移在目标机上新建会话后马上等它，
 * 机器忙时窗格进程几百毫秒内还没 exec 成 shell，以前直接报「窗格前台在跑 tmux」、整次迁移回滚（2026-11-30 CI 上出现过）。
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

function tmuxSendLine(paneId, text) {
  for (const args of [['send-keys', '-t', paneId, '-l', text], ['send-keys', '-t', paneId, 'Enter']]) {
    const r = runTmux(args, { encoding: 'utf8' });
    if (r.status !== 0) return `${args[0]} 失败: ${(r.stderr || r.error?.message || '').trim()}`;
  }
  return null;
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
    if (entry.endedAt) { item.reason = 'agent 已被人主动退出（SessionEnd），不恢复'; continue; }
    // 对话已迁到别的机器（docs/agent-tasks.md 5.6 第三道闸）：这里再拉起来就是两边同时跑
    if (entry.migratedTo) { item.reason = `对话已迁移到 ${entry.migratedTo.machineId}（迁移 ${entry.migratedTo.migrationId}），不恢复`; continue; }
    const panes = panesBySession.get(name);
    if (!panes?.length) { item.reason = 'tmux 里没有这个会话'; continue; }
    if (claimed.has(entry.conversationId)) { item.reason = '同一个对话已安排在别的会话接回'; continue; }
    if (live.has(entry.conversationId)) {
      item.reason = live.get(entry.conversationId).reason;
      if (entry.agent === 'claude') item._pane = choosePane(entry, panes);
      continue;
    }
    if (entry.cwd && !fs.existsSync(entry.cwd)) { item.reason = `工作目录不存在: ${entry.cwd}`; continue; }
    const pane = choosePane(entry, panes);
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
 *   （daemon 开机恢复与 tmux 的恢复钩子可能同时跑，等它跑完再接，而不是这轮直接跳过）
 */
async function restoreAgents({
  dryRun = false, session = null, sessions = null, waitMs = 15_000, lockWaitMs = 0, bindingsFile, home, templates = {}, log = console.log,
} = {}) {
  const release = dryRun ? () => {} : await acquireRestoreLock(lockWaitMs);
  if (!release) {
    log('另一个 agents restore 正在运行，本次跳过');
    return { plan: [], locked: true };
  }
  try {
    const { sessions: tmuxBindings, zmxSessions } = loadBindings(bindingsFile);
    const ids = new Set([...Object.values(tmuxBindings), ...Object.values(zmxSessions)].map(e => e.conversationId).filter(Boolean));
    const options = { live: await liveConversations(ids, { home }), onlySession: session, onlySessions: sessions ? new Set(sessions) : null, templates };
    const plan = planRestore({ ...options, bindings: tmuxBindings, panesBySession: terminal.tmux.snapshotPanes() });
    if (Object.keys(zmxSessions).length) {
      const panesBySession = terminal.zmxActive() ? terminal.zmx.snapshotPanes() : new Map();
      plan.push(...planRestore({ ...options, bindings: zmxSessions, panesBySession }));
    }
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
        item.screen = cursorLine(pane.id);
        log(`[dry-run] ${item.name} ${item.pane} ← ${item.command}    （光标行: ${JSON.stringify(item.screen ?? '')}）`);
        continue;
      }
      const notReady = await waitUntilReady(pane, waitMs);
      if (notReady) { item.action = 'skip'; item.reason = notReady; log(`跳过 ${item.name}：${notReady}`); continue; }
      const failed = sendLine(pane.id, item.command);
      if (failed) { item.action = 'skip'; item.reason = failed; log(`失败 ${item.name}：${failed}`); continue; }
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
  DEFAULT_COMMANDS, acquireRestoreLock, buildResumeCommand, snapshotPanes, choosePane, liveConversations, planRestore, restoreAgents, claudeRestoreProblem,
  // 迁移（lib/migration/）复用：往空闲 shell 送恢复命令的同一套判据
  paneBlocker, waitUntilReady, sendLine, shellIsForeground, waitStarted, refreshPane, cursorLine,
  // tmux 后端（lib/terminal/tmux-backend.mts）包的就是这三个
  tmuxSnapshotPanes, tmuxCursorLine, tmuxSendLine,
};
