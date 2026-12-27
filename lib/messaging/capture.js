// Capture and redact zmx output on the machine before it leaves the daemon.
const terminal = require('../terminal/index.mts');
const { realPathDeep, isBlockedPath } = require('../file-access');
const { redact } = require('./redact');
const { MessagingError } = require('./protocol');

/**
 * @param {{ sessionId: string, lines: number, pane: 'agent'|'active'|'all', agentPane?: string|null,
 *           config?: object, sessionEntries: () => Promise<object[]> }} req   sessionEntries：现在的会话清单
 * @returns {Promise<{ pane: string, text: string, truncated: boolean, redactions: number }>}
 * @throws MessagingError
 */
async function captureSession({ sessionId, lines, pane = 'agent', agentPane = null, config = {}, sessionEntries }) {
  if (config.messaging?.readOutput === 'deny') {
    throw new MessagingError('denied', '这台机器配置了 messaging.readOutput = "deny"，不允许 agent 读会话输出');
  }
  const { entry } = terminal.locate(sessionId, await sessionEntries());
  if (!entry) throw new MessagingError('denied', '会话不存在或无权访问');
  const panes = await terminal.zmx.panesWithCwd(entry);

  const active = panes.find(p => p.active) || panes[0];
  const agent = agentPane && panes.find(p => p.id === agentPane);
  const chosen = pane === 'all' ? panes : [pane === 'agent' && agent ? agent : active];
  // 复用 fileAccess.blockedDirs：会话 cwd 落在黑名单目录下时拒读（与浏览器读文件同一个判据）。
  // 查不出 cwd 就没法判断，也不给
  for (const p of chosen) {
    if (!p.cwd) throw new MessagingError('internal', '查不出会话所在的目录，不能判断它让不让读，请稍后再试');
    if (isBlockedPath(realPathDeep(p.cwd), config.fileAccess || {})) {
      throw new MessagingError('denied', '会话所在目录在 fileAccess 黑名单里，不允许读输出');
    }
  }

  const parts = [];
  let truncated = false;
  for (const p of chosen) {
    const cap = await terminal.capturePane(p.id, lines);
    if (!cap) continue;
    truncated ||= cap.truncated;
    parts.push(pane === 'all' ? `── 窗格 ${p.id}（${p.index} ${p.command}）──\n${cap.text}` : cap.text);
  }
  const { text, redactions } = redact(parts.join('\n'));
  return { pane: pane === 'all' ? 'all' : chosen[0].id, text, truncated, redactions };
}

module.exports = { captureSession };
