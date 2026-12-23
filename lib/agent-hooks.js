// lib/agent-hooks.js
// 给 Claude Code、Codex、OpenCode、agy 安装工作状态上报（hooks/status.js）。重复执行是幂等的。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { commandRunsScript } = require('./claude-hooks');
const { repoRoot, layoutNode } = require('./paths');
const { LEGACY_OPENCODE_PLUGIN } = require('./legacy-names');
const { helpOffersNoDaemon, installCodexShell, removeCodexShell } = require('./terminal/codex-shell.mts');

const CLAUDE_STATUS_EVENTS = [
  'SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure',
  'PermissionRequest', 'Notification', 'Stop', 'StopFailure', 'SessionEnd',
];
const CODEX_STATUS_EVENTS = [
  'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PermissionRequest', 'Stop', 'Interrupt', 'SessionEnd',
];
// Codex 的 SessionEnd 总是同步执行，声明 async 只会多一条告警。status.js 立即退出，不会拖慢退出。
const CODEX_SYNC_EVENTS = ['SessionEnd'];
const STATUS_SCRIPT_NAME = 'status.js';
const OPENCODE_PLUGIN_NAME = 'hare-status.js';
const CODEX_RPC_TIMEOUT_MS = 20_000;
const DEFAULT_STATUS_SCRIPT = path.join(repoRoot(), 'hooks', STATUS_SCRIPT_NAME);
const CODEX_ARGS_SCRIPT = path.join(repoRoot(), 'bin', 'hare-codex-args.mts');

/**
 * 跑 Hare 某个 .js hook 的命令。安装脚本的目录结构下用 <prefix>/bin/node 的绝对路径：hook 由 agent 起，用的是 agent 的 PATH，
 * 那里的 node 可能是 20.x（hook 要加载 .mts，需要 ≥ 22.18）。源码检出沿用安装 hook 的 Node。
 */
function nodeHookCommand(script) {
  return `${JSON.stringify(layoutNode() || process.execPath)} ${JSON.stringify(script)}`;
}

/** 这条命令是不是在跑我们的 status.js（statusScript 是这次安装用的那份，它所在目录也算我们的）。 */
function isStatusCommand(command, statusScript = DEFAULT_STATUS_SCRIPT) {
  return commandRunsScript(command, STATUS_SCRIPT_NAME, [path.dirname(statusScript)]);
}

/**
 * 让 hooks 表的某个事件跑 handler 这条命令：装过我们这个脚本的（isOurs）原地改成新命令，没装过就加一组。
 * 原地改而不是跳过：从前装的命令可能指向已经不更新的拷贝或删掉了的版本目录。
 */
function upsertHandler(hooks, event, isOurs, { matcher, ...handler }) {
  hooks[event] ??= [];
  const existing = hooks[event].flatMap(group => group.hooks || []).filter(h => isOurs(h.command));
  if (!existing.length) {
    hooks[event].push({ ...(matcher && { matcher }), hooks: [handler] });
    return { added: true, changed: true };
  }
  const outdated = existing.filter(h => h.command !== handler.command);
  for (const h of outdated) h.command = handler.command;
  return { added: false, changed: outdated.length > 0 };
}

/**
 * 往 hooks 表（Claude settings.hooks 与 Codex hooks.json 同构）补上缺的事件，返回新增条数。
 * @param {string} statusScript 要装的 status.js 的绝对路径
 */
function addStatusHandlers(hooks, events, statusScript, { syncEvents = [], suffix = '' } = {}) {
  let added = 0;
  let changed = false;
  const command = nodeHookCommand(statusScript) + suffix;
  for (const event of events) {
    const handler = { type: 'command', command, ...(!syncEvents.includes(event) && { async: true }) };
    const result = upsertHandler(hooks, event, c => isStatusCommand(c, statusScript), handler);
    if (result.added) added += 1;
    changed ||= result.changed;
  }
  return { added, changed };
}

/** 摘掉我们的 handler（isOurs 按命令认），同一组里用户自己的留下；清空的事件连键一起删。返回摘掉的条数。 */
function removeHandlers(hooks, isOurs) {
  let removed = 0;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept = [];
    let ours = 0;
    for (const group of groups) {
      const handlers = (group.hooks || []).filter(h => !isOurs(h.command));
      const found = (group.hooks || []).length - handlers.length;
      ours += found;
      if (!found) kept.push(group);
      else if (handlers.length > 0) kept.push({ ...group, hooks: handlers });
    }
    if (!ours) continue;
    removed += ours;
    if (kept.length > 0) hooks[event] = kept;
    else delete hooks[event];
  }
  return removed;
}

// 安装向导可选的几条 Claude Code hook（option 是 config.json 的 hooks 里的开关名）
const WIZARD_HOOKS = [
  { option: 'guard', event: 'PreToolUse', matcher: 'Bash', script: 'guard.js' },
  { option: 'formatPython', event: 'PostToolUse', matcher: 'Edit|Write', script: 'format-python.sh' },
  { option: 'codeReview', event: 'PreToolUse', matcher: 'Bash', script: 'code-review.sh' },
  { option: 'fixWritePath', event: 'PreToolUse', matcher: 'Write', script: 'fix-write-path.js' },
];

/**
 * 安装向导：把选中的 hook 注册进 Claude 的 hooks 表，直接指向代码目录里的脚本 —— 升级后跟着更新，
 * 脚本依赖的 lib 也一定在（从前复制一份到 <HARE_HOME>/hooks，漏拷一个依赖，危险命令拦截就悄悄失效了）。
 */
function addWizardHooks(hooks, enabled, hooksDir = path.join(repoRoot(), 'hooks')) {
  for (const { option, event, matcher, script } of WIZARD_HOOKS) {
    if (!enabled[option]) continue;
    const file = path.join(hooksDir, script);
    const command = script.endsWith('.js') ? nodeHookCommand(file) : JSON.stringify(file);
    upsertHandler(hooks, event, c => commandRunsScript(c, script, [hooksDir]), { matcher, type: 'command', command });
  }
  if (enabled.status) addStatusHandlers(hooks, CLAUDE_STATUS_EVENTS, path.join(hooksDir, STATUS_SCRIPT_NAME));
  // 已经下线：status.js 报同样的事件，留着旧的那份每个事件会报两次
  removeHandlers(hooks, c => commandRunsScript(c, 'notify.js'));
}

function readJson(file, fallback) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : fallback;
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function installClaude({ home, statusScript }) {
  const file = path.join(home, '.claude', 'settings.json');
  const settings = readJson(file, {});
  settings.hooks ??= {};
  const { added, changed } = addStatusHandlers(settings.hooks, CLAUDE_STATUS_EVENTS, statusScript);
  if (changed) writeJson(file, settings);
  return { added };
}

function installCodexHooksFile({ home, statusScript }) {
  const file = path.join(home, '.codex', 'hooks.json');
  const config = readJson(file, {});
  config.hooks ??= {};
  const { added, changed } = addStatusHandlers(config.hooks, CODEX_STATUS_EVENTS, statusScript, {
    syncEvents: CODEX_SYNC_EVENTS, suffix: ' --codex',
  });
  if (changed) writeJson(file, config);
  return { added };
}

/**
 * 起一个官方 `codex app-server`（JSON-RPC over stdio），完成 initialize 握手后把 request 交给 fn，
 * fn 结束（或出错、超时）后关掉进程。状态上报的信任写入、会话间消息的 MCP 注册都走这一条路 ——
 * 与 Codex 自己的 /hooks、/mcp 界面写配置是同一个接口，不手改 config.toml。
 * @param {{ home: string, codexHome?: string, env?: NodeJS.ProcessEnv, cwd?: string }} opts
 * @param {(request: (method: string, params: object) => Promise<any>) => Promise<any>} fn
 */
function withCodexAppServer({ home, codexHome = path.join(home, '.codex'), env = process.env, cwd }, fn) {
  return new Promise((resolve, reject) => {
    const server = spawn('codex', ['app-server'], {
      env: { ...env, CODEX_HOME: codexHome }, cwd,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.kill();
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error('codex app-server 响应超时')), CODEX_RPC_TIMEOUT_MS);
    const pending = new Map();
    let nextId = 1;
    let buffered = '';

    const request = (method, params) => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { res, rej });
      server.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });

    server.stdin.on('error', fail);
    server.on('error', fail);
    // 提前退出（CODEX_HOME 不存在、版本不认 app-server 等）时立刻报错，不要干等到超时
    server.on('exit', (code) => fail(new Error(`codex app-server 意外退出（code=${code}）`)));
    server.stdout.on('data', (chunk) => {
      buffered += chunk;
      const lines = buffered.split('\n');
      buffered = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch (error) { fail(error); return; }
        const waiter = pending.get(msg.id);
        if (!waiter) continue;
        pending.delete(msg.id);
        if (msg.error) waiter.rej(new Error(msg.error.message));
        else waiter.res(msg.result);
      }
    });

    (async () => {
      await request('initialize', { clientInfo: { name: 'hare', title: 'Hare', version: '1' } });
      server.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
      return fn(request);
    })().then((result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      server.kill();
      resolve(result);
    }, fail);
  });
}

/**
 * 与 Codex 的 /hooks 界面相同的信任流程：hooks/list 取当前哈希，config/batchWrite 写入 hooks.state。
 * Codex 只运行哈希匹配的 hook，且只放行本项目的 status.js（按路径认，见 commandRunsScript），
 * 用户其它 hook —— 哪怕也叫 status.js —— 仍由用户自己审。
 */
function trustCodexStatusHooks({ home, cwd = home, statusScript = DEFAULT_STATUS_SCRIPT }) {
  return withCodexAppServer({ home }, async (request) => {
    const { data } = await request('hooks/list', { cwds: [cwd] });
    const ours = data[0].hooks.filter(h =>
      isStatusCommand(h.command, statusScript) && h.trustStatus !== 'trusted' && h.trustStatus !== 'managed');
    if (ours.length > 0) {
      await request('config/batchWrite', {
        edits: [{
          keyPath: 'hooks.state',
          value: Object.fromEntries(ours.map(h => [h.key, { trusted_hash: h.currentHash }])),
          mergeStrategy: 'upsert',
        }],
        reloadUserConfig: true,
      });
    }
    return ours.length;
  });
}

// agy（Antigravity CLI）的全局 hooks.json：顶层是具名 hook，各事件是处理器的扁平列表（官方文档 agy-customizations/docs/hooks.md）。
// hook 同步执行、挡住 agent 循环，status.js 只读 stdin、fork 出后台进程就退出。
const AGY_HOOK_NAME = 'hare-status';
const AGY_STATUS_EVENTS = ['SessionStart', 'PreInvocation', 'Stop'];
const AGY_HOOK_TIMEOUT_SECONDS = 10;

function agyHooksFile(home) {
  return path.join(home, '.gemini', 'config', 'hooks.json');
}

function installAgyHooks({ home, statusScript }) {
  const file = agyHooksFile(home);
  const config = readJson(file, {});
  const handler = { type: 'command', command: `${nodeHookCommand(statusScript)} --agy`, timeout: AGY_HOOK_TIMEOUT_SECONDS };
  const spec = Object.fromEntries(AGY_STATUS_EVENTS.map(event => [event, [handler]]));
  const changed = JSON.stringify(config[AGY_HOOK_NAME]) !== JSON.stringify(spec);
  if (changed) {
    config[AGY_HOOK_NAME] = spec;
    writeJson(file, config);
  }
  return { file, changed };
}

function opencodePluginPath(home, name) {
  return path.join(home, '.config', 'opencode', 'plugins', name);
}

function installOpencodePlugin({ home, statusScript }) {
  const pluginSource = path.join(path.dirname(statusScript), 'opencode-status.mjs');
  const file = opencodePluginPath(home, OPENCODE_PLUGIN_NAME);
  // 改名前装的插件文件换了名字：不删的话 OpenCode 两个都加载，每个事件上报两次
  // （旧文件引的导出名也已经不存在，加载时还会报错）。
  fs.rmSync(opencodePluginPath(home, LEGACY_OPENCODE_PLUGIN), { force: true });
  // OpenCode 把插件文件的每个导出都当成一个插件，所以只导出这一个
  const content = `// 由 hare --install-status-hooks 生成
import { createHareStatus } from ${JSON.stringify(pluginSource)};
export const HareStatus = createHareStatus({ node: ${JSON.stringify(layoutNode() || process.execPath)} });
`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const changed = !fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content;
  if (changed) fs.writeFileSync(file, content);
  return { file, changed };
}

function hasCommand(name) {
  return spawnSync('which', [name], { stdio: 'ignore' }).status === 0;
}

/**
 * 手敲的 codex 也要带 --no-daemon，hook 才落在会话自己的进程下（lib/terminal/codex-shell.mts）。
 * 这版 Codex 不认 --no-daemon 时（老版本，也没有共享后台）不写，之前写过的摘掉。
 */
function codexShellStep({ home, codexArgsScript, loginShell }) {
  const help = spawnSync('codex', ['--help'], { encoding: 'utf8', timeout: 20_000 });
  if (!helpOffersNoDaemon(`${help.stdout || ''}${help.stderr || ''}`)) {
    const removed = removeCodexShell(home);
    return `这版 Codex 不认 --no-daemon，不写 shell 函数${removed.length ? `（已从 ${removed.map(f => path.basename(f)).join('、')} 摘掉旧的）` : ''}`;
  }
  const shell = installCodexShell({ home, node: layoutNode() || process.execPath, script: codexArgsScript, loginShell });
  return `shell 函数${shell.length ? `写入 ${shell.map(f => path.basename(f)).join('、')}` : '已是最新'}`;
}

/**
 * 给本机装了的 agent 全部安装，返回每家的结果；没装的 agent 记为 skipped。
 * @param {{ home?: string, statusScript: string, codexArgsScript?: string, loginShell?: string }} options
 */
async function installStatusHooks({ home = os.homedir(), statusScript, codexArgsScript = CODEX_ARGS_SCRIPT, loginShell }) {
  const result = { claude: 'skipped', codex: 'skipped', opencode: 'skipped', agy: 'skipped' };
  if (hasCommand('claude') || fs.existsSync(path.join(home, '.claude'))) {
    result.claude = `新增 ${installClaude({ home, statusScript }).added} 条`;
  }
  if (hasCommand('codex')) {
    const { added } = installCodexHooksFile({ home, statusScript });
    const trusted = await trustCodexStatusHooks({ home, statusScript });
    result.codex = `新增 ${added} 条，信任 ${trusted} 条，${codexShellStep({ home, codexArgsScript, loginShell })}`;
  }
  if (hasCommand('opencode')) {
    result.opencode = installOpencodePlugin({ home, statusScript }).changed ? '已写入插件' : '插件已是最新';
  }
  if (hasCommand('agy')) {
    result.agy = installAgyHooks({ home, statusScript }).changed ? '已写入 hooks.json' : 'hooks.json 已是最新';
  }
  return result;
}

/** 卸载：Claude 的摘除由 removeOurHooks 负责，这里只管 Codex（含 rc 文件里的 codex 函数）、OpenCode 和 agy。 */
function removeStatusHooks({ home = os.homedir(), statusScript = DEFAULT_STATUS_SCRIPT } = {}) {
  const agyFile = agyHooksFile(home);
  if (fs.existsSync(agyFile)) {
    const config = readJson(agyFile, {});
    if (config[AGY_HOOK_NAME]) {
      delete config[AGY_HOOK_NAME];
      writeJson(agyFile, config);
    }
  }
  const codexFile = path.join(home, '.codex', 'hooks.json');
  if (fs.existsSync(codexFile)) {
    const config = readJson(codexFile, {});
    if (config.hooks && removeHandlers(config.hooks, c => isStatusCommand(c, statusScript)) > 0) writeJson(codexFile, config);
  }
  for (const name of [OPENCODE_PLUGIN_NAME, LEGACY_OPENCODE_PLUGIN]) fs.rmSync(opencodePluginPath(home, name), { force: true });
  removeCodexShell(home);
}

module.exports = {
  AGY_HOOK_NAME,
  AGY_STATUS_EVENTS,
  CLAUDE_STATUS_EVENTS,
  CODEX_STATUS_EVENTS,
  addWizardHooks,
  installAgyHooks,
  installClaude,
  installCodexHooksFile,
  installOpencodePlugin,
  installStatusHooks,
  removeStatusHooks,
  trustCodexStatusHooks,
  withCodexAppServer,
  hasCommand,
  readJson,
  writeJson,
};
