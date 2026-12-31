// lib/service.js
// 把 daemon 交给系统的进程管理器托管 —— 一条命令，macOS 和 Linux 各走各的原生方案。
//
// 为什么要有这东西：三台开发机现在是三套托管方式（workbox 手写的 launchd plist、
// 另两台 crontab `@reboot` + 每 5 分钟重跑 `--daemon start` 当看门狗），而仓库里原有的
// 早先的 `--deploy client`（已停用）只会写**系统级** systemd unit、还要 root，macOS 上根本用不了。
// 结果是每台机器的「怎么重启 daemon」都得现场考古。
//
// 这里的选择：
//   · macOS → `~/Library/LaunchAgents` 里的 LaunchAgent（用户级，不要 sudo）
//   · Linux → `~/.config/systemd/user` 里的 systemd **user** unit（同样不要 root；
//     配 `loginctl enable-linger` 才能在没登录时也跑，安装后会提示）
//   · 两者都让系统负责「崩了拉起来」「开机自启」，所以 crontab 看门狗可以撤掉。
//
// unit 里跑的是 `--daemon start --foreground`：daemon 必须是前台进程，
// 让 launchd/systemd 直接看着它。2026-07-30 的事故就是反过来 ——
// 手动 `--daemon start` 占住了 pid 文件，launchd 每次拉起的新实例都判「已在运行」直接退出，
// 真正的 ws-client 从没启动过。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const proc = require('./migration/proc');
const exec = (cmd, args) => proc.run(cmd, args, { env: systemctlEnv() });
const mustRun = (what, cmd, args) => proc.mustRun(what, cmd, args, { env: systemctlEnv() });
const paths = require('./paths');
const { getBaseDir, getLogPath } = paths;

const LAUNCHD_LABEL = 'com.hare.daemon';
const SYSTEMD_UNIT = 'hare-daemon.service';
// relay 的托管（`hare server init`，docs/install.md 第 9 节）：与 daemon 同一套生成与安装代码
const RELAY_LAUNCHD_LABEL = 'com.hare.relay';
const RELAY_SYSTEMD_UNIT = 'hare-relay.service';
const DAEMON_ARGS = ['--daemon', 'start', '--foreground'];

/** 这份代码里的 cli.js 绝对路径 —— unit 文件里不能写相对路径。安装脚本的目录结构下走 current/ 这个稳定路径。 */
function cliPath() {
  return paths.cliPath();
}

/**
 * 托管单元里跑 daemon 的命令。安装脚本的目录结构下是启动器（<prefix>/bin/hare）：它固定用 <prefix>/bin/node、
 * 把 <prefix>/bin（zmx 在这里）放到 PATH 最前面，升级换 current 链接后托管单元不用重写。
 */
function daemonCommand() {
  const layout = paths.installLayout();
  return layout ? [layout.launcher, ...DAEMON_ARGS] : [process.execPath, cliPath(), ...DAEMON_ARGS];
}

/** relay 的命令：Node 直接跑 packages/server/index.js（安装目录结构下用 <prefix>/bin/node 与 current/）。 */
function relayCommand() {
  return [paths.layoutNode() || process.execPath, path.join(paths.repoRoot(), 'packages', 'server', 'index.js')];
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/**
 * 托管进程要带的环境变量。launchd / systemd 都不读 shell 的环境变量，默认 PATH 只有系统目录：
 *   · HARE_HOME 必须显式写；
 *   · PATH 取安装时这个 shell 的 PATH —— daemon 要起 zmx / claude / codex / git，它们通常装在
 *     /opt/homebrew/bin、~/.local/bin 这类默认 PATH 之外的地方（2026-11-29 改名迁移时撞上：
 *     新装的 LaunchAgent 找不到 zmx，会话列表变成 0 个、开终端报 posix_spawnp failed）；
 *   · 语言环境（LANG / LC_ALL / LC_CTYPE）安装时设了就带上 —— 终端靠它判断终端是不是 UTF-8。
 * 所以要在平时用 agent 的那个登录 shell 里执行 `hare service install`。
 */
function serviceEnv({ home = getBaseDir(), env = process.env } = {}) {
  const out = { HARE_HOME: home };
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE']) {
    if (env[key]) out[key] = env[key];
  }
  return out;
}

/**
 * launchd 的 ProcessType（launchd.plist(5)）。不写时系统给 job 套「轻度资源限制」，压低它的 CPU 与 I/O：
 * 实测调度优先级是 20，终端里起的进程是 31，而且 job 起的子进程一并继承 —— daemon 新建的每个会话、
 * 会话里的 agent 都在低一档上跑。机器被别的活占满 CPU 时（跑一轮测试、一次构建就够），daemon 和 relay
 * 抢不到时间片，十秒内回不了 relay 的 ping，被判心跳超时踢下线，网页上这台机器的终端全断。
 * daemon 转发的是人正在敲的终端，relay 转发的是所有浏览器的连接，按手册属于 Interactive（与应用同等，不限速）。
 */
const LAUNCHD_PROCESS_TYPE = 'Interactive';
const PROCESS_TYPE_RE = /<key>ProcessType<\/key>\s*<string>([^<]*)<\/string>/;

/** 一份 plist 有没有声明 ProcessType=Interactive。 */
function launchdInteractive(text) {
  return PROCESS_TYPE_RE.exec(text)?.[1] === LAUNCHD_PROCESS_TYPE;
}

/** 给已有的 plist 补上（或改成）ProcessType=Interactive，其余内容原样保留（装的时候抓的 PATH、手工加的键都不动）。 */
function withInteractiveProcessType(text) {
  const entry = `<key>ProcessType</key><string>${LAUNCHD_PROCESS_TYPE}</string>`;
  if (PROCESS_TYPE_RE.test(text)) return text.replace(PROCESS_TYPE_RE, entry);
  const at = text.lastIndexOf('</dict>');
  if (at < 0) throw new Error('不是 launchd plist：找不到顶层的 </dict>');
  return `${text.slice(0, at)}  ${entry}\n${text.slice(at)}`;
}

/** launchd plist（KeepAlive 崩了拉起、RunAtLoad 登录即起、ProcessType 见上）。 */
function plistFor({ label, command, env, log }) {
  const envXml = Object.entries(env)
    .map(([key, value]) => `    <key>${xmlEscape(key)}</key><string>${xmlEscape(value)}</string>`).join('\n');
  const argsXml = command.map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>${LAUNCHD_PROCESS_TYPE}</string>
  <key>StandardOutPath</key><string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict>
</plist>
`;
}

/** systemd 的 Environment= 一项：值里有空白或引号时整项加双引号并转义。 */
function systemdEnvLine(key, value) {
  const pair = `${key}=${value}`;
  return /[\s"\\]/.test(pair) ? `Environment="${pair.replace(/["\\]/g, '\\$&')}"` : `Environment=${pair}`;
}

/** ExecStart 的一个参数：有空白或引号时加双引号。 */
function systemdArg(value) {
  return /[\s"\\]/.test(value) ? `"${value.replace(/["\\]/g, '\\$&')}"` : value;
}

/** systemd user unit。KillMode=process 的来由见 buildSystemdUserUnit。 */
function unitFor({ description, command, env }) {
  const envLines = Object.entries(env).map(([key, value]) => systemdEnvLine(key, value)).join('\n');
  return `[Unit]
Description=${description}
After=network-online.target

[Service]
Type=simple
${envLines}
ExecStart=${command.map(systemdArg).join(' ')}
KillMode=process
Restart=always
RestartSec=10

[Install]
WantedBy=default.target
`;
}

/** 调用方显式给了 node / cli（测试、旧调用）时按它们拼，否则按当前的安装方式（daemonCommand）。 */
function daemonCommandFrom(node, cli) {
  return node || cli ? [node || process.execPath, cli || cliPath(), ...DAEMON_ARGS] : daemonCommand();
}

/**
 * macOS LaunchAgent。
 * KeepAlive 让它崩了自动拉起、RunAtLoad 让它登录即起；环境变量见 serviceEnv。
 */
function buildLaunchdPlist({ node, cli, home = getBaseDir(), log = getLogPath(), env = process.env } = {}) {
  return plistFor({ label: LAUNCHD_LABEL, command: daemonCommandFrom(node, cli), env: serviceEnv({ home, env }), log });
}

/**
 * Linux systemd **user** unit（`systemctl --user`，不需要 root）。
 * Restart=always + RestartSec 顶替 crontab 那个每 5 分钟的看门狗。环境变量见 serviceEnv。
 *
 * KillMode=process：停止 / 重启 daemon 时只结束 daemon 自己。zmx 会话的守护进程都是从 daemon 的进程树里 fork 出去的，虽然 setsid 脱离了终端，却还在这个 unit 的 cgroup 里；
 * 默认的 KillMode=control-group 会在 `systemctl --user restart` 时把它们连同里面的 agent 一起杀掉。
 * （macOS 的 launchd 只结束 job 的进程组，zmx 已 setsid 出去了，不受影响。）
 */
function buildSystemdUserUnit({ node, cli, home = getBaseDir(), env = process.env } = {}) {
  return unitFor({ description: 'Hare daemon (ws-client)', command: daemonCommandFrom(node, cli), env: serviceEnv({ home, env }) });
}

/**
 * relay 的托管内容。数据目录（DB_PATH 所在目录）在代码树之外，升级换目录不会丢账号（docs/install.md 第 9 节）。
 * @param {{ dbPath: string, port: number, host: string, log?: string }} opts
 */
function relaySpec({ dbPath, port, host, log = path.join(path.dirname(dbPath), 'relay.log') }) {
  // relay 也从 <HARE_HOME>/config.json 读 server.*：托管环境里没有 shell 的 HARE_HOME，不写就会去读 ~/.hare
  const env = { HARE_HOME: getBaseDir(), DB_PATH: dbPath, PORT: String(port), HOST: host };
  const command = relayCommand();
  return {
    launchd: plistFor({ label: RELAY_LAUNCHD_LABEL, command, env, log }),
    systemd: unitFor({ description: 'Hare relay', command, env }),
  };
}

/** 当前平台用哪套托管。 */
function detectPlatform(platform = process.platform) {
  if (platform === 'darwin') return 'launchd';
  if (platform === 'linux') return 'systemd-user';
  return null;
}

/** `su -`、`sudo -iu` 开的 shell 里没有 XDG_RUNTIME_DIR，systemctl --user 找不到这个账号正在跑的 systemd：替它补上。 */
function systemctlEnv() {
  const dir = `/run/user/${process.getuid()}`;
  return process.env.XDG_RUNTIME_DIR || !fs.existsSync(dir) ? process.env : { ...process.env, XDG_RUNTIME_DIR: dir };
}

/** 这个账号的服务管理此刻用不了的原因，能用时为 null。装了却用不了的托管等于没有，停掉的 daemon 谁也不会拉起来。 */
function managerUnusable(platform = detectPlatform()) {
  const answers = (cmd, args, env) => spawnSync(cmd, args, { stdio: 'ignore', timeout: 10000, env }).status === 0;
  if (platform === 'launchd') {
    return answers('launchctl', ['print', `gui/${process.getuid()}`]) ? null : '这台 Mac 上还没有人登录桌面（launchd 要等本人登录以后才能托管）';
  }
  return answers('systemctl', ['--user', 'show-environment'], systemctlEnv()) ? null : '这台机器上用不了用户级 systemd（systemctl --user 连不上，常见于容器）';
}

const KINDS = {
  daemon: { label: LAUNCHD_LABEL, unit: SYSTEMD_UNIT },
  relay: { label: RELAY_LAUNCHD_LABEL, unit: RELAY_SYSTEMD_UNIT },
  share: { label: 'com.hare.share', unit: 'hare-share.service' },
};

/** unit/plist 文件写在哪（给 status 和安装提示用）。 */
function serviceFilePath(platform = detectPlatform(), kind = 'daemon') {
  if (platform === 'launchd') return path.join(os.homedir(), 'Library', 'LaunchAgents', `${KINDS[kind].label}.plist`);
  if (platform === 'systemd-user') return path.join(os.homedir(), '.config', 'systemd', 'user', KINDS[kind].unit);
  return null;
}

/** 命令行用的。装和卸 daemon 也会做（可接任的 relay 节点），那里一律异步：launchctl / systemctl 要等服务退出，daemon 不能跟着停。 */
function run(cmd, args) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: systemctlEnv() });
}

function launchdTarget(kind = 'daemon') {
  return `gui/${process.getuid()}/${KINDS[kind].label}`;
}

/**
 * bootout 是异步的：它发完信号就返回，进程退干净之前 label 还占着，这时 bootstrap 会报
 * 「Bootstrap failed: 5: Input/output error」（2026-11-29 重装时撞上，daemon 被停掉却没起来）。
 * 所以等 `launchctl print` 查不到这个 label 再继续；等不到就明说。
 */
async function waitLaunchdUnloaded(kind, { timeoutMs = 10000, intervalMs = 200 } = {}) {
  const target = launchdTarget(kind);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await exec('launchctl', ['print', target])).code !== 0) return;
    if (Date.now() >= deadline) throw new Error(`旧的 ${KINDS[kind].label} 在 ${timeoutMs / 1000} 秒内没有退出，先手动 launchctl bootout ${target} 再重试`);
    await delay(intervalMs);
  }
}

/**
 * 装托管之前查终端后端（docs/terminal-backends.md「安装与自检」）：新建会话用 zmx时，按**将要写进托管单元的 PATH**
 * 找 zmx。找不到 / 版本太旧就不装 —— 装上也只会被 launchd / systemd 反复拉起、反复报错退出。
 * @returns {import('./terminal/report.mts').BackendReport}
 */
function assertTerminalBackendReady({ env = process.env } = {}) {
  const { backendReport } = require('./terminal/report.mts');
  const report = backendReport({ pathEnv: serviceEnv({ env }).PATH || '', pathLabel: '托管单元的 PATH' });
  if (!report.ok) throw new Error(`没有安装托管。${report.error}`);
  return report;
}

/** 此刻由系统托管的那个用的数据目录：单元里写的 HARE_HOME。没有托管、单元里没写（旧版装的 relay）都是 null。 */
async function managedHome(platform, kind) {
  if (platform === 'launchd') return /^\s*HARE_HOME => (.*)$/m.exec((await exec('launchctl', ['print', launchdTarget(kind)])).stdout)?.[1] ?? null;
  const { stdout } = await exec('systemctl', ['--user', 'show', KINDS[kind].unit, '--property=Environment', '--value']);
  const m = /(?:^|\s)(?:"HARE_HOME=((?:[^"\\]|\\.)*)"|HARE_HOME=(\S+))/.exec(stdout);   // 值里有空白时整项带引号
  return m ? m[2] ?? m[1].replace(/\\(.)/g, '$1') : null;
}

const isThisHome = (home) => home === getBaseDir() || (fs.existsSync(home) && fs.existsSync(getBaseDir()) && fs.realpathSync(home) === fs.realpathSync(getBaseDir()));

/** 由系统托管的 daemon 用的是这个数据目录。单元里没写的也算：旧版装的，一个账号只有一个。 */
async function managesThisHare(platform = detectPlatform()) {
  const home = await managedHome(platform, 'daemon');
  return !home || isThisHome(home);
}

/**
 * 此刻由系统托管的是另一个数据目录的 Hare 时，返回那个目录，否则 null。launchd / systemd 里的名字全账号只有一个，换 HOME、换 HARE_HOME
 * 都隔不开：在测试目录里装一次，停掉的是正在用的那个（2026-12-31 的事故）。数据目录没了的不算，是没清干净的，可以换掉；daemon 的看
 * config.json 在不在：它还在跑的话，过几秒写一份项目目录表，删掉的目录就又有了。
 */
async function anotherHare(platform = detectPlatform(), kind = 'daemon') {
  const other = await managedHome(platform, kind);
  if (!other || isThisHome(other)) return null;
  return fs.existsSync(kind === 'daemon' ? path.join(other, 'config.json') : other) ? other : null;
}

/** 装和卸之前查：托管的是另一个 Hare 就不动它。what 是没有做成的那件事。 */
async function assertNotAnotherHare(platform, kind, what) {
  const other = await anotherHare(platform, kind);
  if (!other) return;
  const stop = platform === 'launchd' ? `launchctl bootout ${launchdTarget(kind)}` : `systemctl --user disable --now ${KINDS[kind].unit}`;
  throw new Error(`没有${what}：这个账号下由系统托管的是另一个 Hare（数据目录 ${other}，这里是 ${getBaseDir()}），一个账号只能托管一个。`
    + `要换成这个，先停掉那个：${stop}`);
}

/** 这台机器上 daemon 的托管单元该是什么内容（`hare setup` 据此判断「已经装好、不用重装」）。 */
function plannedServiceFile(platform = detectPlatform()) {
  return platform === 'launchd' ? buildLaunchdPlist() : buildSystemdUserUnit();
}

/** 写入并（重新）加载、启动一个托管单元；返回给人看的提示。 */
async function installUnit(platform, kind, content) {
  const file = serviceFilePath(platform, kind);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
  const hints = [];
  if (platform === 'launchd') {
    const target = launchdTarget(kind);
    // 已加载过就先卸下（没加载过时失败，不要紧）：bootstrap 到一个已存在的 label 会直接报错
    await exec('launchctl', ['bootout', target]);
    await waitLaunchdUnloaded(kind);
    await mustRun('launchctl bootstrap', 'launchctl', ['bootstrap', `gui/${process.getuid()}`, file]);
    hints.push(`状态: launchctl print ${target} | head -20`);
    hints.push(`重启: launchctl kickstart -k ${target}`);
  } else {
    const unit = KINDS[kind].unit;
    await mustRun('systemctl daemon-reload', 'systemctl', ['--user', 'daemon-reload']);
    await mustRun('systemctl enable', 'systemctl', ['--user', 'enable', unit]);
    // 不用 `enable --now`：服务已经在跑时它什么都不做，旧进程继续用装之前的 PATH / 语言环境 ——
    // 用户照文档在对的 shell 里重装，daemon 还是找不到 zmx。restart 对没在跑的服务就是启动，首次安装同样适用
    await mustRun('systemctl restart', 'systemctl', ['--user', 'restart', unit]);
    hints.push(`状态: systemctl --user status ${unit}`);
    hints.push(`重启: systemctl --user restart ${unit}`);
    // 用户级 unit 默认只在该用户有登录会话时跑，服务器上要 linger 才能开机即起
    hints.push(`开机自启（未登录也跑）: sudo loginctl enable-linger ${os.userInfo().username}`);
  }
  return { file, hints };
}

/**
 * 旧版本装的 LaunchAgent 没有 ProcessType：原地补上并重新加载（`hare upgrade` 重启前调）。
 * `launchctl kickstart -k` 不重读 plist，所以必须 bootout 再 bootstrap；这一步本身就是一次重启。
 * bootout 只结束 job 自己的进程组，zmx 会话已经 setsid 出去，不受影响（与重启相同）。
 * @returns {Promise<boolean>} 改写并重新加载了为 true；本来就是 Interactive（什么都没动）为 false
 */
async function ensureLaunchdInteractive(kind = 'daemon') {
  const file = serviceFilePath('launchd', kind);
  const text = fs.readFileSync(file, 'utf-8');
  if (launchdInteractive(text)) return false;
  await installUnit('launchd', kind, withInteractiveProcessType(text));
  return true;
}

/**
 * 安装并启动服务。已安装则覆盖 unit 再重载并重启（换了 node 版本、仓库路径、PATH 就得重写，
 * 已经在跑的 daemon 也要重启才会用上新的环境）。
 * @returns {Promise<{platform: string, file: string, hints: string[]}>}
 */
async function installService({ platform = detectPlatform() } = {}) {
  if (!platform) throw new Error(`不支持的平台: ${process.platform}（只有 macOS / Linux 有现成托管）`);
  // 先问再写：写了单元却用不上，hare upgrade 会以为 daemon 由它拉起
  const unusable = managerUnusable(platform);
  if (unusable) throw new Error(`没有安装托管：${unusable}。hare setup 会直接以后台方式起 daemon`);
  await assertNotAnotherHare(platform, 'daemon', '安装托管');
  const backend = assertTerminalBackendReady();
  const { file, hints } = await installUnit(platform, 'daemon', plannedServiceFile(platform));
  return { platform, file, hints: [...backend.lines, ...hints] };
}

// 浏览客户端只运行 Tailcat 共享，无需注册开发机或安装终端后端。
function shareSpec() {
  const layout = paths.installLayout();
  const command = [...(layout ? [layout.launcher] : [process.execPath, cliPath()]), 'pair', '_share'];
  const env = serviceEnv();
  const log = path.join(getBaseDir(), 'pair', 'share.log');
  return {
    launchd: plistFor({ label: KINDS.share.label, command, env, log }),
    systemd: unitFor({ description: 'Hare paired desktop sharing', command, env }),
  };
}

async function installShareService() {
  const platform = detectPlatform();
  if (!platform) throw new Error('常驻共享需要 macOS 或 Linux 桌面');
  await assertNotAnotherHare(platform, 'share', '安装托管');
  const spec = shareSpec();
  return installUnit(platform, 'share', platform === 'launchd' ? spec.launchd : spec.systemd);
}

/** 安装并启动 relay 的托管（`hare server init`）。 */
async function installRelayService({ platform = detectPlatform(), dbPath, port, host }) {
  if (!platform) throw new Error(`不支持的平台: ${process.platform}（只有 macOS / Linux 有现成托管）`);
  await assertNotAnotherHare(platform, 'relay', '安装托管');
  const spec = relaySpec({ dbPath, port, host });
  const { file, hints } = await installUnit(platform, 'relay', platform === 'launchd' ? spec.launchd : spec.systemd);
  return { platform, file, hints };
}

/** 卸载服务（不动配置，也不杀已经在跑的会话）。 */
async function uninstallService({ platform = detectPlatform(), kind = 'daemon' } = {}) {
  if (!platform) throw new Error(`不支持的平台: ${process.platform}`);
  await assertNotAnotherHare(platform, kind, '卸载');
  const file = serviceFilePath(platform, kind);
  if (platform === 'launchd') {
    await exec('launchctl', ['bootout', launchdTarget(kind)]);   // 没加载时失败，不要紧
  } else {
    await exec('systemctl', ['--user', 'disable', '--now', KINDS[kind].unit]);   // 没启用时失败，不要紧
  }
  const existed = fs.existsSync(file);
  if (existed) fs.rmSync(file);
  return { platform, file, existed };
}

/** 托管的进程此刻在不在跑（launchd：job 的 state = running；systemd：is-active 为 active）。 */
function serviceRunning({ platform = detectPlatform(), kind = 'daemon' } = {}) {
  try {
    if (platform === 'launchd') return /state = running/.test(run('launchctl', ['print', launchdTarget(kind)]));
    if (platform === 'systemd-user') return run('systemctl', ['--user', 'is-active', KINDS[kind].unit]).trim() === 'active';
  } catch { /* 没装 / 没在跑：命令以非零退出 */ }
  return false;
}

/** 重启托管的进程（`hare upgrade` 换完代码后用）。 */
function restartService({ platform = detectPlatform(), kind = 'daemon' } = {}) {
  if (platform === 'launchd') run('launchctl', ['kickstart', '-k', launchdTarget(kind)]);
  else run('systemctl', ['--user', 'restart', KINDS[kind].unit]);
}

/**
 * 服务状态。只报「托管有没有装」+ 系统给的那行状态，
 * 「daemon 是不是真连上 relay 了」要看 relay 侧（`hare doctor`），这里不假装知道。
 */
function serviceStatus({ platform = detectPlatform() } = {}) {
  if (!platform) return { platform: null, installed: false, detail: `不支持的平台: ${process.platform}` };
  const file = serviceFilePath(platform);
  const installed = fs.existsSync(file);
  let detail = '';
  try {
    detail = platform === 'launchd'
      ? run('launchctl', ['print', launchdTarget()]).split('\n').slice(0, 12).join('\n')
      : run('systemctl', ['--user', 'status', SYSTEMD_UNIT]).split('\n').slice(0, 8).join('\n');
  } catch (e) {
    detail = (e.stdout || e.stderr || e.message || '').toString().trim().split('\n').slice(0, 6).join('\n');
  }
  return { platform, installed, file, detail };
}

module.exports = {
  buildLaunchdPlist, buildSystemdUserUnit, detectPlatform, managerUnusable, managesThisHare, anotherHare, serviceFilePath, plannedServiceFile, relaySpec,
  shareSpec, installShareService, installService, installRelayService, uninstallService, serviceStatus, serviceRunning, restartService, assertTerminalBackendReady,
  launchdInteractive, withInteractiveProcessType, ensureLaunchdInteractive,
  LAUNCHD_LABEL, SYSTEMD_UNIT, RELAY_LAUNCHD_LABEL, RELAY_SYSTEMD_UNIT, cliPath, serviceEnv, daemonCommand,
};
