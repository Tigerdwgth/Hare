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
const args = process.argv.slice(2);
// 只认第一个参数：`hare msg --help` 之类由各命令自己回答
if (['--help', '-h', 'help'].includes(args[0])) {
  process.stdout.write(require('../lib/cli-help.mts').CLI_HELP);
  process.exit(0);
}
if (args[0] === 'sessions' || args[0] === '--remove-agent-restore') {
  console.error(`hare ${args[0]} 命令已移除。`);
  process.exit(1);
}
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { saveConfig, defaultConfig, readRawConfig, getBaseDir } = require('../lib/config');
const { sessionEnv } = require('../lib/legacy-names');
// 「哪几条 hook 是我们装的」判据单独成模块（lib/claude-hooks.js），带单测
const { removeOurHooks } = require('../lib/claude-hooks');
const { addWizardHooks, installStatusHooks, removeStatusHooks } = require('../lib/agent-hooks');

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

/** 只有向导要逐行提问。stdin 在这里才打开：别的命令要么自己读它（不回显的密码、附着终端、`curl | sh`），要么跑完就该退出。 */
async function main() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    await runWizard((q) => new Promise((r) => rl.question(q, r)));
  } finally {
    rl.close();
  }
}

async function runWizard(ask) {
  console.log('\n🔔 Hare（狡兔）安装向导\n');
  console.log('本工具为 Claude Code 配置 hooks，并接入 Web Dashboard。\n');

  // 先读 settings：读不了就在提问、写配置之前中止，不留半套安装
  const claudeSettingsPath = path.join(os.homedir(), '.claude', 'settings.json');
  const claudeSettings = readClaudeSettingsOrExit(claudeSettingsPath);

  const config = defaultConfig();

  // 1. 选择 hooks
  console.log('\n请选择要启用的 hooks (回车默认全部启用):');
  const h1 = await ask('  会话状态与事件上报 (状态灯、「等你」提醒与提示音) [Y/n]: ');
  config.hooks.status = h1.trim().toLowerCase() !== 'n';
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

  // Preserve the configured zmx socket directory.
  config.terminal = readRawConfig().terminal;
  saveConfig(config);
  console.log(`\n✅ 配置已保存到 ${path.join(getBaseDir(), 'config.json')}`);
  printTerminalBackend();

  // 3. 注入 hooks 到 ~/.claude/settings.json（开头已读入）
  claudeSettings.hooks ??= {};
  addWizardHooks(claudeSettings.hooks, config.hooks);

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
  console.log('  hare --server status# 查看 Dashboard 状态\n');

  // 4. crontab 自启动（可选）
  const enableCron = await ask('是否配置 crontab 开机自启 + 5分钟看门狗？(y/N): ');
  if (enableCron.trim().toLowerCase() === 'y') {
    installCrontab();
  }
}

/**
 * 终端后端自检（lib/terminal/report.mts）：新建会话用哪个后端、zmx 装没装 / 版本 / 在不在 PATH 里。
 * 向导、join、--daemon status 都打印 zmx 的检查结果和修复提示。
 */
function printTerminalBackend() {
  const report = require('../lib/terminal/report.mts').backendReport({ pathLabel: '当前 PATH' });
  for (const line of report.lines) console.log(line);
  if (!report.ok) console.log('  （由 launchd / systemd 托管的 daemon 用 `hare service install` 时的 PATH；解决之前 daemon 启动会直接报错退出）');
  return report;
}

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
} else if (args[0] === 'quota') {
  if (args.length !== 2 || args[1] !== '--once') {
    console.error('hare quota --once');
    process.exitCode = 2;
  } else {
    const { AccountQuotaCollector } = require('../lib/account-quota/collector.mts');
    const { getMachineId, loadConfig } = require('../lib/config');
    new AccountQuotaCollector(loadConfig().centralServer?.machineId || getMachineId()).collect()
      .then(accounts => console.log(JSON.stringify(accounts, null, 2)));
  }
} else if (args[0] === 'show') {
  require('../lib/messaging/show-cli.mts').run(args.slice(1)).then(code => { process.exitCode = code; });
} else if (args[0] === 'docs') {
  require('../lib/messaging/show-cli.mts').runDocs(args.slice(1)).then(code => { process.exitCode = code; });
} else if (args[0] === 'project') {
  require('../lib/messaging/project-cli.mts').run(args.slice(1)).then(code => { process.exitCode = code; });
} else if (args[0] === 'machines') {
  require('../lib/messaging/machines-cli').run(args.slice(1)).then((code) => { process.exitCode = code; });
} else if (args[0] === 'agents') {
  // ── hare agents restore：按对话绑定台账在 zmx 窗格接回 agent 对话（lib/agent-restore.js）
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
} else if (args[0] === 'pair') {
  require('../lib/pair.mts').runPair(args.slice(1)).then((code) => { process.exitCode = code; }, (e) => {
    console.error('配对失败：' + e.message);
    process.exitCode = 1;
  });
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
    console.error('  邀请码由管理员签发: hare invite --server <地址> --user <管理员>，或 Dashboard 的「设置 → 管理 → 管理开发机」');
    process.exit(1);
  }
  // relay 的证书规则（docs/install.md「relay 证书校验」）：写进 centralServer.caFile / insecureSkipTlsVerify
  const tlsFlags = { caFile: flagValue('ca-file') || undefined, insecureSkipTlsVerify: args.includes('--insecure-skip-tls-verify') };
  if (args.includes('--join-only')) {
    // 只换令牌、写配置
    (async () => {
      const { join } = require('../lib/join');
      // 在用的机器换了令牌，daemon 就要重启：没有 zmx 它起不来，旧单元缺 KillMode=process 会连会话一起结束。先自检，没过就什么都不动
      const inUse = !!require('../lib/config').loadConfig().centralServer?.machineToken;
      if (inUse && !printTerminalBackend().ok) throw new Error('令牌没有换，邀请码也没有用掉。先按上面二选一，再重跑这条命令');
      const unit = inUse && require('../lib/doctor.mts').readInstalledUnit();
      // 用不了用户级 systemd 的容器里，留着的单元文件不管事
      if (unit && !unit.killModeProcess && require('../lib/service').userSystemdUsable()) {
        throw new Error('令牌没有换，邀请码也没有用掉。这台机器的托管单元缺 KillMode=process，重启 daemon 会结束所有会话。先执行 hare service install 补上，再重跑这条命令');
      }
      const { machineId, wsUrl, configPath } = await join({ server, code, machineId: flagValue('machine-id'), label: flagValue('label'), ...tlsFlags });
      console.log(`✅ 已加入: ${machineId} → ${wsUrl}`);
      console.log(`配置已写入 ${configPath}（只写了 machineId 与 centralServer，其余走默认值）`);
      console.log(inUse || printTerminalBackend().ok ? '下一步: hare setup   # 托管 + 状态 hook + MCP 工具 + 确认连上'
        : '下一步: 先按上面二选一，再 hare setup');
    })().catch(async (e) => {
      // 换到令牌以后断了线、hare setup 没成，再执行一遍同一行就到这里：码用过了，令牌已经是新的，差的是后一步
      const self = e.code === 'code_used' && await require('../lib/relay-self.mts').fetchSelf();
      const next = self && self.kind === 'ok' ? `\nrelay 认得这台机器现在的令牌（${self.body.machineId}）。如果这个码就是它用掉的，接着执行 hare setup 就行`
        : require('../lib/setup.mts').whatNext(e.code);
      console.error(`❌ 加入失败: ${e.message}${e.code ? next : ''}`);
      process.exit(1);
    });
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
    // 旧 relay 不给安装命令：照这台机器的装法
    const install = invite.install ?? require('../lib/release-source.mts').installCommand(require('../lib/version-info.mts').buildInfo());
    const { joinCommands, onlyOnThisComputer } = require('../lib/join-commands.mts');
    const { server: address, commands } = joinCommands({ ...invite, install }, invite.httpBase);
    if (onlyOnThisComputer(address)) {
      console.log(`\n⚠️  ${address} 是本机地址，别的电脑连不上，下面的命令只能在这台电脑上用。`
        + `${invite.machineId ? `${invite.machineId} 是另一台电脑的话` : '要添加别的电脑'}，--server 换成它也能打开的地址，再签发一次。`);
    }
    for (const { where, text } of commands) {
      console.log(where === 'missing' ? '\n还没装 Hare 或 zmx 的机器（一条命令：装 Node / zmx / Hare，加入 relay，装托管、状态 hook 与 MCP 工具）：' : '\n已经装了 Hare 和 zmx 的机器：');
      console.log(`  ${text}`);
    }
    console.log(invite.machineId ? '' : '\n（机器名默认取那台机器的主机名，要换名字在邀请码后面加 --machine-id <名字>）\n');
  })().catch((e) => { console.error(`❌ 签发失败: ${e.message}`); process.exit(1); });

// ── hare service：把 daemon 交给系统托管 ──────────────
} else if (args[0] === 'service') {
  const svc = require('../lib/service');
  const sub = args[1] || 'status';
  (async () => {
    if (sub === 'install') {
      const { platform, file, hints } = await svc.installService();
      console.log(`✅ 已安装并启动（${platform}）: ${file}`);
      for (const h of hints) console.log(`  ${h}`);
    } else if (sub === 'uninstall') {
      const { platform, file, existed } = await svc.uninstallService();
      console.log(existed ? `✅ 已卸载（${platform}）: ${file}` : `未安装（${platform}）`);
    } else {
      const st = svc.serviceStatus();
      console.log(`平台: ${st.platform || '不支持'}`);
      console.log(`托管文件: ${st.file || '-'} ${st.installed ? '(已安装)' : '(未安装)'}`);
      if (st.detail) console.log(st.detail);
    }
  })().catch((e) => { console.error(`❌ ${e.message}`); process.exit(1); });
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
      .catch(e => {
        console.error('启动失败:', e.message);
        process.exit(1);
      });
  } else if (sub === 'stop') {
    const { stopDaemon } = require('../lib/daemon');
    stopDaemon();
  } else {
    const { isRunning, readPidFile, getLogPath } = require('../lib/daemon');
    const running = isRunning();
    console.log(`守护进程状态: ${running ? '✅ 运行中' : '❌ 未运行'}`);
    if (running) console.log(`PID: ${readPidFile()?.pid}`);
    console.log(`日志: ${getLogPath()}`);
    printTerminalBackend();
    console.log('完整自检（Node、托管、relay 连通与令牌、hook、磁盘）: hare doctor');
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
  }).catch((error) => {
    console.error(`${removing ? '卸载' : '注册'}失败:`, error.message);
    process.exit(1);
  });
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
    deployClient();
  } else {
    console.error('❌ 请指定部署模式: dashboard');
    console.log('\n用法:');
    console.log('  sudo node bin/cli.js --deploy dashboard  # 部署为 Dashboard 服务器');
    process.exit(1);
  }
} else {
  main().catch(console.error);
}
