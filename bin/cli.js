#!/usr/bin/env node
// 先查 Node 版本：后端有 TypeScript（.mts），Node ≥ 22.18 才能直接跑（docs/typescript.md）。
// 低于它时下面任何一个 require('*.mts') 都只会抛 ERR_UNKNOWN_FILE_EXTENSION，看不出是 Node 太旧。
{
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 18)) {
    console.error(`❌ Hare 需要 Node ≥ 22.18，这个是 ${process.version}（${process.execPath}）。`);
    console.error('   用安装脚本装的 hare 启动器会自带一份满足要求的 Node（docs/install.md）；或把 PATH 里的 node 升级到 22.18 以上（Node 20 已停止维护）。');
    process.exit(1);
  }
}
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { saveConfig, defaultConfig, readRawConfig, getBaseDir, getHooksDir } = require('../lib/config');
const { sessionEnv } = require('../lib/legacy-names');
// 「哪几条 hook 是我们装的」判据单独成模块（lib/claude-hooks.js），带单测
const { hasHookScript, removeOurHooks } = require('../lib/claude-hooks');
const { addStatusHandlers, CLAUDE_STATUS_EVENTS, installStatusHooks, removeStatusHooks } = require('../lib/agent-hooks');

// `msg` / `task` / `machines` 子命令走本机 socket（msg 还要从 stdin 读消息正文），不能让交互向导的 readline 先把 stdin 占住；
// `agents` 由 tmux 恢复钩子 / 开机脚本在后台调用，占着 stdin 的 readline 会让进程不退出
// `zmx` 把终端原样交给 zmx（attach 要独占 stdin）；`doctor` / `setup` / `upgrade` / `server` 由安装脚本在 `curl | sh` 里调用，
// 那时 stdin 是脚本本身，不能被 readline 读走（要输入密码时各自开不回显的读取）
const rl = ['msg', 'task', 'machines', 'agents', 'annotations', 'zmx', 'doctor', 'setup', 'join', 'upgrade', 'server'].includes(process.argv[2]) ? null : readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((r) => rl.question(q, r));

// ---- crontab 自启动管理（行的生成与增删在 lib/crontab.js，带单测）----
const {
  CRONTAB_MARKER, buildCrontabLines: buildCrontabLinesFor, stripOurCrontabLines, crontabWithOurLines,
  readCrontab, writeCrontab,
} = require('../lib/crontab');

function buildCrontabLines() {
  return buildCrontabLinesFor({
    nodePath: process.execPath,
    cliPath: __filename,
    baseDir: getBaseDir(),
    hareHome: sessionEnv('HARE_HOME'),
  });
}

function installCrontab() {
  const content = crontabWithOurLines(readCrontab(), buildCrontabLines());
  if (content === null) {
    console.log('⚠️  crontab 中已有 hare 条目，跳过（可先 --crontab remove 再重装）');
    return false;
  }
  writeCrontab(content);
  console.log('✅ crontab 已安装:');
  console.log(`  @reboot      — 开机自动启动 daemon`);
  console.log(`  */5 * * * *  — 每5分钟检查，崩溃后自动拉起`);
  console.log(`  17 * * * *   — 每小时上报 Claude/Codex 用量到 Dashboard`);
  console.log(`  日志: ${path.join(getBaseDir(), 'daemon.log')} / usage-report.log`);
  return true;
}

function removeCrontab() {
  const existing = readCrontab();
  if (!existing.includes(CRONTAB_MARKER)) {
    console.log('crontab 中无 hare 条目');
    return false;
  }
  // 连同每小时用量上报那行一起摘掉（从前只删 daemon 两行，上报卸完还在跑）
  writeCrontab(stripOurCrontabLines(existing));
  console.log('✅ crontab 条目已移除');
  return true;
}

/**
 * 读 ~/.claude/settings.json。解析失败直接中止：向导最后会整文件写回，
 * 从前在这里把解析失败当成 {}，用户一处语法错误就换来整份设置（权限、env、模型）被清空。
 */
function readClaudeSettingsOrExit(file) {
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    console.error(`❌ ${file} 不是合法的 JSON（${e.message}），先修好它再运行向导；本次未做任何改动。`);
    process.exit(1);
  }
}

async function main() {
  console.log('\n🔔 Hare（狡兔）安装向导\n');
  console.log('本工具为 Claude Code 配置 hooks，并接入 Web Dashboard。\n');

  // 先读 settings：读不了就在提问、写配置、复制脚本之前中止，不留半套安装
  const claudeSettingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  const claudeSettings = readClaudeSettingsOrExit(claudeSettingsPath);

  const config = defaultConfig();

  // 1. 选择 hooks
  console.log('\n请选择要启用的 hooks (回车默认全部启用):');
  const h1 = await ask('  会话事件上报 (Stop/Notification → Dashboard 小人状态与提示音) [Y/n]: ');
  config.hooks.notify = h1.trim().toLowerCase() !== 'n';
  const h2 = await ask('  危险命令拦截 [Y/n]: ');
  config.hooks.guard = h2.trim().toLowerCase() !== 'n';
  const h3 = await ask('  Python 代码格式化 [Y/n]: ');
  config.hooks.formatPython = h3.trim().toLowerCase() !== 'n';
  const h4 = await ask('  Commit 前代码审查 [Y/n]: ');
  config.hooks.codeReview = h4.trim().toLowerCase() !== 'n';

  const h6 = await ask('  Write 工具相对路径修复 (子 agent 写文件路径 undefined 修复) [Y/n]: ');
  config.hooks.fixWritePath = h6.trim().toLowerCase() !== 'n';

  if (config.hooks.formatPython) {
    const fmt = await ask('  Python 格式化工具 (black/autopep8) [black]: ');
    if (fmt.trim()) config.pythonFormatter = fmt.trim();
  }

  // 2. Web Dashboard 配置
  console.log('\n--- Web Dashboard 配置 ---');
  const enableDash = await ask('是否启用 Web Dashboard？(y/N): ');
  if (enableDash.trim().toLowerCase() === 'y') {
    const serverUrl = await ask('中央服务器 WebSocket 地址 (如 ws://your-server:3000/ws): ');
    const machineToken = await ask('Machine Token (在中央服务器 MACHINE_TOKENS 环境变量中配置): ');
    const defaultWorkDir = await ask('默认工作目录 (文件浏览器起始路径，留空用 home 目录): ');
    config.centralServer = {
      enabled: true,
      url: serverUrl.trim(),
      machineToken: machineToken.trim(),
      machineId: ''
    };
    config.defaultWorkDir = defaultWorkDir.trim();
    console.log('✅ Web Dashboard 已启用，daemon 启动后自动连接中央服务器');
  } else {
    config.centralServer = { enabled: false, url: '', machineToken: '', machineId: '' };
  }

  // 3. 保存配置。终端后端段不在问题里：原来写过的原样留着（显式选了 tmux 的机器重跑向导不会被换成 zmx），
  // 没写过的不写 —— 吃默认值 zmx（docs/terminal-backends.md）
  config.terminal = readRawConfig().terminal;
  saveConfig(config);
  console.log(`\n✅ 配置已保存到 ${path.join(getBaseDir(), 'config.json')}`);
  printTerminalBackend();

  // 4. 复制 hooks 脚本到 ~/.hare/
  const hooksDir = getHooksDir();
  const libDir = path.join(getBaseDir(), 'lib');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.mkdirSync(libDir, { recursive: true });

  const srcRoot = path.resolve(__dirname, '..');
  // 复制 hooks
  for (const f of ['notify.js', 'guard.js', 'status.js', 'opencode-status.mjs', 'format-python.sh', 'code-review.sh', 'fix-write-path.js']) {
    const src = path.join(srcRoot, 'hooks', f);
    const dst = path.join(hooksDir, f);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, 0o755);
    }
  }
  // 复制 lib
  for (const f of ['config.js', 'paths.js', 'legacy-names.js', 'ipc.js', 'daemon.js', 'session-registry.js']) {
    const src = path.join(srcRoot, 'lib', f);
    const dst = path.join(libDir, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, dst);
  }
  console.log(`✅ Hook 脚本已安装到 ${hooksDir}`);

  // 5. 注入 hooks 到 ~/.claude/settings.json（开头已读入）
  if (!claudeSettings.hooks) claudeSettings.hooks = {};

  const hooksBase = getHooksDir();
  const nodeCmd = (script) => `node ${path.join(hooksBase, script)}`;
  const shCmd = (script) => path.join(hooksBase, script);

  if (config.hooks.notify) {
    for (const event of ['Stop', 'Notification']) {
      if (!claudeSettings.hooks[event]) claudeSettings.hooks[event] = [];
      if (!hasHookScript(claudeSettings.hooks[event], 'notify.js')) {
        claudeSettings.hooks[event].push({
          hooks: [{ type: 'command', command: nodeCmd('notify.js') }]
        });
      }
    }
  }

  if (config.hooks.guard) {
    if (!claudeSettings.hooks.PreToolUse) claudeSettings.hooks.PreToolUse = [];
    if (!hasHookScript(claudeSettings.hooks.PreToolUse, 'guard.js')) {
      claudeSettings.hooks.PreToolUse.push({
        matcher: 'Bash',
        hooks: [{ type: 'command', command: nodeCmd('guard.js') }]
      });
    }
  }

  if (config.hooks.formatPython) {
    if (!claudeSettings.hooks.PostToolUse) claudeSettings.hooks.PostToolUse = [];
    if (!hasHookScript(claudeSettings.hooks.PostToolUse, 'format-python.sh')) {
      claudeSettings.hooks.PostToolUse.push({
        matcher: 'Edit|Write',
        hooks: [{ type: 'command', command: shCmd('format-python.sh') }]
      });
    }
  }

  if (config.hooks.codeReview) {
    if (!claudeSettings.hooks.PreToolUse) claudeSettings.hooks.PreToolUse = [];
    if (!hasHookScript(claudeSettings.hooks.PreToolUse, 'code-review.sh')) {
      claudeSettings.hooks.PreToolUse.push({
        matcher: 'Bash',
        hooks: [{ type: 'command', command: shCmd('code-review.sh') }]
      });
    }
  }

  if (config.hooks.fixWritePath) {
    if (!claudeSettings.hooks.PreToolUse) claudeSettings.hooks.PreToolUse = [];
    if (!hasHookScript(claudeSettings.hooks.PreToolUse, 'fix-write-path.js')) {
      claudeSettings.hooks.PreToolUse.push({
        matcher: 'Write',
        hooks: [{ type: 'command', command: nodeCmd('fix-write-path.js') }]
      });
    }
  }

  // 会话工作状态上报（黄灯/绿灯）。必须带 async:true，否则同步 hook 会拖慢 Claude。
  if (config.hooks.status) {
    addStatusHandlers(claudeSettings.hooks, CLAUDE_STATUS_EVENTS, path.join(srcRoot, 'hooks', 'status.js'));
  }

  fs.mkdirSync(path.dirname(claudeSettingsPath), { recursive: true });
  fs.writeFileSync(claudeSettingsPath, JSON.stringify(claudeSettings, null, 2), 'utf-8');
  console.log(`✅ Hooks 已注入 ${claudeSettingsPath}`);

  console.log('\n🎉 安装完成! Claude Code hooks 已就绪。\n');
  // 还没发布到 npm：命令要么是 `npm link` 之后的 hare，要么直接跑这个文件（与 README「安装」一节一致）
  console.log(`管理命令（没执行过 npm link 的机器，把 hare 换成 node ${__filename}）:`);
  console.log('  hare                # 重新配置');
  console.log('  hare --remove       # 卸载');
  console.log('  hare --install-status-hooks # 给 Claude Code / Codex / OpenCode 安装黄灯状态上报');
  console.log('  hare --daemon start # 启动守护进程 (ws-client + hook 事件转发)');
  console.log('  hare --daemon stop  # 停止守护进程');
  console.log('  hare --daemon status# 查看状态');
  console.log('  hare --server start # 启动 Web Dashboard');
  console.log('  hare --server stop  # 停止 Web Dashboard');
  console.log('  hare --server status# 查看 Dashboard 状态');
  console.log('  sudo hare --deploy dashboard # 部署为 Dashboard 服务器（systemd 自启动）');
  console.log('  sudo hare --deploy client    # 部署为客户端（systemd 自启动）\n');

  // 6. crontab 自启动（可选）
  const enableCron = await ask('是否配置 crontab 开机自启 + 5分钟看门狗？(y/N): ');
  if (enableCron.trim().toLowerCase() === 'y') {
    installCrontab();
  }

  rl.close();
}

/**
 * 终端后端自检（lib/terminal/report.mts）：新建会话用哪个后端、zmx 装没装 / 版本 / 在不在 PATH 里。
 * 向导、join、--daemon status 都打印它；不能用时把两条出路（装 zmx / 配置里改回 tmux）一起打出来。
 */
function printTerminalBackend() {
  const report = require('../lib/terminal/report.mts').backendReport({ pathLabel: '当前 PATH' });
  for (const line of report.lines) console.log(line);
  if (!report.ok) console.log('  （由 launchd / systemd 托管的 daemon 用 `hare service install` 时的 PATH；解决之前 daemon 启动会直接报错退出）');
  return report;
}

// 处理子命令与各种 --flag
const args = process.argv.slice(2);

/** `--name value` 与 `--name=value` 两种写法都认。 */
function flagValue(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && args[i + 1] && !args[i + 1].startsWith('--')) return args[i + 1];
  const eq = args.find(a => a.startsWith(`--${name}=`));
  return eq ? eq.slice(name.length + 3) : fallback;
}

// 读一行不回显的输入（密码）：lib/prompt.mts（`hare server init` 也用它）
const { promptHidden } = require('../lib/prompt.mts');

// ── hare join：用一次性邀请码把这台机器装上 ───────────
// 以前这一步是：照抄 40 行 config.json、让管理员改 dashboard 的 systemd unit 加一条
// MACHINE_TOKENS、重启服务。现在只要服务器地址 + 邀请码，配置里只落 3 个字段。
if (args[0] === 'msg') {
  // ── hare msg：会话间消息（docs/session-messaging.md），经本机 daemon 的 socket 转给 relay
  require('../lib/messaging/cli').run(args.slice(1)).then((code) => { process.exitCode = code; });
} else if (args[0] === 'annotations') {
  require('../lib/messaging/annotations-cli.mts').run(args.slice(1)).then(code => { process.exitCode = code; });
} else if (args[0] === 'task') {
  // ── hare task：任务看板（docs/agent-tasks.md 3.1 节），与 msg 同一个本机 socket
  require('../lib/messaging/task-cli').runTask(args.slice(1)).then((code) => { process.exitCode = code; });
} else if (args[0] === 'machines') {
  // ── hare machines：各机器负载与 agent 版本；--suggest 按用途推荐目标机（4.3 节）
  require('../lib/messaging/task-cli').runMachines(args.slice(1)).then((code) => { process.exitCode = code; });
} else if (args[0] === 'agents') {
  // ── hare agents restore：tmux 崩溃重建后按对话绑定台账接回 agent 对话（lib/agent-restore.js）
  require('../lib/agents-cli').run(args.slice(1)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(`agents restore 失败: ${e.message}`);
    process.exitCode = 1;
  });
} else if (args[0] === 'zmx') {
  // ── hare zmx <zmx 的参数…>：用 Hare 的 socket 目录跑 zmx（docs/terminal-backends.md「在自己的终端里附着」）。
  // daemon 建的 zmx 会话在 <HARE_HOME>/zmx 下，不在 zmx 自己的默认目录里；`hare zmx list`、`hare zmx attach <名字>`
  // 看到的就是 Dashboard 里的那一批。参数原样传给 zmx，退出码原样带回。
  try {
    process.exitCode = require('../lib/terminal/zmx-exec.mts').runZmxInTerminal(args.slice(1));
  } catch (e) {
    console.error(`hare zmx 失败: ${e.message}`);
    process.exitCode = 1;
  }
} else if (args[0] === 'doctor') {
  // ── hare doctor：逐项自检并给修法（docs/install.md 第 5 节）
  require('../lib/doctor.mts').runDoctorCli(args.slice(1)).then((code) => { process.exitCode = code; }, (e) => {
    console.error(`doctor 失败: ${e.stack || e.message}`);
    process.exitCode = 1;
  });
} else if (args[0] === 'server') {
  // ── hare server init：数据目录、管理员、托管，打印访问地址（lib/server-init.mts，docs/install.md 第 9 节）
  if (args[1] !== 'init') {
    console.error('用法: hare server init [--admin <用户名>] [--port 3000] [--host 0.0.0.0] [--data-dir <目录>] [--no-service]');
    console.error('  前台直接跑 relay 仍是 hare --server start');
    process.exit(1);
  }
  require('../lib/server-init.mts').runServerInit({
    admin: flagValue('admin'), port: Number(flagValue('port', '3000')), host: flagValue('host', '0.0.0.0'),
    dataDir: flagValue('data-dir'), service: !args.includes('--no-service'),
  }).then((code) => { process.exitCode = code; }, (e) => {
    console.error(`❌ ${e.stack || e.message}`);
    process.exitCode = 1;
  });
} else if (args[0] === 'upgrade') {
  // ── hare upgrade：换到新版本、按顺序重启、没连上就回滚（lib/upgrade.mts，docs/install.md 第 7 节）
  require('../lib/upgrade.mts').runUpgrade({
    version: flagValue('version'), ref: flagValue('ref'), bundleUrl: flagValue('bundle-url'),
    force: args.includes('--force'), timeoutSeconds: Number(flagValue('timeout', '60')),
  }).then((code) => { process.exitCode = code; }, (e) => {
    console.error(`❌ 升级失败: ${e.stack || e.message}`);
    process.exitCode = 1;
  });
} else if (args[0] === 'join' || args[0] === 'setup') {
  // ── hare join / hare setup：一步到位的装机流水（lib/setup.mts，docs/install.md 第 6 节）。
  // join = 用邀请码加入 relay + 后面全部；setup = 已经加入过的机器重跑后面全部。每步可跳过、可重跑。
  const server = flagValue('server');
  const code = flagValue('code');
  if (args[0] === 'join' && (!server || !code)) {
    console.error('用法: hare join --server <relay 地址> --code <邀请码> [--machine-id <名字>] [--label <备注>]');
    console.error('        [--no-service] [--no-hooks] [--no-messaging] [--wait <秒>] [--join-only]');
    console.error('        [--ca-file <CA 证书>] [--insecure-skip-tls-verify]   # relay 用自签 / 内网 CA 证书时');
    console.error('  邀请码由管理员签发: hare invite --server <地址> --user <管理员>，或 Dashboard 侧栏「开发机」面板');
    process.exit(1);
  }
  // relay 的证书规则（docs/install.md「relay 证书校验」）：写进 centralServer.caFile / insecureSkipTlsVerify
  const tlsFlags = { caFile: flagValue('ca-file') || undefined, insecureSkipTlsVerify: args.includes('--insecure-skip-tls-verify') };
  if (args.includes('--join-only')) {
    // 旧行为：只换令牌、写配置
    require('../lib/join').join({ server, code, machineId: flagValue('machine-id'), label: flagValue('label'), ...tlsFlags })
      .then(({ machineId, wsUrl, configPath }) => {
        console.log(`✅ 装机完成: ${machineId} → ${wsUrl}`);
        console.log(`配置已写入 ${configPath}（只写了 machineId 与 centralServer，其余走默认值）`);
        const backend = printTerminalBackend();
        console.log(backend.ok ? '下一步: hare setup   # 托管 + 状态 hook + MCP 工具 + 确认连上'
          : '下一步: 先按上面二选一，再 hare setup');
      })
      .catch((e) => { console.error(`❌ 装机失败: ${e.message}`); process.exit(1); });
  } else {
    require('../lib/setup.mts').runSetup({
      server, code: args[0] === 'join' ? code : null, machineId: flagValue('machine-id'), label: flagValue('label'), ...tlsFlags,
      service: !args.includes('--no-service'), hooks: !args.includes('--no-hooks'), messaging: !args.includes('--no-messaging'),
      waitSeconds: Number(flagValue('wait', '20')),
    }).then(({ ok }) => { process.exitCode = ok ? 0 : 1; }, (e) => {
      console.error(`❌ ${e.stack || e.message}`);
      process.exitCode = 1;
    });
  }

// ── hare invite：管理员签发一次性邀请码 ───────────────
} else if (args[0] === 'invite') {
  const { requestInvite } = require('../lib/join');
  const server = flagValue('server');
  const username = flagValue('user');
  if (!server || !username) {
    console.error('用法: hare invite --server <dashboard 地址> --user <管理员> [--machine-id <机器>] [--label <备注>] [--ttl <分钟>]');
    console.error('        [--ca-file <CA 证书>] [--insecure-skip-tls-verify]   # relay 用自签 / 内网 CA 证书时（不给就用本机配置里的）');
    console.error('  --machine-id 指名某台机器：此码只能换成它的 token，也是给已有机器换 token 的唯一途径');
    process.exit(1);
  }
  (async () => {
    const password = flagValue('password') || process.env.HARE_PASSWORD || await promptHidden(`${username} 的密码: `);
    const machineId = flagValue('machine-id');
    const invite = await requestInvite({
      server, username, password, machineId,
      label: flagValue('label'),
      caFile: flagValue('ca-file') || undefined, insecureSkipTlsVerify: args.includes('--insecure-skip-tls-verify'),
      ttlMinutes: flagValue('ttl') ? Number(flagValue('ttl')) : undefined,
    });
    const until = new Date(invite.expiresAt).toLocaleString();
    console.log(`\n邀请码: ${invite.code}`);
    console.log(`有效期至: ${until}（一次性，用过即废）`);
    if (invite.machineId) console.log(`仅限机器: ${invite.machineId}`);
    // 不写 --machine-id 占位符：照抄进 shell 时 `<…>` 会被当成重定向。没指名机器时新机器默认用自己的主机名
    const joinArgs = `--server ${invite.httpBase} --code ${invite.code}`;
    console.log('\n在新机器上执行（一条命令：装 Node / zmx / Hare，加入 relay，装托管、状态 hook 与 MCP 工具）：');
    // 新机器照这台机器的装法装：Release 整包装的就装最新 Release；按 ref 装的装同一个 ref；git 检出的装 main 的源码
    const build = require('../lib/version-info.mts').buildInfo();
    const refArg = build.source === 'release' ? '' : `--ref ${build.source === 'ref' ? build.ref : 'main'} `;
    console.log(`  curl -fsSL ${require('../lib/release-source.mts').installScriptUrl()} | sh -s -- ${refArg}${joinArgs}`);
    console.log('已经装了 hare 的机器：');
    console.log(`  hare join ${joinArgs}`);
    console.log(machineId ? '' : '（机器名默认取新机器的主机名，要换名字在末尾加 --machine-id <名字>）\n');
    rl.close();
  })().catch((e) => { console.error(`❌ 签发失败: ${e.message}`); process.exit(1); });

// ── hare service：把 daemon 交给系统托管 ──────────────
} else if (args[0] === 'service') {
  const svc = require('../lib/service');
  const sub = args[1] || 'status';
  try {
    if (sub === 'install') {
      const { platform, file, hints } = svc.installService();
      console.log(`✅ 已安装并启动（${platform}）: ${file}`);
      for (const h of hints) console.log(`  ${h}`);
    } else if (sub === 'uninstall') {
      const { platform, file, existed } = svc.uninstallService();
      console.log(existed ? `✅ 已卸载（${platform}）: ${file}` : `未安装（${platform}）`);
    } else {
      const st = svc.serviceStatus();
      console.log(`平台: ${st.platform || '不支持'}`);
      console.log(`托管文件: ${st.file || '-'} ${st.installed ? '(已安装)' : '(未安装)'}`);
      if (st.detail) console.log(st.detail);
    }
  } catch (e) {
    console.error(`❌ ${e.message}`);
    process.exit(1);
  }
  rl.close();

} else if (args.includes('--daemon')) {
  const { loadConfig } = require('../lib/config');
  const cfg = loadConfig();
  const sub = args[args.indexOf('--daemon') + 1] || 'status';

  if (sub === 'start') {
    // 双向交互移除后 daemon 只负责 ws-client + evt 轮询，仅需 centralServer 配置
    const hasCentralServer = cfg.centralServer?.enabled && cfg.centralServer?.url && cfg.centralServer?.machineToken;
    if (!hasCentralServer) {
      console.log('❌ 请先配置 centralServer (url/machineToken)');
      console.log(`运行安装向导: hare（或 node ${__filename}）`);
      process.exit(1);
    }
    const { startDaemon } = require('../lib/daemon');
    // --foreground 由 launchd/systemd 的 unit 用；人和脚本直接敲 start 时默认脱离到后台
    startDaemon({ foreground: args.includes('--foreground') })
      // 前台模式里 daemon 自己的定时器/连接会把事件循环撑住；后台模式下这里关掉
      // 顶层那个 readline 之后进程就该退出 —— 不关它会一直挂着等 stdin。
      .then(() => rl.close())
      .catch(e => {
        console.error('启动失败:', e.message);
        process.exit(1);
      });
  } else if (sub === 'stop') {
    const { stopDaemon } = require('../lib/daemon');
    stopDaemon();
    rl.close();
  } else {
    const { isRunning, readPidFile, getLogPath } = require('../lib/daemon');
    const running = isRunning();
    console.log(`守护进程状态: ${running ? '✅ 运行中' : '❌ 未运行'}`);
    if (running) console.log(`PID: ${readPidFile()?.pid}`);
    console.log(`日志: ${getLogPath()}`);
    printTerminalBackend();
    console.log('完整自检（Node、托管、relay 连通与令牌、hook、磁盘）: hare doctor');
    rl.close();
  }
} else if (args.includes('--server')) {
  const { loadConfig, getBaseDir } = require('../lib/config');
  const cfg = loadConfig();
  const sub = args[args.indexOf('--server') + 1] || 'status';
  const serverCfg = cfg.server || {};
  const pidPath = path.join(getBaseDir(), 'server.pid');

  if (sub === 'start') {
    const tokens = serverCfg.machineTokens || [];
    if (tokens.length === 0) {
      console.log('⚠️  未配置 server.machineTokens，开发机将无法连接');
      console.log('请在 config.json 的 server.machineTokens 中添加 token');
    }
    // 设置 env 供 relay.js 读取（兼容旧逻辑）
    process.env.MACHINE_TOKENS = tokens.join(',');
    const port = serverCfg.port || 3000;
    const host = serverCfg.host || '0.0.0.0';
    const { startServer } = require('../packages/server/index');
    startServer({ port, host, machineTokens: tokens, preview: serverCfg.preview });
    fs.mkdirSync(path.dirname(pidPath), { recursive: true });
    fs.writeFileSync(pidPath, String(process.pid));
    // 退出由 startServer 的信号处理负责（先以 1012 关掉所有连接，半秒后退出），这里只清 pid 文件
    process.on('SIGTERM', () => { try { fs.unlinkSync(pidPath); } catch {} });
    process.on('SIGINT', () => { try { fs.unlinkSync(pidPath); } catch {} });
  } else if (sub === 'stop') {
    if (!fs.existsSync(pidPath)) { console.log('Server 未运行'); process.exit(0); }
    const pid = parseInt(fs.readFileSync(pidPath, 'utf-8').trim(), 10);
    try { process.kill(pid, 'SIGTERM'); console.log(`Server 已停止 (PID: ${pid})`); } catch { console.log('Server 已停止（进程不存在）'); }
    try { fs.unlinkSync(pidPath); } catch {}
  } else {
    const running = fs.existsSync(pidPath) && (() => {
      try { process.kill(parseInt(fs.readFileSync(pidPath, 'utf-8').trim(), 10), 0); return true; } catch { return false; }
    })();
    console.log(`Server 状态: ${running ? '✅ 运行中' : '❌ 未运行'}`);
    if (running) console.log(`PID: ${fs.readFileSync(pidPath, 'utf-8').trim()}`);
    console.log(`端口: ${serverCfg.port || 3000}`);
    console.log(`Machine Tokens: ${(serverCfg.machineTokens || []).length} 个`);
  }
} else if (args.includes('--usage-report')) {
  // 采集本机 Claude Code / Codex 用量并上报 Dashboard。crontab 每小时调它，
  // 也可手动跑一次验证链路。输出带时间戳——日志是 append 的，没戳没法排查。
  const { loadConfig } = require('../lib/config');
  const { collectAndReport } = require('../lib/usage-collector');
  const stamp = () => new Date().toISOString();
  collectAndReport(loadConfig())
    .then(r => {
      console.log(`[${stamp()}] ✅ 上报 ${r.written}/${r.collected} 条 → ${r.url}`);
      for (const e of r.errors || []) {
        console.warn(`[${stamp()}] ⚠️  ${e.agent} 采集失败（另一路不受影响）: ${e.message}`);
      }
    })
    .catch(e => {
      console.error(`[${stamp()}] ❌ 用量上报失败: ${e.message}`);
      process.exit(1);
    });
} else if (args.includes('--usage-schedule')) {
  // macOS 专用：用 launchd 而不是 crontab 装每小时上报。
  // macOS 的 crontab 要「完全磁盘访问」授权，非交互调用会直接挂住。
  const sched = require('../lib/usage-schedule');
  const sub = args[args.indexOf('--usage-schedule') + 1] || 'status';
  try {
    if (sub === 'install') {
      const r = sched.install();
      console.log(`✅ 已安装 launchd 定时任务 ${r.label}`);
      console.log(`  每小时 ${r.minute} 分上报一次`);
      console.log(`  plist: ${r.path}`);
    } else if (sub === 'remove') {
      const r = sched.remove();
      console.log(`✅ 已卸载 ${r.label}`);
    } else {
      const s = sched.status();
      console.log(`用量定时上报: ${s.installed ? '✅ 已安装' : '❌ 未安装'}${s.loaded ? '（已加载）' : ''}`);
      if (s.path) console.log(`  plist: ${s.path}`);
      if (s.note) console.log(`  ${s.note}`);
    }
  } catch (e) {
    console.error(`❌ ${e.message}`);
    process.exit(1);
  }
} else if (args.includes('--crontab')) {
  const sub = args[args.indexOf('--crontab') + 1] || '';
  if (sub === 'install') {
    installCrontab();
  } else if (sub === 'remove') {
    removeCrontab();
  } else if (sub === 'status') {
    const existing = readCrontab();
    const installed = existing.includes(CRONTAB_MARKER);
    console.log(`crontab 自启动: ${installed ? '✅ 已安装' : '❌ 未安装'}`);
    if (installed) {
      buildCrontabLines().forEach(l => console.log(' ', l));
    }
  } else {
    console.log('用法: node bin/cli.js --crontab [install|remove|status]');
  }
} else if (args.includes('--install-messaging') || args.includes('--remove-messaging')) {
  // 会话间消息的 MCP 服务：本机装了哪家 agent 就按它的官方方式注册哪家（幂等，可卸载）
  const { installMessaging, removeMessaging } = require('../lib/messaging/install');
  const removing = args.includes('--remove-messaging');
  (removing ? removeMessaging() : installMessaging()).then((result) => {
    console.log(removing ? '会话间消息 MCP 已卸载：' : '会话间消息 MCP 已注册：', result);
    if (!removing) console.log('已开的 agent 会话需要重开才能看到 hare_* 工具；命令行入口 `hare msg` 随时可用。');
    rl.close();
  }).catch((error) => {
    console.error(`${removing ? '卸载' : '注册'}失败:`, error.message);
    process.exit(1);
  });
} else if (args.includes('--install-agent-restore') || args.includes('--remove-agent-restore')) {
  // 把 `agents restore` 接进 ~/.tmux.conf（resurrect 恢复钩子）和 ~/.tmux/boot-restore.sh（幂等，可卸载）
  const { installAgentRestore, removeAgentRestore } = require('../lib/agent-restore-install');
  const removing = args.includes('--remove-agent-restore');
  try {
    const result = removing ? removeAgentRestore({ home: os.homedir() }) : installAgentRestore({ home: os.homedir() });
    console.log(removing ? '已摘除 agent 对话自动恢复：' : '已接入 agent 对话自动恢复：', result);
    if (!removing && result.tmuxConf === 'changed') {
      console.log('下次 tmux server 启动（崩溃重建 / 开机）时生效；想让正在跑的 server 也用上，执行 tmux source-file ~/.tmux.conf');
    }
    // zmx 会话（docs/terminal-backends.md「重启恢复」）不走 tmux 这条链路：daemon 启动时按台账建回会话、接回对话
    if (!removing && require('../lib/terminal/settings.mts').terminalSettings().backend === 'zmx') {
      console.log('注意：这台机器新建会话用的是 zmx。这项接入只管 tmux 会话；zmx 会话不需要它 —— 机器 / daemon 重启后，'
        + 'daemon 启动时自动按台账把丢了的 zmx 会话建回来并接回 agent 对话（要开机自启请用 `hare service install`）。');
    }
    rl.close();
  } catch (error) {
    console.error(`${removing ? '摘除' : '接入'}失败:`, error.message);
    process.exit(1);
  }
} else if (args.includes('--install-status-hooks')) {
  installStatusHooks({ statusScript: path.join(require('../lib/paths').repoRoot(), 'hooks', 'status.js') }).then((result) => {
    console.log('工作状态上报：', result);
    console.log('已开的 Claude Code 会话下次工具调用时自动生效；已开的 Codex、OpenCode 会话需要重开。');
  }).catch((error) => {
    console.error('安装失败:', error.message);
    process.exit(1);
  });
} else if (args.includes('--remove')) {
  const claudeSettingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  if (fs.existsSync(claudeSettingsPath)) {
    const existing = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf-8'));
    const { settings, removed } = removeOurHooks(existing);
    if (removed) console.log(`已从 ~/.claude/settings.json 摘掉 ${removed} 条本项目的 hook`);
    fs.writeFileSync(claudeSettingsPath, JSON.stringify(settings, null, 2));
  }
  removeStatusHooks();
  const baseDir = getBaseDir();
  if (fs.existsSync(baseDir)) fs.rmSync(baseDir, { recursive: true });
  console.log('✅ 已卸载 hare');
} else if (args.includes('--deploy')) {
  const { deployDashboard, deployClient } = require('../lib/deploy');
  const sub = args[args.indexOf('--deploy') + 1] || '';

  if (sub === 'dashboard') {
    deployDashboard().catch(e => {
      console.error('部署失败:', e.message);
      process.exit(1);
    });
  } else if (sub === 'client') {
    deployClient().catch(e => {
      console.error('部署失败:', e.message);
      process.exit(1);
    });
  } else {
    console.error('❌ 请指定部署模式: dashboard 或 client');
    console.log('\n用法:');
    console.log('  sudo node bin/cli.js --deploy dashboard  # 部署为 Dashboard 服务器');
    console.log('  sudo node bin/cli.js --deploy client     # 部署为客户端（开发机）');
    process.exit(1);
  }
} else {
  main().catch(console.error);
}
