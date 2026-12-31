// lib/doctor.mts
// `hare doctor`：把这台开发机跑 Hare 的前提与现状逐项查一遍，每项给结论和修法（docs/install.md 第 5 节）。
//
// 只读：不写配置、不建 zmx socket 目录、不启动 / 重启任何东西。终端后端的判断复用 lib/terminal/report.mts（与向导、
// join、service install、--daemon status 同一套），托管的判断复用 lib/service.js，relay 的判断走 lib/relay-self.mts。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import paths from './paths.js';
import configLib from './config.js';
import service from './service.js';
import agentHooks from './agent-hooks.js';
import versionCompare from './version-compare.js';
import { backendReport } from './terminal/report.mts';
import * as zx from './terminal/zmx-exec.mts';
import { buildInfo, describe, sameBuild } from './version-info.mts';
import { fetchSelf, describeSelf } from './relay-self.mts';
import { relayTlsOptions, resolveCaFile, tlsFixes } from './relay-http.mts';
import type { RelayTlsSettings } from './relay-http.mts';

const require = createRequire(import.meta.url);

export const MIN_NODE = '22.18.0';
const DISK_WARN = 1024 ** 3;
const DISK_FAIL = 200 * 1024 ** 2;

export type Level = 'ok' | 'warn' | 'fail';

export interface Check {
  id: string;
  group: string;
  level: Level;
  title: string;
  /** 补充说明（多行）。 */
  detail?: string;
  /** 怎么修（warn / fail 才有）。 */
  fix?: string;
}

export interface DoctorResult {
  checks: Check[];
  ok: boolean;
  counts: Record<Level, number>;
}

const ok = (group: string, id: string, title: string, detail?: string): Check => ({ group, id, level: 'ok', title, ...(detail ? { detail } : {}) });
const bad = (level: 'warn' | 'fail', group: string, id: string, title: string, fix: string, detail?: string): Check => ({ group, id, level, title, fix, ...(detail ? { detail } : {}) });

function nodeVersionOf(bin: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 5000, env });
  const m = r.status === 0 ? /^v(\d+\.\d+\.\d+)/.exec(r.stdout.trim()) : null;
  return m ? (m[1] as string) : null;
}

function which(name: string, pathEnv: string = process.env.PATH || ''): string | null {
  const r = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8', timeout: 5000, env: { PATH: pathEnv } });
  return r.status === 0 ? r.stdout.trim() : null;
}

const newEnough = (v: string | null): boolean => !!v && versionCompare.compareVersions(v, MIN_NODE) >= 0;

// ── 托管单元：解析已经装上的那一份 ─────────────────────────────

export interface InstalledUnit {
  platform: 'launchd' | 'systemd-user';
  file: string;
  /** 托管单元里的命令（第一个是可执行文件）。 */
  command: string[];
  env: Record<string, string>;
  /** systemd 单元有没有 KillMode=process（launchd 不适用，为 true）。 */
  killModeProcess: boolean;
  /** LaunchAgent 有没有 ProcessType=Interactive（systemd 不适用，为 true）。 */
  interactive: boolean;
}

function unescapeXml(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function systemdTokens(line: string): string[] {
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : m[2] as string));
}

export function readInstalledUnit(platform: InstalledUnit['platform'] | null = service.detectPlatform()): InstalledUnit | null {
  if (!platform) return null;
  const file = service.serviceFilePath(platform);
  if (!file || !fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  if (platform === 'launchd') {
    const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1] || '';
    const command = [...args.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unescapeXml(m[1] as string));
    const envXml = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1] || '';
    const env = Object.fromEntries([...envXml.matchAll(/<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g)].map((m) => [unescapeXml(m[1] as string), unescapeXml(m[2] as string)]));
    return { platform, file, command, env, killModeProcess: true, interactive: service.launchdInteractive(text) };
  }
  const exec = /^ExecStart=(.*)$/m.exec(text)?.[1] || '';
  const env: Record<string, string> = {};
  for (const m of text.matchAll(/^Environment=(.*)$/gm)) {
    const pair = systemdTokens(m[1] as string)[0] || '';
    const i = pair.indexOf('=');
    if (i > 0) env[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return { platform, file, command: systemdTokens(exec), env, killModeProcess: /^KillMode=process$/m.test(text), interactive: true };
}

/** 托管单元里的 daemon 用哪个 node：启动器（安装目录结构）就看它旁边的 bin/node。 */
function unitNode(unit: InstalledUnit): string | null {
  const first = unit.command[0];
  if (!first) return null;
  if (path.basename(first) === 'hare') return path.join(path.dirname(first), 'node');
  return first;
}

// ── 各组检查 ────────────────────────────────────────────────

function checkNode(unit: InstalledUnit | null, claudeStatusUsesBareNode: boolean): Check[] {
  const g = 'Node';
  const out: Check[] = [ok(g, 'node.runtime', `运行 doctor 的 Node: ${process.version}（${process.execPath}）`)];
  const layout = paths.installLayout();
  if (layout) {
    const v = nodeVersionOf(layout.node);
    out.push(newEnough(v) ? ok(g, 'node.fixed', `安装目录里固定的 Node: v${v}（${layout.node}）`)
      : bad('fail', g, 'node.fixed', `安装目录里固定的 Node 不可用或太旧: ${v ? `v${v}` : '跑不起来'}（${layout.node}）`, '重跑安装脚本（它会按需装一份私有 Node）'));
  }
  const pathNode = which('node');
  const pv = pathNode ? nodeVersionOf(pathNode) : null;
  if (newEnough(pv)) out.push(ok(g, 'node.path', `PATH 里的 node: v${pv}（${pathNode}）`));
  else {
    const what = pathNode ? `PATH 里的 node 是 ${pv ? `v${pv}` : '跑不起来的'}（${pathNode}），低于 ${MIN_NODE}` : 'PATH 里没有 node';
    // hook 命令是裸 `node` 时，hook 用的就是 PATH 里这份：太旧时 hook 加载 .mts 直接失败，状态灯不动
    out.push(claudeStatusUsesBareNode
      ? bad('fail', g, 'node.path', `${what}；已注册的状态 hook 用的正是它`, layout ? '重跑 hare --install-status-hooks（会改用安装目录里固定的 Node）' : `把 PATH 里的 node 升级到 ${MIN_NODE} 以上，或改用安装脚本（docs/install.md）`)
      : bad('warn', g, 'node.path', what, `hook / MCP 不依赖它时可以不管；要在终端里直接跑 node bin/cli.js，需要 ${MIN_NODE} 以上`));
  }
  if (unit) {
    const bin = unitNode(unit);
    const v = bin ? nodeVersionOf(bin) : null;
    out.push(newEnough(v) ? ok(g, 'node.service', `托管单元里的 Node: v${v}（${bin}）`)
      : bad('fail', g, 'node.service', `托管单元里的 Node 不可用或太旧: ${v ? `v${v}` : '跑不起来'}（${bin}）`, '在 Node 满足要求的 shell 里重跑 hare service install'));
  }
  return out;
}

async function checkNodePty(): Promise<Check> {
  const g = '终端';
  try {
    const pty = require('node-pty') as typeof import('node-pty');
    const code = await new Promise<number>((resolve, reject) => {
      const p = pty.spawn('/bin/sh', ['-c', 'exit 0'], { cols: 80, rows: 24, cwd: os.homedir(), env: { PATH: '/usr/bin:/bin' } });
      const timer = setTimeout(() => reject(new Error('5 秒内没有退出')), 5000);
      p.onExit(({ exitCode }) => { clearTimeout(timer); resolve(exitCode); });
    });
    return code === 0 ? ok(g, 'node-pty', 'node-pty 能加载、能起终端')
      : bad('fail', g, 'node-pty', `node-pty 起的测试进程退出码 ${code}`, '在仓库 / 安装目录里重装依赖（安装脚本重跑一次即可）');
  } catch (e) {
    return bad('fail', g, 'node-pty', `node-pty 用不了: ${(e as Error).message.split('\n')[0]}`,
      'Hare 的发布包自带 macOS / Linux 的预编译；git 检出的机器在仓库根目录 npm ci（必要时会现场编译，要有 C++ 工具链）');
  }
}

function checkTerminal(unit: InstalledUnit | null): Check[] {
  const g = '终端';
  const pathEnv = unit ? unit.env.PATH || '' : process.env.PATH || '';
  const label = unit ? '托管单元的 PATH' : '当前 PATH';
  const report = backendReport({ pathEnv, pathLabel: label });
  const out: Check[] = [];
  // socket 目录下面单独成一项（带长度检查），这里不重复
  const detail = report.lines.slice(1).filter((l) => !l.trim().startsWith('zmx socket 目录')).join('\n') || undefined;
  if (report.ok) out.push(ok(g, 'backend', `${report.lines[0]}；按${label} 检查`, detail));
  else out.push(bad('fail', g, 'backend', `${report.lines[0]}；按${label} 找不到可用的 zmx`, report.error as string));
  const dir = zx.socketDirOrNull();
  if (dir) {
    const room = zx.maxNameBytes(dir);
    out.push(room >= 24 ? ok(g, 'zmx.socket-dir', `zmx socket 目录 ${dir}（留给会话名 ${room} 字节）`)
      : bad('fail', g, 'zmx.socket-dir', `zmx socket 目录太深：${dir}（留给会话名只有 ${room} 字节）`, `在 ${paths.getConfigPath()} 里把 terminal.zmx.socketDir 指到一个短路径`));
  }
  return out;
}

const BROKEN_CONFIG_FIX = '修好这个文件（或删掉它后重新 hare join）；终端后端与 relay 两组检查要读它，修好后再跑一次 hare doctor';

/** 配置文件坏在哪；能用、或根本没有这个文件（一律吃默认值）时是 null。 */
function configProblem(): string | null {
  const file = paths.getConfigPath();
  if (!fs.existsSync(file)) return null;
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    return `${file} 不是合法的 JSON（${(e as Error).message}）`;
  }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? null : `${file} 的内容不是一个 JSON 对象`;
}

function checkConfig(problem: string | null): Check[] {
  const g = '配置';
  const file = paths.getConfigPath();
  if (!fs.existsSync(file)) return [bad('fail', g, 'config', `没有配置文件 ${file}`, '用管理员给的邀请码执行 hare join --server <relay> --code <邀请码>')];
  if (problem) return [bad('fail', g, 'config', problem, BROKEN_CONFIG_FIX)];
  const out: Check[] = [];
  const cs = configLib.readRawConfig().centralServer || {};
  out.push(cs.enabled && cs.url && cs.machineToken ? ok(g, 'config', `配置 ${file}：machineId=${configLib.getMachineId()}，relay=${cs.url}`)
    : bad('fail', g, 'config', `${file} 里 centralServer 不完整（enabled / url / machineToken）`, 'hare join --server <relay> --code <邀请码>'));
  const mode = fs.statSync(file).mode & 0o777;
  if (mode & 0o077) out.push(bad('warn', g, 'config.mode', `${file} 权限是 ${mode.toString(8)}，别的账号能读到机器令牌`, `chmod 600 ${file}`));
  return out;
}

/** 连 relay 的这条路本身安不安全：明文、关了证书校验、CA 文件读不出来（docs/install.md「relay 证书校验」）。 */
export function checkRelayTransport(cs: RelayTlsSettings & { url?: string; tailcatAddress?: string }): Check[] {
  const g = 'relay';
  if (!cs.url) return [];
  if (cs.tailcatAddress) return [ok(g, 'relay.tailcat', '本机通过 Tailcat 连接配对的 Hare 入口，入口到 relay 沿用旧机的网络')];
  if (/^(ws|http):/i.test(cs.url)) {
    return [bad('warn', g, 'relay.plaintext', `relay 地址是明文的 ${cs.url}：终端内容和机器令牌在路上都不加密`,
      '只走 Tailscale / WireGuard 这类本身加密的私有网络、或 relay 就在这台机器上时可以不管；\n'
      + '要经过不可信的网络（公网、公共 Wi-Fi、别人管的内网）时给 relay 配证书（SSL_CERT / SSL_KEY，或前面放 TLS 反代），再 hare join --server https://…')];
  }
  if (cs.insecureSkipTlsVerify === true) {
    return [bad('fail', g, 'relay.tls', '已关闭 relay 证书校验（centralServer.insecureSkipTlsVerify = true）：能劫持网络的人可以冒充 relay、拿到机器令牌并在这台机器上执行命令',
      `把 relay 的 CA 证书（自签就是证书本身）配进 ${paths.getConfigPath()} 的 centralServer.caFile，或给 relay 换公共 CA 签的证书；\n然后删掉 insecureSkipTlsVerify、重启 daemon`)];
  }
  try {
    relayTlsOptions(cs);
  } catch (e) {
    return [bad('fail', g, 'relay.tls', (e as Error).message, '改对 centralServer.caFile 的路径（PEM 格式的 CA 证书），再重启 daemon')];
  }
  return [ok(g, 'relay.tls', cs.caFile ? `校验 relay 证书（系统 CA + ${resolveCaFile(cs.caFile)}）` : '校验 relay 证书（系统 CA）')];
}

async function checkRelay(daemonRunning: boolean): Promise<Check[]> {
  const g = 'relay';
  const r = await fetchSelf();
  if (r.kind === 'unconfigured') return [];
  const transport = checkRelayTransport(configLib.loadConfig().centralServer || {});
  // caFile 读不出来：上面那一项已经报了
  if (r.kind === 'tls-config') return transport;
  if (r.kind === 'tls') return [...transport, bad('fail', g, 'relay', `${describeSelf(r)}，daemon 连不上`, tlsFixes())];
  if (r.kind === 'unreachable') {
    return [...transport, bad('fail', g, 'relay', describeSelf(r), '确认 relay 在跑、这台机器能访问到它的地址；容器里没有 Tailscale 网卡时在 config.json 配 centralServer.socks5Proxy')];
  }
  if (r.kind === 'unauthorized') {
    return [...transport, bad('fail', g, 'relay.token', describeSelf(r), `管理员签发一个指名本机的邀请码（hare invite --machine-id ${configLib.getMachineId()}），再 hare join`)];
  }
  if (r.kind === 'unsupported' || r.kind === 'http') return [...transport, bad('warn', g, 'relay', describeSelf(r), '升级 relay（docs/install.md 第 7 节）')];
  const mine = buildInfo();
  const out: Check[] = [...transport, ok(g, 'relay', `relay ${r.httpBase} 可达，认这台机器的令牌（${r.body.machineId}）；relay 版本 ${describe(r.body.relay)}`)];
  if (!sameBuild(r.body.relay, mine)) {
    out.push(bad('warn', g, 'relay.version', `relay 的版本 ${describe(r.body.relay)} 与本机代码 ${describe(mine)} 不同`, '两边升到同一个版本（先 relay、后各开发机：hare upgrade）'));
  }
  if (!r.body.online) {
    out.push(bad(daemonRunning ? 'fail' : 'warn', g, 'relay.online', describeSelf(r),
      daemonRunning ? `daemon 在跑却没连上：看 ${paths.getLogPath()} 最后几行` : '启动 daemon：hare service install（或 hare --daemon start）'));
  } else if (r.body.daemon && !sameBuild(r.body.daemon, mine)) {
    out.push(bad('warn', g, 'daemon.version', `在跑的 daemon 是 ${describe(r.body.daemon)}，本机代码已经是 ${describe(mine)}`, '重启 daemon（托管的：hare service install；手动的：hare --daemon stop && hare --daemon start）'));
  } else {
    out.push(ok(g, 'relay.online', `${describeSelf(r)}${r.body.daemon ? `（daemon ${describe(r.body.daemon)}，Node ${r.body.daemon.node}，后端 ${r.body.daemon.backend}）` : ''}`));
  }
  return out;
}

/**
 * @param stray 装着却不起作用的单元：这个账号的服务管理用不了，why 是原因
 * @param other 由系统托管的是另一个数据目录的 Hare
 */
function checkDaemonAndService(unit: InstalledUnit | null, stray: (InstalledUnit & { why: string }) | null, other: string | null): Check[] {
  const g = '托管';
  const daemon = require('./daemon.js') as { isRunning(): boolean; readPidFile(): { pid: number } | null };
  const running = daemon.isRunning();
  const platform = service.detectPlatform();
  const out: Check[] = [running ? ok(g, 'daemon', `daemon 在跑（PID ${daemon.readPidFile()?.pid}）`)
    : bad('fail', g, 'daemon', 'daemon 没在跑', unit ? `托管已装：看 ${paths.getLogPath()} 里为什么退出` : 'hare setup（或 hare --daemon start）')];
  if (!platform) return out;
  if (stray) {
    out.push(bad('warn', g, 'service', `${stray.why}，托管单元 ${stray.file} 不起作用：开机不会自动起 daemon、崩了不会拉起`,
      platform === 'launchd' ? '在这台 Mac 上登录桌面（要重启后也自己起来，就打开系统设置里的自动登录），再跑 hare setup' : 'hare service uninstall 删掉它，用你自己的进程监管'));
    return out;
  }
  if (other) {
    out.push(bad('warn', g, 'service', `由系统托管的是另一个 Hare（数据目录 ${other}），一个账号只能托管一个：开机不会自动起这个 daemon、崩了不会拉起`,
      '用你自己的进程监管；要改成托管这个，执行 hare service install，它会说先停掉哪个'));
    return out;
  }
  if (!unit) {
    out.push(bad('warn', g, 'service', '没有托管（开机不会自动起 daemon、崩了不会拉起）', 'hare service install；没有用户级 systemd 的容器里用你自己的进程监管'));
    return out;
  }
  const missing = unit.command.slice(0, 2).filter((p) => path.isAbsolute(p) && !fs.existsSync(p));
  out.push(missing.length ? bad('fail', g, 'service.file', `托管单元 ${unit.file} 指向的文件不存在: ${missing.join('、')}`, '代码挪过位置：在新位置重跑 hare service install')
    : ok(g, 'service.file', `托管单元 ${unit.file}`));
  if (!unit.killModeProcess) {
    out.push(bad('fail', g, 'service.killmode', '托管单元缺 KillMode=process：重启服务会把所有 zmx 会话一起杀掉', '重跑 hare service install（会写入 KillMode=process）'));
  }
  if (!unit.interactive) {
    out.push(bad('warn', g, 'service.processtype', '托管单元缺 ProcessType=Interactive：macOS 会给 daemon 和它起的会话限速，机器忙时回不了心跳、终端掉线',
      '重跑 hare service install（会写入 ProcessType=Interactive）'));
  }
  const active = service.serviceRunning({ platform });
  out.push(active ? ok(g, 'service.running', '托管的 daemon 在运行')
    : bad('fail', g, 'service.running', '托管单元装着，但服务没在运行', platform === 'launchd' ? `launchctl print gui/${process.getuid?.()}/${service.LAUNCHD_LABEL} 看原因` : `systemctl --user status ${service.SYSTEMD_UNIT} 看原因`));
  return out;
}

/** 某个 hook 命令里的绝对路径脚本都在不在。 */
function scriptsExist(command: string): boolean {
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] as string).filter((t) => path.isAbsolute(t)).every((t) => fs.existsSync(t));
}

function statusCommands(hooks: Record<string, Array<{ hooks?: Array<{ command?: string }> }>> | undefined): string[] {
  return Object.values(hooks || {}).flat().flatMap((g) => (g.hooks || []).map((h) => h.command || '')).filter((c) => /status\.js/.test(c));
}

function readJsonOr(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function checkAgents(home: string): { checks: Check[]; claudeBareNode: boolean } {
  const g = 'agent 接入';
  const checks: Check[] = [];
  let claudeBareNode = false;
  const hookFix = 'hare --install-status-hooks';
  const mcpFix = 'hare --install-messaging';
  const agents = [
    { name: 'Claude Code', present: agentHooks.hasCommand('claude') || fs.existsSync(path.join(home, '.claude')) },
    { name: 'Codex', present: agentHooks.hasCommand('codex') },
    { name: 'OpenCode', present: agentHooks.hasCommand('opencode') },
  ];
  for (const { name, present } of agents) {
    if (!present) continue;
    let hooks: string[] = [];
    let mcp = false;
    let barePathNode = false;   // 从前的 OpenCode 插件不带 Node 路径，用 PATH 里那份
    if (name === 'Claude Code') {
      hooks = statusCommands(readJsonOr(path.join(home, '.claude', 'settings.json'))?.hooks);
      claudeBareNode = hooks.some((c) => /^node\s/.test(c));
      mcp = !!readJsonOr(path.join(home, '.claude.json'))?.mcpServers?.hare;
    } else if (name === 'Codex') {
      hooks = statusCommands(readJsonOr(path.join(home, '.codex', 'hooks.json'))?.hooks);
      try { mcp = /^\[mcp_servers\.hare\]/m.test(fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8')); } catch { mcp = false; }
    } else {
      const plugin = path.join(home, '.config', 'opencode', 'plugins', 'hare-status.js');
      const text = fs.existsSync(plugin) ? fs.readFileSync(plugin, 'utf8') : '';
      const node = /createHareStatus\(\{ node: ("[^"]+")/.exec(text)?.[1];
      hooks = text ? [`${/from ("[^"]+")/.exec(text)?.[1] || ''} ${node || ''}`] : [];
      barePathNode = !!text && !node;
      mcp = ['opencode.json', 'opencode.jsonc'].some((f) => { try { return /"hare"\s*:/.test(fs.readFileSync(path.join(home, '.config', 'opencode', f), 'utf8')); } catch { return false; } });
    }
    if (!hooks.length) checks.push(bad('warn', g, `hooks.${name}`, `${name} 没装状态上报 hook（Dashboard 上看不到它忙 / 等你）`, hookFix));
    else if (!hooks.every(scriptsExist)) checks.push(bad('fail', g, `hooks.${name}`, `${name} 的状态 hook 指向的脚本不存在（代码挪过位置？）`, hookFix));
    else if (barePathNode) checks.push(bad('warn', g, `hooks.${name}`, `${name} 的状态插件是旧版写的，用的是 PATH 里的 node；那份低于 ${MIN_NODE} 时状态灯不动`, hookFix));
    else checks.push(ok(g, `hooks.${name}`, `${name} 的状态上报 hook 已装`));
    checks.push(mcp ? ok(g, `mcp.${name}`, `${name} 已注册 hare MCP 工具`) : bad('warn', g, `mcp.${name}`, `${name} 没注册 hare MCP 工具（项目、会话间消息、新开会话）`, mcpFix));
  }
  return { checks, claudeBareNode };
}

function checkDisk(): Check[] {
  const g = '磁盘';
  const dirs = [...new Set([paths.getBaseDir(), paths.installLayout()?.prefix].filter((d): d is string => !!d))];
  return dirs.map((dir) => {
    let probe = dir;
    while (!fs.existsSync(probe)) probe = path.dirname(probe);
    const st = fs.statfsSync(probe);
    const free = st.bavail * st.bsize;
    const gb = (free / 1024 ** 3).toFixed(1);
    if (free < DISK_FAIL) return bad('fail', g, `disk:${dir}`, `${dir} 所在分区只剩 ${gb} GB`, '清理磁盘：日志、上传目录（fileAccess.uploadDir）、旧版本都在这附近');
    if (free < DISK_WARN) return bad('warn', g, `disk:${dir}`, `${dir} 所在分区只剩 ${gb} GB`, '升级要放一份新版本（约 100 MB），先清出空间');
    return ok(g, `disk:${dir}`, `${dir} 所在分区剩 ${gb} GB`);
  });
}

export async function runDoctor({ home = os.homedir() }: { home?: string } = {}): Promise<DoctorResult> {
  const installed = readInstalledUnit();
  // 容器里装到一半留下的单元不起作用，daemon 用的 Node 和 PATH 也不是它里面写的那些
  const why = installed && service.managerUnusable(installed.platform);
  const stray = why ? { ...installed, why } : null;
  const other = stray ? null : await service.anotherHare();
  const unit = stray || other ? null : installed;
  const agents = checkAgents(home);
  const daemon = require('./daemon.js') as { isRunning(): boolean };
  // 配置坏了的话，读配置的检查项只会抛一串堆栈：跳过它们，由「配置」那一项说清楚
  const problem = configProblem();
  const checks = [
    ok('版本', 'version', `本机代码 ${describe(buildInfo())}（${paths.repoRoot()}）；终端 zmx`),
    ...checkNode(unit, agents.claudeBareNode),
    await checkNodePty(),
    ...(problem ? [] : checkTerminal(unit)),
    ...checkConfig(problem),
    ...(problem ? [] : await checkRelay(daemon.isRunning())),
    ...checkDaemonAndService(unit, stray, other),
    ...agents.checks,
    ...checkDisk(),
  ];
  const counts: Record<Level, number> = { ok: 0, warn: 0, fail: 0 };
  for (const c of checks) counts[c.level] += 1;
  return { checks, ok: counts.fail === 0, counts };
}

const ICON: Record<Level, string> = { ok: '✅', warn: '⚠️ ', fail: '❌' };

export function formatDoctor(result: DoctorResult): string {
  const lines: string[] = [];
  let group = '';
  for (const c of result.checks) {
    if (c.group !== group) { group = c.group; lines.push('', `[${group}]`); }
    lines.push(`  ${ICON[c.level]} ${c.title}`);
    for (const d of (c.detail || '').split('\n').filter(Boolean)) lines.push(`     ${d.trim()}`);
    if (c.fix) for (const [i, f] of c.fix.split('\n').entries()) lines.push(`     ${i === 0 ? '修法: ' : '      '}${f}`);
  }
  const { ok: n, warn, fail } = result.counts;
  lines.push('', fail ? `❌ ${fail} 项有问题、${warn} 项提醒、${n} 项正常` : warn ? `⚠️  没有问题，${warn} 项提醒、${n} 项正常` : `✅ 全部正常（${n} 项）`);
  return lines.join('\n').replace(/^\n/, '');
}

/** CLI 入口：`hare doctor [--json]`。返回退出码。 */
export async function runDoctorCli(args: string[]): Promise<number> {
  const result = await runDoctor();
  if (args.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else console.log(formatDoctor(result));
  return result.ok ? 0 : 1;
}
