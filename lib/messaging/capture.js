// lib/messaging/capture.js
// 读别的会话的输出（relay 下发的 pty_capture）：在**目标机**上 capture-pane + 脱敏，原文不出机器。
//
// `capture-pane -p -J`：纯文本、把折行拼回逻辑行，不带转义序列。-S -N 取 N 行历史（再加可见屏），
// 截掉结尾的空行后保留最后 N 行。tmux 调用全走 pty-manager 的 runTmux（5 秒超时，tmux 卡死不拖住 daemon）。
const { runTmux, sessionTarget } = require('../pty-manager');
// 终端后端分派（docs/terminal-backends.md）：zmx 会话恰好一个窗格，抓屏走 `zmx history`（折行不拼回逻辑行）
const terminal = require('../terminal/index.mts');
const { realPathDeep, isBlockedPath } = require('../file-access');
const { redact } = require('./redact');
const { MessagingError } = require('./protocol');

function tmuxOut(args) {
  const r = runTmux(args, { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '') : null;
}

/** 会话里的窗格（所有窗口）：id、位置、当前命令、cwd、是否活动窗格。 */
function listPanes(name) {
  const out = tmuxOut(['list-panes', '-s', '-t', sessionTarget(name), '-F',
    '#{pane_id}\t#{window_index}.#{pane_index}\t#{pane_current_command}\t#{pane_current_path}\t#{window_active}#{pane_active}']);
  if (out === null) return [];
  return out.trim().split('\n').filter(Boolean).map((line) => {
    const [id, index, command, cwd, active] = line.split('\t');
    return { id, index, command, cwd, active: active === '11' };
  });
}

/** 一个窗格最后 lines 行；truncated = 上面还有没取到的内容。 */
function capturePane(paneId, lines) {
  const out = tmuxOut(['capture-pane', '-p', '-J', '-t', paneId, '-S', `-${lines}`]);
  if (out === null) return null;
  const rows = out.replace(/\s+$/, '').split('\n');
  const truncated = rows.length > lines;
  return { text: rows.slice(-lines).join('\n'), truncated };
}

/**
 * @param {{ sessionId: string, lines: number, pane: 'agent'|'active'|'all', agentPane?: string|null,
 *           config?: object }} req
 * @returns {{ pane: string, text: string, truncated: boolean, redactions: number }}
 * @throws MessagingError
 */
function captureSession({ sessionId, lines, pane = 'agent', agentPane = null, config = {} }) {
  if (config.messaging?.readOutput === 'deny') {
    throw new MessagingError('denied', '这台机器配置了 messaging.readOutput = "deny"，不允许 agent 读会话输出');
  }
  const target = terminal.locateExisting(sessionId);
  if (!target.exists) throw new MessagingError('denied', '会话不存在或无权访问');
  const panes = target.backend === 'zmx' ? terminal.zmx.listPanes(target.name) : listPanes(target.name);
  if (!panes.length) throw new MessagingError('denied', '会话不存在或无权访问');

  const active = panes.find(p => p.active) || panes[0];
  const agent = agentPane && panes.find(p => p.id === agentPane);
  const chosen = pane === 'all' ? panes : [pane === 'agent' && agent ? agent : active];
  // 复用 fileAccess.blockedDirs：会话 cwd 落在黑名单目录下时拒读（与浏览器读文件同一个判据）
  for (const p of chosen) {
    if (p.cwd && isBlockedPath(realPathDeep(p.cwd), config.fileAccess || {})) {
      throw new MessagingError('denied', '会话所在目录在 fileAccess 黑名单里，不允许读输出');
    }
  }

  const parts = [];
  let truncated = false;
  for (const p of chosen) {
    const cap = terminal.capturePane(p.id, lines);
    if (!cap) continue;
    truncated ||= cap.truncated;
    parts.push(pane === 'all' ? `── 窗格 ${p.id}（${p.index} ${p.command}）──\n${cap.text}` : cap.text);
  }
  const { text, redactions } = redact(parts.join('\n'));
  return { pane: pane === 'all' ? 'all' : chosen[0].id, text, truncated, redactions };
}

module.exports = { captureSession, listPanes, capturePane };
