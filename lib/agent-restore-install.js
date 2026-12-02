// Install the tmux-resurrect integration and remove old tmux resume commands.
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('./atomic-file');
const { repoRoot, layoutNode } = require('./paths');
const { LEGACY_RESTORE_MARKERS } = require('./legacy-names');

const BEGIN = '# >>> hare agent-restore >>>';
const END = '# <<< hare agent-restore <<<';
// 现在的标记，和改名前写进去的标记：两种块都算我们的。只认现在的标记的话，改名前装过的机器上重装会被
// 旧块里的 @resurrect-hook-post-restore-all 挡住（当成用户自己设的），卸载也摘不掉旧块。
const BLOCK_MARKERS = [{ begin: BEGIN, end: END }, LEGACY_RESTORE_MARKERS];

/** 去掉已有的块（新旧标记都认），返回 { lines, index }：index 是第一个块原来所在的行号（没有块时 -1）。 */
function stripBlock(text) {
  const lines = text.split('\n');
  let index = -1;
  for (const { begin, end } of BLOCK_MARKERS) {
    const start = lines.indexOf(begin);
    if (start < 0) continue;
    const stop = lines.indexOf(end, start);
    if (stop < 0) throw new Error(`找到 ${begin} 但没有结束标记，请手动检查`);
    lines.splice(start, stop - start + 1);
    if (index < 0 || start < index) index = start;
  }
  return { lines, index };
}

const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function tmuxConfBlock() {
  const reader = path.join(repoRoot(), 'lib', 'terminal', 'resurrect-layout.mts');
  const read = [layoutNode() || process.execPath, reader].map(shellQuote).join(' ');
  // restore.sh evaluates pre-restore-all in the same Bash process that reads
  // last_resurrect_file(). Give that invocation a private view of the snapshot.
  const hook = [
    '',
    'hare_layout=$(mktemp "${TMPDIR:-/tmp}/hare-restore-XXXXXXXX") || exit 1',
    'trap \'rm -f -- "$hare_layout"\' EXIT',
    `${read} "$(last_resurrect_file)" > "$hare_layout" || exit 1`,
    'last_resurrect_file() { printf "%s\\n" "$hare_layout"; }',
  ].join('\n');
  const option = '@resurrect-hook-pre-restore-all';
  return [
    BEGIN,
    '# tmux-resurrect restores the layout. The Hare daemon resumes agents in zmx.',
    `if-shell -F '#{!=:#{m:*resurrect-layout.mts*,#{${option}}},1}' {`,
    `  set -ag ${option} ${shellQuote(hook)}`,
    '}',
    END,
  ];
}

/** 在 lines 里找插入位置：第一处匹配 anchor 的行之前，找不到就放到末尾。 */
function insertBefore(lines, anchor, block) {
  const at = lines.findIndex(l => anchor.test(l));
  const index = at < 0 ? lines.length : at;
  const out = [...lines];
  // 末尾插入时，避免文件结尾的空行被挤到块里
  if (at < 0 && out.length && out[out.length - 1] === '') out.splice(out.length - 1, 0, ...block);
  else out.splice(index, 0, ...block);
  return out;
}

function rewrite(file, nextText) {
  const current = fs.readFileSync(file, 'utf8');
  if (current === nextText) return 'unchanged';
  const backup = `${file}.bak-hare`;
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup);   // 第一次改之前留一份原样
  writeFileAtomic(file, nextText);
  return 'changed';
}

function targets(home) {
  return {
    tmuxConf: path.join(home, '.tmux.conf'),
    bootScript: path.join(home, '.tmux', 'boot-restore.sh'),
  };
}

function installAgentRestore({ home }) {
  const { tmuxConf, bootScript } = targets(home);
  const result = { tmuxConf: 'missing', bootScript: 'missing' };
  if (fs.existsSync(tmuxConf)) {
    const { lines } = stripBlock(fs.readFileSync(tmuxConf, 'utf8'));
    const next = insertBefore(lines, /^\s*run(?:-shell)?\s+.*tpm/, tmuxConfBlock());
    result.tmuxConf = rewrite(tmuxConf, next.join('\n'));
  }
  if (fs.existsSync(bootScript)) {
    const { lines } = stripBlock(fs.readFileSync(bootScript, 'utf8'));
    result.bootScript = rewrite(bootScript, lines.join('\n'));
  }
  return result;
}

/** 摘掉两处的块；没有块的文件原样不动。 */
function removeAgentRestore({ home }) {
  const result = {};
  for (const [key, file] of Object.entries(targets(home))) {
    if (!fs.existsSync(file)) { result[key] = 'missing'; continue; }
    const { lines, index } = stripBlock(fs.readFileSync(file, 'utf8'));
    result[key] = index < 0 ? 'unchanged' : rewrite(file, lines.join('\n'));
  }
  return result;
}

module.exports = { BEGIN, END, installAgentRestore, removeAgentRestore };
