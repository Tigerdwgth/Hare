const { MessagingError, tmuxNameToSessionId } = require('./protocol');
const { zmxSessionOfProcess } = require('../terminal/identity.mts');
const { ancestorsOf } = require('../terminal/proc.mts');

function resolveCaller({ env = process.env, pid = process.pid } = {}) {
  const found = zmxSessionOfProcess({ env, ancestors: ancestorsOf(pid) });
  if (!found) throw new MessagingError('not_in_session', '请在 Hare 的 zmx 会话中运行');
  return { ...found, sessionId: tmuxNameToSessionId(found.tmuxSession) };
}

module.exports = { resolveCaller };
