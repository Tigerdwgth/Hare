// lib/terminal/zmx-exec.mts
// 所有 zmx 调用的唯一出口（与 lib/tmux-exec.js 对 tmux 做的是同一件事）：决定用哪个 socket 目录、给子进程什么环境，
// 并在测试里拦住「落到默认目录」的调用。
//
// socket 目录（docs/terminal-backends.md「socket 目录」）：zmx 每个会话一个 unix socket，全放在一个目录里；
// zmx 自己的默认值是 XDG_RUNTIME_DIR/zmx → TMPDIR/zmx-<uid> → /tmp/zmx-<uid>，这三个变量在 launchd / systemd /
// cron / ssh 登录里各不相同，daemon、hook、命令行各算各的就会看到不同的会话。所以 Hare 一律显式给 ZMX_DIR：
//   1. 环境变量 HARE_ZMX_DIR（测试用；也可用来临时指到别处）
//   2. 配置 terminal.zmx.socketDir
//   3. <HARE_HOME|~/.hare>/zmx
// 目录由我们先建成 0700（zmx 自己建是 0750，且不改已存在目录的权限）。daemon、hook、MCP 服务、`hare zmx …`
// 都调 socketDir()，会话里的进程另从环境继承同一个 ZMX_DIR。
//
// 哨兵：HARE_ZMX_GUARD=1，或在 `node --test` 的子进程里（NODE_TEST_CONTEXT），只认显式给的 HARE_ZMX_DIR；
// 没给时 zmx 后端视为不存在（socketDirOrNull 返回 null），硬要调就抛错 —— 测试绝不会碰到真实的 ~/.hare/zmx。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptionsWithStringEncoding, SpawnSyncReturns } from 'node:child_process';
import paths from '../paths.js';
import versionCompare from '../version-compare.js';
import socketPath from '../messaging/socket-path.js';
import { terminalSettings } from './settings.mts';

/** zmx 可执行文件：从 PATH 找。除了本文件，只有 node-pty 起 attach 客户端时用到这个名字（zmx-backend.mts 的 attachSpec）。 */
export const ZMX_BIN = 'zmx';
export const ENV_DIR = 'HARE_ZMX_DIR';
export const ENV_GUARD = 'HARE_ZMX_GUARD';
const DIR_NAME = 'zmx';
// history --screen / --scrollback 与冻结的 IPC 布局都是 1.0.0 引入的（官方 CHANGELOG）；实测版本 1.0.2
export const MIN_VERSION = '1.0.0';
// 文档、报错与 CI 里固定的版本（官方二进制下载地址里的版本号）
export const TESTED_VERSION = '1.0.2';
// 目录太深时留给会话名的字节数下限：`cc-` + 12 位哈希的短名要放得下
const MIN_NAME_BYTES = 24;
const TIMEOUT_MS = 5000;

export class ZmxDirGuardError extends Error {
  readonly code = 'ZMX_DEFAULT_DIR_GUARD';

  constructor() {
    super(`拒绝在默认目录上调用 zmx：测试进程（${ENV_GUARD} / NODE_TEST_CONTEXT）必须用 ${ENV_DIR} 指定私有 socket 目录`);
    this.name = 'ZmxDirGuardError';
  }
}

function guardActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ENV_GUARD] === '1' || !!env.NODE_TEST_CONTEXT;
}

/** zmx 的 socket 目录；测试进程里没显式给时返回 null（= 这个进程里没有 zmx 后端）。 */
export function socketDirOrNull(): string | null {
  const explicit = process.env[ENV_DIR];
  if (explicit) return explicit;
  if (guardActive()) return null;
  return terminalSettings().zmxSocketDir || path.join(paths.getBaseDir(), DIR_NAME);
}

export function socketDir(): string {
  const dir = socketDirOrNull();
  if (!dir) throw new ZmxDirGuardError();
  return dir;
}

/** 这个目录下会话名最多几个字节（zmx 按 目录 + '/' + 名字 算 socket 路径）。 */
export function maxNameBytes(dir: string = socketDir()): number {
  return socketPath.maxSocketPathBytes() - Buffer.byteLength(dir) - 1;
}

/** 建好 socket 目录（0700、属于自己、够短）。daemon 启动与 `hare zmx` 调；别处只读不建。 */
export function ensureSocketDir(): string {
  const dir = socketDir();
  if (maxNameBytes(dir) < MIN_NAME_BYTES) {
    throw new Error(`zmx 的 socket 目录太深（${dir}）：unix socket 路径上限 ${socketPath.maxSocketPathBytes()} 字节，留给会话名的不足 ${MIN_NAME_BYTES} 字节。`
      + '请在 config.json 里把 terminal.zmx.socketDir 指到一个短路径');
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.statSync(dir);
  if (process.getuid && st.uid !== process.getuid()) throw new Error(`zmx 的 socket 目录不属于当前用户: ${dir}`);
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  return dir;
}

/**
 * 给 zmx 子进程的环境：显式 ZMX_DIR；去掉 ZMX_SESSION（带着它 `zmx attach` 会变成「让外层客户端切换会话」，
 * 实测 1.0.2 直接退出、不建会话）与 ZMX_SESSION_PREFIX（会给我们传的每个名字加前缀）。
 */
export function zmxEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, ZMX_DIR: socketDir() };
  delete env.ZMX_SESSION;
  delete env.ZMX_SESSION_PREFIX;
  return env;
}

/**
 * 网页终端的 attach 客户端（node-pty 起）用的环境。新建会话时它也是会话的环境（会话守护进程从第一个客户端 fork）：
 * 关掉 ctrl+\ 脱离键（否则用户按的 ctrl+\ 被客户端吃掉）；去掉 TMUX / TMUX_PANE —— daemon 自己若是从 tmux 窗格里
 * 启动的，这两个变量会原样漏进会话，里面的 hook 就会把事件记到 daemon 所在的那个 tmux 窗格头上。
 */
export function attachEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = zmxEnv(base);
  env.ZMX_NO_DETACH_KEY = '1';
  delete env.TMUX;
  delete env.TMUX_PANE;
  return env;
}

export type ZmxSpawnOptions = Partial<Omit<SpawnSyncOptionsWithStringEncoding, 'encoding'>>;

/** spawnSync('zmx', …) 的替代：输出按 utf8 字符串返回，带超时。 */
export function spawnZmxSync(args: readonly string[], opts: ZmxSpawnOptions = {}): SpawnSyncReturns<string> {
  // A migrated agent inherits its old tmux PATH. Its hook needs the same zmx that created the target.
  const env = zmxEnv(opts.env);
  return spawnSync(env.HARE_LOCAL_MIGRATION_ZMX || ZMX_BIN, args, { timeout: TIMEOUT_MS, ...opts, encoding: 'utf8', env });
}

/**
 * `hare zmx <参数…>`：把终端原样交给 zmx（attach 要独占 stdin / stdout），只补上 ZMX_DIR。
 * 这里**不**清 ZMX_SESSION：在某个 zmx 会话里敲 `hare zmx attach 别的会话` 是 zmx 自己的「切换会话」，靠的就是它。
 * @returns zmx 的退出码
 */
export function runZmxInTerminal(args: readonly string[]): number {
  const r = spawnSync(ZMX_BIN, args, { stdio: 'inherit', env: { ...process.env, ZMX_DIR: ensureSocketDir() } });
  if (r.error) {
    const missing = (r.error as NodeJS.ErrnoException).code === 'ENOENT';
    throw new Error(missing ? 'PATH 里找不到 zmx（https://zmx.sh/getting-started）' : r.error.message);
  }
  return r.status ?? 1;
}

let cachedVersion: string | null | undefined;

/** PATH 上 zmx 的版本号；没装返回 null。进程内只探测一次（装 / 卸 zmx 后重启 daemon）。 */
export function installedVersion(): string | null {
  if (cachedVersion !== undefined) return cachedVersion;
  const r = spawnZmxSync(['version']);
  const m = r.status === 0 ? /^zmx\s+(\d+\.\d+\.\d+)/m.exec(r.stdout || '') : null;
  cachedVersion = m ? (m[1] as string) : null;
  return cachedVersion;
}

// ── 装没装、能不能用（daemon 启动、`--daemon status`、安装向导、`hare join`、`hare service install` 共用）──

/** 官方二进制的系统 / 架构名（https://zmx.sh/getting-started ：zmx-<版本>-<linux|macos>-<aarch64|x86_64>.tar.gz）。 */
const RELEASE_OS: Partial<Record<NodeJS.Platform, string>> = { darwin: 'macos', linux: 'linux' };
const RELEASE_ARCH: Partial<Record<string, string>> = { arm64: 'aarch64', x64: 'x86_64' };

/** 这台机器该下载的官方二进制；没有对应包的平台返回 null。 */
export function releaseUrl(platform: NodeJS.Platform = process.platform, arch: string = process.arch, version: string = TESTED_VERSION): string | null {
  const os = RELEASE_OS[platform];
  const cpu = RELEASE_ARCH[arch];
  return os && cpu ? `https://zmx.sh/a/zmx-${version}-${os}-${cpu}.tar.gz` : null;
}

/** 怎么装 zmx（多行，缩进好了直接拼进报错）。固定版本：升级 zmx 可能结束所有正在跑的会话。 */
export function installHint(): string {
  const url = releaseUrl();
  return [
    `装 zmx（需要 ≥ ${MIN_VERSION}，Hare 实测 ${TESTED_VERSION}；请固定版本，不要用会自动升级的装法 —— 升级 zmx 可能结束所有正在跑的会话）：`,
    url
      ? `       mkdir -p ~/.local/bin && curl -fsSL ${url} | tar -xz -C ~/.local/bin zmx`
      : `       这个平台（${process.platform}/${process.arch}）没有官方二进制，按 https://zmx.sh/getting-started 从源码构建`,
    '     其它装法（Homebrew：brew install neurosnap/tap/zmx 并 brew pin zmx）见 https://zmx.sh/getting-started 。',
    '     装好后确认 daemon 的 PATH 里有它：由 launchd / systemd 托管的 daemon 用的是 `hare service install` 时写进去的 PATH，',
    '     在能找到 zmx 的那个 shell 里重跑一次 `hare service install`',
  ].join('\n');
}

/**
 * 问题描述 + 两条出路（装 zmx / 改回 tmux）。explicit = 配置文件里显式写了 zmx（否则是吃的默认值）。
 * @param fix 第一条出路；不给就是「装 zmx」
 */
export function withWaysOut(problem: string, { explicit, fix = installHint() }: { explicit: boolean; fix?: string }): string {
  const configPath = paths.getConfigPath();
  const lead = explicit
    ? `配置里写了 terminal.backend = "zmx"（${configPath}）。${problem}`
    : `新建会话的默认后端已经是 zmx（${configPath} 里没有写 terminal.backend）。${problem}`;
  const tmux = explicit
    ? `继续用 tmux：把 ${configPath} 里的 terminal.backend 改成 "tmux"`
    : `继续用 tmux：在 ${configPath} 里写 "terminal": { "backend": "tmux" }`;
  return `${lead}\n二选一，然后重启 daemon（已有的 tmux 会话两种做法下都照常可用）：\n  1. ${fix}\n  2. ${tmux}`;
}

/** PATH 上能不能找到 zmx、是什么版本（`hare service install` 按将要写进托管单元的 PATH 查）。 */
export interface ZmxProbe {
  /** 按这个 PATH 找到的 zmx；找不到为 null。 */
  bin: string | null;
  /** 版本号；找不到或读不出为 null。 */
  version: string | null;
}

/**
 * 按给定的 PATH 找 zmx 并读版本。只读：`zmx version` 也会建它的 socket 目录，这里给一个用完即删的临时目录，
 * 不碰 Hare 的 socket 目录（那个目录存在与否决定 tmux 机器上要不要看 zmx 会话，见 index.mts 的 zmxActive）。
 */
export function probeZmx(pathEnv: string = process.env.PATH || ''): ZmxProbe {
  const found = spawnSync('/bin/sh', ['-c', `command -v ${ZMX_BIN}`], { encoding: 'utf8', timeout: TIMEOUT_MS, env: { PATH: pathEnv } });
  const bin = found.status === 0 ? found.stdout.trim() : '';
  if (!bin) return { bin: null, version: null };
  const scratch = fs.mkdtempSync(path.join('/tmp', 'hare-zmx-probe-'));
  try {
    const r = spawnSync(bin, ['version'], { encoding: 'utf8', timeout: TIMEOUT_MS, env: { PATH: pathEnv, HOME: process.env.HOME, ZMX_DIR: scratch } });
    const m = r.status === 0 ? /^zmx\s+(\d+\.\d+\.\d+)/m.exec(r.stdout || '') : null;
    return { bin, version: m ? (m[1] as string) : null };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** 这个探测结果为什么不能用；能用返回 null。 */
export function probeProblem(probe: ZmxProbe): string | null {
  if (!probe.bin) return 'daemon 的 PATH 里找不到 zmx。';
  if (!probe.version) return `${probe.bin} 读不出版本号（zmx version 失败）。`;
  if (versionCompare.compareVersions(probe.version, MIN_VERSION) < 0) return `${probe.bin} 的版本 ${probe.version} 太旧，需要 ${MIN_VERSION} 及以上（history --screen / --scrollback）。`;
  return null;
}

/**
 * 新建会话用 zmx 时 daemon 启动前调（脱离到后台之前，敲 `--daemon start` 的人当场看得到）：没装 / 版本太旧 /
 * socket 目录不可用都直接抛错，报错里给出两条出路（装 zmx，或改回 tmux），不悄悄退回 tmux。
 * @param explicit 配置文件里显式写了 zmx（否则是吃的默认值）
 */
export function assertUsable({ explicit }: { explicit: boolean }): string {
  try {
    ensureSocketDir();
  } catch (e) {
    const fix = `把 ${paths.getConfigPath()} 里的 terminal.zmx.socketDir 指到一个短路径、属于自己的目录`;
    throw new Error(withWaysOut((e as Error).message, { explicit, fix }));
  }
  const version = installedVersion();
  const probe: ZmxProbe = version ? { bin: ZMX_BIN, version } : { bin: probeZmx().bin, version: null };
  const problem = probeProblem(probe);
  if (problem) throw new Error(withWaysOut(probe.bin ? problem : `${problem}（PATH=${process.env.PATH || ''}）`, { explicit }));
  return version as string;
}

export function _resetVersionCache(): void {
  cachedVersion = undefined;
}
