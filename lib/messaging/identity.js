const { MessagingError, tmuxNameToSessionId } = require('./protocol');
const { zmxSessionOfProcess } = require('../terminal/identity.mts');
const { ancestorsOf, processRows } = require('../terminal/proc.mts');

async function resolveCaller({ env = process.env, pid = process.pid } = {}) {
  const found = await zmxSessionOfProcess({ env, ancestors: ancestorsOf(pid, await processRows()) });
  if (!found) throw new MessagingError('not_in_session', '请在 Hare 的 zmx 会话中运行');
  return { pane: found.pane, tmuxSession: found.tmuxSession, sessionId: tmuxNameToSessionId(found.tmuxSession) };
}

module.exports = { resolveCaller };
