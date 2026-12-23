// lib/migration/agents.js
// 三家 agent 的对话「存在哪、怎么搬、怎么接回」集中在这一张表里（docs/agent-tasks.md 5.1 节，2026-11-25 真 CLI 实测）：
//
//   claude   ~/.claude/projects/<编码 cwd>/<id>.jsonl + 同名附属目录 <id>/ + ~/.claude/file-history/<id>/
//            （CLAUDE_CONFIG_DIR 改整个根）。编码 = cwd 里所有非字母数字字符换成 '-'，超过 200 字符官方会截断加哈希，
//            算法未公开 → 不自己算，列 blocker。实测：把 jsonl 放进目标 cwd 的编码目录、在目标 cwd 里
//            `claude --resume <id>`，工作目录就是目标 cwd（pwd 实测），新写的行记 cwd = 目标、追加进同一个文件。
//   codex    $CODEX_HOME/sessions/YYYY/MM/DD/rollout-<时间戳>-<id>.jsonl（7 天以上压成 .jsonl.zst）。只拷这一个文件，
//            索引库 state_*.sqlite / 分页历史不拷。实测：全新 CODEX_HOME 里按 ID 能找到，续写进同一个文件，
//            `-C <目录>` 生效（新的 turn_context 记目标 cwd）；.jsonl.zst 会被就地解压成 .jsonl（.zst 消失）。
//   opencode SQLite 库，不拷文件：源机 `opencode export <id>` → 目标机在目标 cwd 里 `opencode import <文件>`。
//            实测：会话 ID 不变，directory / projectID 改写成导入时所在目录；`opencode -s <id>` 恢复同一段对话，
//            pwd 是目标目录。export 不按项目过滤（在任何目录都能导出）。
//
// 凭据一律不搬（钥匙串、auth.json、.credentials.json、~/.claude.json 里的用户级配置）：目标机必须自己已登录。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { run } = require('./proc');
const { CODEX_IMAGE_ENV } = require('../terminal/codex-launch.mts');

const AGENTS = ['claude', 'codex', 'opencode'];
const CLAUDE_PROJECT_MAX = 200;
const VERSION_TIMEOUT_MS = 10_000;
const LOGIN_TIMEOUT_MS = 15_000;
const OPENCODE_TIMEOUT_MS = 60_000;
const MESSAGING_SERVER = 'hare';

const home = () => os.homedir();
const claudeRoot = () => process.env.CLAUDE_CONFIG_DIR || path.join(home(), '.claude');
const codexRoot = () => process.env.CODEX_HOME || path.join(home(), '.codex');

/** Claude 项目目录名：cwd 里所有非字母数字字符换成 '-'。超长（官方会截断加哈希，算法未公开）返回 null。 */
function encodeClaudeProject(cwd) {
  const enc = String(cwd).replace(/[^A-Za-z0-9]/g, '-');
  return enc.length > CLAUDE_PROJECT_MAX ? null : enc;
}

/** 递归列出目录下的普通文件（相对路径）。目录不存在返回 []。 */
function listFiles(dir, prefix = '') {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) {
    if (err.code === 'ENOENT' && !prefix) return [];
    throw err;
  }
  const out = [];
  for (const e of entries) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(path.join(dir, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

/** 一个文件条目：base 决定目标机上落在哪（project = 目标 cwd 的 Claude 项目目录；root = agent 根目录）。 */
function fileEntry(base, rel, abs) {
  const st = fs.statSync(abs);
  return { kind: 'conversation', base, rel, abs, size: st.size, mode: st.mode & 0o777 };
}

/** Claude：所有项目目录里找 <id>.jsonl。官方只在恰好一个项目里有这个 ID 时才恢复，多处是异常（列 blocker）。 */
function findClaudeTranscripts(id, root = claudeRoot()) {
  const projects = path.join(root, 'projects');
  let dirs = [];
  try { dirs = fs.readdirSync(projects, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return dirs.map(d => path.join(projects, d, `${id}.jsonl`)).filter(f => fs.existsSync(f));
}

/** Codex：sessions/YYYY/MM/DD 下文件名以 -<id>.jsonl 或 -<id>.jsonl.zst 结尾的 rollout。 */
function findCodexRollouts(id, home = codexRoot()) {
  const root = path.join(home, 'sessions');
  const suffixes = [`-${id}.jsonl`, `-${id}.jsonl.zst`];
  return listFiles(root).filter(rel => /^rollout-/.test(path.basename(rel)) && suffixes.some(s => rel.endsWith(s)))
    .map(rel => path.join(root, rel));
}

/**
 * 源机：这段对话要搬的文件。opencode 没有文件（打包时现导出）。
 * @returns {{ files: object[], blockers: string[], warnings: string[] }}
 */
function locateConversation(agent, id) {
  const blockers = [];
  const warnings = [];
  const files = [];
  if (agent === 'claude') {
    const found = findClaudeTranscripts(id);
    if (!found.length) blockers.push(`源机找不到 Claude 对话记录 ${id}.jsonl`);
    else if (found.length > 1) blockers.push(`源机有 ${found.length} 个项目目录都含 ${id}.jsonl（官方此时也无法恢复），先手动清理`);
    else {
      const projectDir = path.dirname(found[0]);
      files.push(fileEntry('project', `${id}.jsonl`, found[0]));
      try {
        for (const rel of listFiles(path.join(projectDir, id))) files.push(fileEntry('project', `${id}/${rel}`, path.join(projectDir, id, rel)));
        const history = path.join(claudeRoot(), 'file-history', id);
        for (const rel of listFiles(history)) files.push(fileEntry('root', `file-history/${id}/${rel}`, path.join(history, rel)));
      } catch (err) {
        blockers.push(`无法读取 Claude 对话附件：${err.message}`);
      }
    }
  } else if (agent === 'codex') {
    const found = findCodexRollouts(id);
    if (!found.length) blockers.push(`源机找不到 Codex 会话文件 rollout-*-${id}.jsonl`);
    else if (found.length > 1) blockers.push(`源机有 ${found.length} 份 ${id} 的 rollout 文件，先手动清理`);
    else files.push(fileEntry('root', path.relative(codexRoot(), found[0]).split(path.sep).join('/'), found[0]));
  } else if (agent !== 'opencode') {
    blockers.push(`不支持的 agent：${agent}`);
  }
  return { files, blockers, warnings };
}

/** opencode 官方导出（源机打包时调用）：写到 file，返回字节数。 */
async function exportOpencode(id, file) {
  const r = await run('opencode', ['export', id], { timeout: OPENCODE_TIMEOUT_MS, env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: '1' } });
  if (r.code !== 0) throw new Error(`opencode export ${id} 失败：${String(r.stderr || r.error?.message || '').trim().slice(0, 300)}`);
  const text = String(r.stdout);
  const parsed = JSON.parse(text);   // 不是合法 JSON 直接抛错（导出损坏不往下搬）
  if (parsed?.info?.id !== id) throw new Error(`opencode export 输出的会话 ID 不是 ${id}`);
  fs.writeFileSync(file, text, { mode: 0o600 });
  return Buffer.byteLength(text);
}

/** 目标机：opencode import（在目标 cwd 里跑，directory / projectID 随之改写）。 */
async function importOpencode(file, cwd) {
  const r = await run('opencode', ['import', file], { cwd, timeout: OPENCODE_TIMEOUT_MS, env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: '1' } });
  if (r.code !== 0) throw new Error(`opencode import 失败：${String(r.stderr || r.stdout || r.error?.message || '').trim().slice(0, 300)}`);
}

/** 目标机已经有这段对话吗（有 = 两边分叉或重复迁移）。claude / codex 带回文件的 sha256 供比对。 */
async function existingOnTarget(agent, id) {
  if (agent === 'claude') {
    const found = findClaudeTranscripts(id);
    return found.length ? { exists: true, paths: found, sha256: await sha256File(found[0]) } : { exists: false };
  }
  if (agent === 'codex') {
    const found = findCodexRollouts(id);
    return found.length ? { exists: true, paths: found, sha256: await sha256File(found[0]) } : { exists: false };
  }
  const r = await run('opencode', ['export', id], { timeout: OPENCODE_TIMEOUT_MS, env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: '1' } });
  return { exists: r.code === 0 && String(r.stdout).trim().startsWith('{') };
}

/** 路径里不许有 .. / 绝对路径（条目来自另一台机器）。 */
function safeJoin(root, rel) {
  const norm = path.posix.normalize(String(rel));
  if (!norm || norm.startsWith('/') || norm === '..' || norm.startsWith('../') || norm.includes('\0')) {
    throw new Error(`非法的相对路径：${rel}`);
  }
  return path.join(root, ...norm.split('/'));
}

/** 目标机：一个对话文件条目该放到哪。 */
function placementOf(agent, entry, targetCwd) {
  if (agent === 'claude') {
    if (entry.base === 'project') {
      const enc = encodeClaudeProject(targetCwd);
      if (!enc) throw new Error(`目标目录太长，Claude 项目目录名会被截断加哈希（算法未公开）：${targetCwd}`);
      return safeJoin(path.join(claudeRoot(), 'projects', enc), entry.rel);
    }
    return safeJoin(claudeRoot(), entry.rel);
  }
  if (agent === 'codex') return safeJoin(codexRoot(), entry.rel);
  throw new Error(`${agent} 的对话不是按文件放的`);
}

function quoteShellArg(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * 官方恢复命令（argv 列表，按顺序 && 连起来执行）。prompt：迁移说明，作为恢复后的第一轮。
 *   claude / codex：交互式恢复命令本身带首轮 prompt（位置参数）。
 *   opencode：TUI 的 `--prompt` 在 `--session` 恢复时不提交（1.19.5 实测：只恢复、输入框为空），所以先
 *   `opencode run -s <id> "<prompt>"`（官方非交互一轮，同一会话），再 `opencode -s <id>` 打开 TUI 接着用。
 */
function resumeArgvs(agent, id, { cwd, prompt = null, extraArgs = [] } = {}) {
  if (agent === 'claude') return [['claude', ...extraArgs, '--resume', id, ...(prompt ? [prompt] : [])]];
  if (agent === 'codex') {
    const cmd = require('../terminal/codex-launch.mts').paneLocalCommand(['codex', 'resume', ...extraArgs]);
    return [[...cmd, ...(cwd ? ['-C', cwd] : []), id, ...(prompt ? [prompt] : [])]];
  }
  if (agent === 'opencode') {
    const tui = ['opencode', ...extraArgs, '--session', id];
    return prompt ? [['opencode', 'run', ...extraArgs, '--session', id, prompt], tui] : [tui];
  }
  throw new Error(`不支持的 agent：${agent}`);
}

/** 送进 shell 的整行：先 cd 到工作目录（claude 按工作目录找项目），再跑恢复命令。 */
function resumeCommandLine(agent, id, opts = {}) {
  let cmd = resumeArgvs(agent, id, opts)
    .map(argv => argv.map((a, i) => (i === 0 || /^[A-Za-z0-9_./:=@%+-]+$/.test(a) ? a : quoteShellArg(a))).join(' '))
    .join(' && ');
  if (agent === 'codex') cmd = `${CODEX_IMAGE_ENV} ${cmd}`;
  return opts.cwd ? `cd ${quoteShellArg(opts.cwd)} && ${cmd}` : cmd;
}

// 原启动参数里沿用的（模型、权限模式之类）；其余（恢复参数、首轮 prompt、不认识的）丢掉并列 warning
const KEEP_FLAGS = {
  claude: { bare: ['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions'], value: ['--model', '--permission-mode', '--add-dir', '--fallback-model'], paths: ['--add-dir'] },
  codex: { bare: ['--no-daemon', '--dangerously-bypass-approvals-and-sandbox', '--full-auto', '--search'], value: ['-m', '--model', '-s', '--sandbox', '-a', '--ask-for-approval', '-p', '--profile', '-c', '--config'], paths: [] },
  opencode: { bare: [], value: ['-m', '--model', '--agent'], paths: [] },
};
const RESUME_FLAGS = new Set(['--resume', '-r', '--continue', '-c', '--session', '-s', '--prompt', '-C', '--cd', '--fork-session', '--fork', '--last']);

/**
 * 源 agent 进程的命令行（ps args，空格拼接）→ 迁移后沿用的参数。路径参数按 mapPath 换成目标机路径，换不了的丢掉。
 * @returns {{ args: string[], dropped: string[] }}
 */
function keptLaunchArgs(agent, commandLine, mapPath = () => null) {
  const spec = KEEP_FLAGS[agent];
  const tokens = String(commandLine || '').trim().split(/\s+/).filter(Boolean);
  const args = [];
  const dropped = [];
  if (!spec) return { args, dropped };
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok.startsWith('-')) continue;
    const eq = tok.indexOf('=');
    const flag = eq > 0 ? tok.slice(0, eq) : tok;
    const isResume = RESUME_FLAGS.has(flag) && !(agent === 'codex' && flag === '-c');
    if (spec.bare.includes(flag)) { args.push(flag); continue; }
    if (spec.value.includes(flag)) {
      const value = eq > 0 ? tok.slice(eq + 1) : tokens[++i];
      if (value === undefined) continue;
      if (spec.paths.includes(flag)) {
        const mapped = mapPath(value);
        if (mapped) args.push(flag, mapped);
        else dropped.push(`${flag} ${value}`);
      } else args.push(flag, value);
      continue;
    }
    if (isResume) { if (eq < 0 && !['--continue', '-c', '--fork-session', '--fork', '--last'].includes(flag)) i++; continue; }
    dropped.push(tok);
  }
  return { args, dropped };
}

/** `<agent> --version` → 版本号；没装 / 认不出返回 null。 */
async function versionOf(agent) {
  const { parseVersion } = require('../machine-stats');
  const r = await run(agent, ['--version'], { timeout: VERSION_TIMEOUT_MS });
  if (r.code !== 0) return null;
  return parseVersion(r.stdout) || parseVersion(r.stderr);
}

/**
 * 登录态（官方命令，2026-11-25 实测退出码）：
 *   claude `auth status`：已登录 0、未登录 1（JSON 里 loggedIn:false）；codex `login status`：已登录 0、未登录 1；
 *   opencode `auth list`：总是 0，只能看「0 credentials」—— 它还能用环境变量里的 API key，所以只提示不阻断。
 * @returns {Promise<{ state: 'ok'|'logged_out'|'unknown', detail: string }>}
 */
async function loginState(agent) {
  const argv = { claude: ['auth', 'status'], codex: ['login', 'status'], opencode: ['auth', 'list'] }[agent];
  const r = await run(agent, argv, { timeout: LOGIN_TIMEOUT_MS, env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: '1' } });
  if (r.error?.code === 'ENOENT') return { state: 'unknown', detail: `没装 ${agent}` };
  if (agent === 'opencode') {
    // eslint-disable-next-line no-control-regex -- 去掉终端颜色码
    const text = String(r.stdout).replace(/\x1b\[[0-9;]*m/g, '');
    return /\b0 credentials\b/.test(text) ? { state: 'unknown', detail: 'opencode 没有登记任何凭据（若用环境变量里的 API key 可忽略）' } : { state: 'ok', detail: '' };
  }
  if (r.code === 0) return { state: 'ok', detail: '' };
  if (r.code === 1) return { state: 'logged_out', detail: `${agent} 未登录（${argv.join(' ')} 退出码 1）` };
  return { state: 'unknown', detail: `${agent} ${argv.join(' ')} 失败：${String(r.stderr || r.error?.message || '').trim().slice(0, 200)}` };
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return ''; }
}

/**
 * Hare 自己的集成在这台机器上装了没有（只读文件，不跑 agent）：
 *   hooks：状态上报（--install-status-hooks）—— 没装迁过去的会话看不到状态、验证等不到 Stop → blocker；
 *   mcp：会话间消息 / 任务工具（--install-messaging）—— 没装只是 agent 用不了 hare_* 工具，投递照常 → warning。
 */
function integrationState(agent) {
  if (agent === 'claude') {
    let mcp = false;
    try { mcp = !!JSON.parse(readText(path.join(home(), '.claude.json')) || '{}').mcpServers?.[MESSAGING_SERVER]; } catch { /* 坏文件当没装 */ }
    return { hooks: readText(path.join(claudeRoot(), 'settings.json')).includes('status.js'), mcp };
  }
  if (agent === 'codex') {
    return {
      hooks: readText(path.join(codexRoot(), 'hooks.json')).includes('status.js'),
      mcp: new RegExp(`^\\[mcp_servers\\.${MESSAGING_SERVER}\\]`, 'm').test(readText(path.join(codexRoot(), 'config.toml'))),
    };
  }
  const cfgDir = path.join(home(), '.config', 'opencode');
  const cfg = readText(path.join(cfgDir, 'opencode.json')) + readText(path.join(cfgDir, 'opencode.jsonc'));
  return { hooks: fs.existsSync(path.join(cfgDir, 'plugins', 'hare-status.js')), mcp: cfg.includes(`"${MESSAGING_SERVER}"`) };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', d => h.update(d)).on('error', reject).on('end', () => resolve(h.digest('hex')));
  });
}

module.exports = {
  AGENTS, claudeRoot, codexRoot, encodeClaudeProject, locateConversation, exportOpencode, importOpencode,
  existingOnTarget, placementOf, safeJoin, resumeArgvs, resumeCommandLine, keptLaunchArgs, versionOf, loginState,
  integrationState, sha256File, quoteShellArg, listFiles, findClaudeTranscripts, findCodexRollouts,
};
