// lib/messaging/install.js
// `hare --install-messaging` / `--remove-messaging`：把 bin/hare-mcp.js 按各家官方方式注册成 stdio MCP 服务。
// 本机装了哪家就注册哪家，幂等（重复执行结果一样，路径变了会更新），可卸载。
//
//   Claude Code：`claude mcp add --transport stdio --scope user hare -- <node> <repo>/bin/hare-mcp.js`（写 ~/.claude.json）
//   Codex：      官方 `codex app-server` 的 config/batchWrite 写 [mcp_servers.hare]（与 /mcp 界面同一条路）。
//                Codex 不把父进程环境整个透传给 MCP 服务，`env_vars` 是放行名单：ZMX_DIR / ZMX_SESSION 认定调用方窗格，
//                HARE_HOME / TMPDIR 决定本机 socket 的路径，都要列进去。卸载用官方 `codex mcp remove`。
//   OpenCode：   本机版本（1.19）的 `opencode mcp add <name> -- <command...>`，在 HOME 下执行写进全局配置。
//                这个版本没有 remove 子命令，卸载时只能提示手动删（不手写 JSONC）。
//
// 改名前注册的那一条（服务名见 lib/legacy-names.js 的 LEGACY_MCP_SERVER）也算我们的：安装时先摘掉它再注册新名字，
// 卸载时两个名字都摘。不摘的话 agent 里同时挂着新旧两个服务，旧的指向已经改名的入口脚本，每次启动都报错。
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { repoRoot, layoutNode } = require('../paths');
const { withCodexAppServer, hasCommand } = require('../agent-hooks');
const { LEGACY_SESSION_ENV, LEGACY_MCP_SERVER } = require('../legacy-names');

const SERVER_NAME = 'hare';
// Codex 的放行名单。改名前启动的会话里只有旧名字的 home 变量，不放行的话 MCP 服务读不到它
// （sessionEnv 的「旧名字其次」就落空了），自定义过配置目录的机器会连错 socket。
const CODEX_ENV_VARS = ['ZMX_DIR', 'ZMX_SESSION', 'HARE_HOME', LEGACY_SESSION_ENV.HARE_HOME, 'TMPDIR'];

/**
 * 注册进各家配置的启动命令。node 用 PATH 上的那个（如 /opt/homebrew/bin/node 这种稳定的链接），
 * 不用 process.execPath —— Homebrew 的 execPath 是 Cellar 里带版本号的路径，升级 node 后就失效了。
 */
function serverCommand({ node = resolveNode(), script = path.join(repoRoot(), 'bin', 'hare-mcp.js') } = {}) {
  return { command: node, args: [script] };
}

function resolveNode() {
  // 安装脚本的目录结构下固定用 <prefix>/bin/node（它本身就是稳定的链接）
  const fixed = layoutNode();
  if (fixed) return fixed;
  const r = spawnSync('which', ['node'], { encoding: 'utf8' });
  const found = r.status === 0 ? r.stdout.trim() : '';
  return found || process.execPath;
}

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, ...opts });
  if (r.error) throw r.error;
  return r;
}

function ok(r, what) {
  if (r.status !== 0) throw new Error(`${what} 失败: ${(r.stderr || r.stdout || '').trim()}`);
  return r;
}

// ── Claude Code ────────────────────────────────────────────────

function removeClaudeEntries(env) {
  // 不存在时 remove 报错，忽略。返回有没有摘掉过东西
  return [SERVER_NAME, LEGACY_MCP_SERVER]
    .map((name) => run('claude', ['mcp', 'remove', '--scope', 'user', name], { env }).status === 0)
    .some(Boolean);
}

function installClaude({ home, cmd }) {
  const env = { ...process.env, HOME: home };
  // 先删后加：路径变了（换了 node / 仓库位置）也能更新；改名前注册的那一条一并摘掉
  removeClaudeEntries(env);
  ok(run('claude', ['mcp', 'add', '--transport', 'stdio', '--scope', 'user', SERVER_NAME, '--', cmd.command, ...cmd.args], { env }), 'claude mcp add');
  return '已注册（user 作用域）';
}

function removeClaude({ home }) {
  return removeClaudeEntries({ ...process.env, HOME: home }) ? '已移除' : '未注册';
}

// ── Codex ──────────────────────────────────────────────────────

function codexMcpRemove(home, name) {
  return run('codex', ['mcp', 'remove', name], { env: { ...process.env, CODEX_HOME: path.join(home, '.codex') } }).status === 0;
}

async function installCodex({ home, cmd }) {
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });   // app-server 要求 CODEX_HOME 已存在
  codexMcpRemove(home, LEGACY_MCP_SERVER);   // 改名前注册的那一条；没有时命令报错，忽略
  await withCodexAppServer({ home }, (request) => request('config/batchWrite', {
    edits: [{
      keyPath: `mcp_servers.${SERVER_NAME}`,
      value: { command: cmd.command, args: cmd.args, env_vars: CODEX_ENV_VARS },
      mergeStrategy: 'replace',
    }],
    reloadUserConfig: true,
  }));
  return '已写入 mcp_servers';
}

function removeCodex({ home }) {
  const removed = [SERVER_NAME, LEGACY_MCP_SERVER].map((name) => codexMcpRemove(home, name));
  return removed.some(Boolean) ? '已移除' : '未注册';
}

// ── OpenCode ───────────────────────────────────────────────────

function installOpencode({ home, cmd }) {
  ok(run('opencode', ['mcp', 'add', SERVER_NAME, '--', cmd.command, ...cmd.args], {
    cwd: home, env: { ...process.env, HOME: home, OPENCODE_DISABLE_AUTOUPDATE: '1' }, input: '',
  }), 'opencode mcp add');
  // 改名前注册的那一条没法用命令摘（没有 remove 子命令，也不手写 JSONC），只能认出来并提示
  return hasLegacyOpencodeEntry(home)
    ? `已注册（全局配置）；另有改名前注册的 "${LEGACY_MCP_SERVER}"，${OPENCODE_MANUAL_REMOVE}`
    : '已注册（全局配置）';
}

const OPENCODE_MANUAL_REMOVE = '本机 OpenCode 版本没有 mcp remove 子命令，请手动从 ~/.config/opencode/opencode.json(c) 的 mcp 里删掉它';

/** OpenCode 全局配置的 mcp 里还有没有改名前注册的那一条（只读文件）。 */
function hasLegacyOpencodeEntry(home) {
  const dir = path.join(home, '.config', 'opencode');
  return ['opencode.json', 'opencode.jsonc'].some((name) => {
    try { return fs.readFileSync(path.join(dir, name), 'utf8').includes(`"${LEGACY_MCP_SERVER}"`); } catch { return false; }
  });
}

function removeOpencode({ home }) {
  const names = [SERVER_NAME, ...(hasLegacyOpencodeEntry(home) ? [LEGACY_MCP_SERVER] : [])].map((n) => `"${n}"`).join('、');
  return `要删的条目：${names}。${OPENCODE_MANUAL_REMOVE}`;
}

/**
 * @param {{ home?: string, has?: (name: string) => boolean, cmd?: {command, args} }} opts
 * @returns {Promise<{claude: string, codex: string, opencode: string}>}
 */
async function installMessaging({ home = os.homedir(), has = hasCommand, cmd = serverCommand() } = {}) {
  const result = { claude: 'skipped', codex: 'skipped', opencode: 'skipped' };
  if (has('claude')) result.claude = installClaude({ home, cmd });
  if (has('codex')) result.codex = await installCodex({ home, cmd });
  if (has('opencode')) result.opencode = installOpencode({ home, cmd });
  return result;
}

async function removeMessaging({ home = os.homedir(), has = hasCommand } = {}) {
  const result = { claude: 'skipped', codex: 'skipped', opencode: 'skipped' };
  if (has('claude')) result.claude = removeClaude({ home });
  if (has('codex')) result.codex = removeCodex({ home });
  if (has('opencode')) result.opencode = removeOpencode({ home });
  return result;
}

module.exports = { installMessaging, removeMessaging, serverCommand, SERVER_NAME, CODEX_ENV_VARS };
