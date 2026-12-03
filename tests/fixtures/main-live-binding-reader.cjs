// Reader copied from 434f92968277484fb8d3c2fee8292ce7b2c078fd:lib/agent-bindings.js.
const fs = require('node:fs');
const path = require('node:path');
const { getBaseDir } = require('../../lib/paths');
const FILE_NAME = 'agent-bindings.json';
const ZMX_PANE_PREFIX = 'zmx:';
const isZmxEntry = (entry) => String(entry?.tmuxPane || '').startsWith(ZMX_PANE_PREFIX);
function getBindingsPath() {
  return path.join(getBaseDir(), FILE_NAME);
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
module.exports = { loadBindings };
