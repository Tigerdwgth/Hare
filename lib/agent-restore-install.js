// lib/agent-restore-install.js
// `--install-agent-restore` / `--remove-agent-restore`：把 `agents restore` 接进 tmux 崩溃恢复链路。可重复执行、可卸载。
//
// 改两个文件，各加一段带标记的块（重复安装只替换块内容，卸载整块删除；用户原来的行一个字都不动）：
//
// ~/.tmux.conf（块插在 tpm 的 `run …tpm` 行之前，tpm 必须是最后一行）：
//   set -g @resurrect-processes '<原列表去掉 claude / codex / opencode>'   —— 后写的 set 覆盖前面的
//       resurrect 只按存档的**裸命令**重跑程序（存档里是 `claude`，不是 `claude --resume <id>`），
//       拉起来就是新对话、还停在「信任此文件夹」。去掉后这些窗格只恢复成 shell，由我们送 resume 命令。
//   set -g @resurrect-hook-post-restore-all '<node> <cli> agents restore … &'
//       tmux-resurrect scripts/restore.sh 的 main() 在恢复完窗格、进程、活动窗口之后调用这个钩子
//       （execute_hook "post-restore-all"；官方 docs/hooks.md 没列它，但官方 master 的 restore.sh 里有这一行）。
//       continuum 开机自动恢复、手动 prefix+Ctrl-r 都走这里。后台跑，不拖住 resurrect 的收尾。
//
// ~/.tmux/boot-restore.sh（LaunchAgent 点火脚本，块插在守护循环 `while true` 之前）：
//   "<node>" "<cli>" agents restore … &   —— 兜底：钩子没生效（插件版本旧、配置没加载）时由点火脚本补一次。
//   两处都调用不会重复送：restore 有锁，且送过的对话会出现在进程命令行里，第二次判为「对话正在运行」。
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { writeFileAtomic } = require('./atomic-file');
const { cliPath, getBaseDir, layoutNode } = require('./paths');
const { LEGACY_RESTORE_MARKERS } = require('./legacy-names');

const BEGIN = '# >>> hare agent-restore >>>';
const END = '# <<< hare agent-restore <<<';
const AGENT_PROC_RE = /(^|[^A-Za-z])(claude|codex|opencode)([^A-Za-z]|$)/;
const WAIT_SECONDS = 60;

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

/** 按 tmux-resurrect 的规则（shell 分词）拆 @resurrect-processes 的值。 */
function splitProcessList(value) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(value))) tokens.push(m[1] ?? m[2] ?? m[3]);
  return tokens;
}

/** 用户自己设的 @resurrect-processes（块外最后一处），没设返回 null。 */
function userProcessesValue(lines) {
  let value = null;
  for (const line of lines) {
    const m = /^\s*set(?:-option)?\s+-g\s+@resurrect-processes\s+(?:'([^']*)'|"([^"]*)"|(\S+))\s*(?:#.*)?$/.exec(line);
    if (m) value = m[1] ?? m[2] ?? m[3];
  }
  return value;
}

/** 去掉匹配 claude / codex / opencode 的项（`~claude`、`"~codex->codex *"` 都算）。 */
function filterAgentProcesses(value) {
  if (value === null) return '';
  if (value.trim() === ':all:') {
    throw new Error("@resurrect-processes 是 ':all:'，没法只排除 claude / codex。请先改成具体的程序列表再安装");
  }
  if (value.trim() === 'false') return 'false';
  return splitProcessList(value)
    .filter(token => !AGENT_PROC_RE.test(token.split('->')[0].replace(/^~/, '')))
    .map(token => (/\s/.test(token) ? `"${token}"` : token))
    .join(' ');
}

function restoreCommand({ nodeBin, cli, logFile }) {
  for (const p of [nodeBin, cli, logFile]) {
    if (/['"$`\\\n]/.test(p)) throw new Error(`路径里有引号或特殊字符，无法安全写进 tmux 配置: ${p}`);
  }
  return `"${nodeBin}" "${cli}" agents restore --wait ${WAIT_SECONDS} >> "${logFile}" 2>&1 &`;
}

function tmuxConfBlock(lines, command) {
  if (lines.some(l => /^\s*set(?:-option)?\s+-g\s+@resurrect-hook-post-restore-all\b/.test(l))) {
    throw new Error('~/.tmux.conf 里已经有你自己的 @resurrect-hook-post-restore-all，请手动把 agents restore 合进去');
  }
  return [
    BEGIN,
    '# 由 `hare --install-agent-restore` 写入，`hare --remove-agent-restore` 摘除。',
    '# resurrect 只恢复 shell，不再按存档里的裸命令拉起新的 claude / codex（那样起来的是新对话）；',
    '# 恢复完成后由 agents restore 往空闲 shell 里送官方 resume 命令，接回原来的对话。',
    `set -g @resurrect-processes '${filterAgentProcesses(userProcessesValue(lines))}'`,
    `set -g @resurrect-hook-post-restore-all '${command}'`,
    END,
  ];
}

function bootScriptBlock(command) {
  return [
    BEGIN,
    '# 由 `hare --install-agent-restore` 写入，`hare --remove-agent-restore` 摘除。',
    '# 会话恢复后接回 agent 对话（tmux 恢复钩子已经接回过的，这里判为「对话正在运行」不会重复送）',
    command,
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

function resolveNode() {
  const fixed = layoutNode();   // 安装脚本的目录结构下固定用 <prefix>/bin/node
  if (fixed) return fixed;
  const r = spawnSync('/bin/sh', ['-c', 'command -v node'], { encoding: 'utf8' });
  const found = (r.stdout || '').trim();
  return found || process.execPath;
}

/**
 * @param {{ home: string, nodeBin?: string, cli?: string, logFile?: string }} opts
 * @returns {{ tmuxConf: string, bootScript: string }} 每个文件：changed / unchanged / missing
 */
function installAgentRestore({ home, nodeBin = resolveNode(), cli = cliPath(), logFile = path.join(getBaseDir(), 'agent-restore.log') }) {
  const command = restoreCommand({ nodeBin, cli, logFile });
  const { tmuxConf, bootScript } = targets(home);
  const result = { tmuxConf: 'missing', bootScript: 'missing' };
  if (fs.existsSync(tmuxConf)) {
    const { lines } = stripBlock(fs.readFileSync(tmuxConf, 'utf8'));
    const next = insertBefore(lines, /^\s*run(?:-shell)?\s+.*tpm/, tmuxConfBlock(lines, command));
    result.tmuxConf = rewrite(tmuxConf, next.join('\n'));
  }
  if (fs.existsSync(bootScript)) {
    const { lines } = stripBlock(fs.readFileSync(bootScript, 'utf8'));
    const next = insertBefore(lines, /^\s*while\s+true\b/, bootScriptBlock(command));
    result.bootScript = rewrite(bootScript, next.join('\n'));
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

module.exports = {
  BEGIN, END, installAgentRestore, removeAgentRestore, filterAgentProcesses, splitProcessList, userProcessesValue,
};
