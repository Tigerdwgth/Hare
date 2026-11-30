// lib/messaging/identity.js
// 调用方是谁：解析入口进程（命令行 / MCP 服务）所在的 tmux 窗格与会话。
//
// 优先 `$TMUX_PANE`（tmux 给窗格里每个进程设的，形如 %12）。有的 agent 不把父进程环境整个透传给
// MCP 服务（Codex 的 env_vars 是白名单），这时沿父进程链向上找，直到命中某个窗格的 pane_pid。
// tmux 名 → dashboard sessionId 的换算与 getTmuxSessions 用同一个函数（protocol.tmuxNameToSessionId）。
//
// 信任边界：同一 Unix 账号下的进程本来就能 send-keys 到该账号的任何窗格，这里给出的身份只是
// 「调用方声称的窗格」，真正的边界是「机器 + Unix 账号」（设计 4.2 节）。
const { spawnSync } = require('node:child_process');
const { MessagingError, tmuxNameToSessionId } = require('./protocol');
const { spawnTmuxSync } = require('../tmux-exec');

const TMUX_TIMEOUT_MS = 3000;
const MAX_PARENT_DEPTH = 64;

function tmux(args, env) {
  return spawnTmuxSync(args, { encoding: 'utf8', timeout: TMUX_TIMEOUT_MS, env });
}

/** 某个窗格所在的会话名；窗格不存在时 null。 */
function sessionOfPane(paneId, env) {
  const r = tmux(['display-message', '-p', '-t', paneId, '#{pane_id}\t#{session_name}'], env);
  if (r.status !== 0) return null;
  const [pane, session] = (r.stdout || '').trim().split('\t');
  return pane && session ? { pane, tmuxSession: session } : null;
}

/** pid → ppid 表（一次 ps 拿全，不逐级调用）。 */
function parentTable() {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: TMUX_TIMEOUT_MS });
  const table = new Map();
  for (const line of (r.stdout || '').split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid)) table.set(pid, ppid);
  }
  return table;
}

/** 沿父进程链向上找，第一个是某窗格 pane_pid 的祖先就是调用方所在的窗格。 */
function paneFromAncestors(pid, env) {
  const r = tmux(['list-panes', '-a', '-F', '#{pane_pid}\t#{pane_id}\t#{session_name}'], env);
  if (r.status !== 0 || !r.stdout) return null;
  const byPid = new Map();
  for (const line of r.stdout.trim().split('\n')) {
    const [panePid, pane, session] = line.split('\t');
    if (panePid && pane && session) byPid.set(Number(panePid), { pane, tmuxSession: session });
  }
  const parents = parentTable();
  let cur = pid;
  for (let i = 0; i < MAX_PARENT_DEPTH && cur > 1; i++) {
    if (byPid.has(cur)) return byPid.get(cur);
    cur = parents.get(cur);
    if (!cur) break;
  }
  return null;
}

/**
 * @param {{ env?: object, pid?: number }} opts
 * @returns {{ pane: string, tmuxSession: string, sessionId: string }}
 * @throws MessagingError('not_in_session')
 */
function resolveCaller({ env = process.env, pid = process.pid } = {}) {
  const found = (env.TMUX_PANE && sessionOfPane(env.TMUX_PANE, env)) || paneFromAncestors(pid, env);
  if (!found) {
    throw new MessagingError('not_in_session', '调用方不在任何 tmux 会话里',
      '会话间消息只面向 tmux 会话：请在 tmux 窗格里运行（Codex 需在 env_vars 里放行 TMUX / TMUX_PANE）');
  }
  return { ...found, sessionId: tmuxNameToSessionId(found.tmuxSession) };
}

module.exports = { resolveCaller, sessionOfPane, paneFromAncestors };
