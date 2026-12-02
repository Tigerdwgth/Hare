// Remove only the marked blocks installed by earlier releases.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { writeFileAtomic } = require('./atomic-file');
const { LEGACY_RESTORE_MARKERS } = require('./legacy-names');

const BEGIN = '# >>> hare agent-restore >>>';
const END = '# <<< hare agent-restore <<<';
const BLOCK_MARKERS = [{ begin: BEGIN, end: END }, LEGACY_RESTORE_MARKERS];

function stripBlocks(text) {
  const kept = [];
  let closing = null;
  for (const line of text.split('\n')) {
    const marker = line.replace(/\r$/, '');
    const begin = BLOCK_MARKERS.find(block => block.begin === marker);
    if (begin) {
      if (closing) throw new Error(`Missing ${closing} before ${marker}`);
      closing = begin.end;
    } else if (marker === closing) {
      closing = null;
    } else if (!closing) {
      kept.push(line);
    }
  }
  if (closing) throw new Error(`Missing ${closing}`);
  return kept.join('\n');
}

function targets(home) {
  return {
    tmuxConf: path.join(home, '.tmux.conf'),
    bootScript: path.join(home, '.tmux', 'boot-restore.sh'),
  };
}

/** 摘掉两处的块；没有块的文件原样不动。 */
function removeAgentRestore({ home }) {
  const result = {};
  const changes = [];
  for (const [key, file] of Object.entries(targets(home))) {
    if (!fs.existsSync(file)) { result[key] = 'missing'; continue; }
    const current = fs.readFileSync(file, 'utf8');
    const next = stripBlocks(current);
    if (current === next) { result[key] = 'unchanged'; continue; }
    const backup = `${file}.bak-hare-${randomUUID()}`;
    changes.push({ file: fs.realpathSync(file), backup, next });
    result[key] = backup;
  }
  for (const { file, backup } of changes) fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  for (const { file, next } of changes) writeFileAtomic(file, next);
  return result;
}

module.exports = { removeAgentRestore };
