// lib/upgrade.mts
// `hare upgrade`：把安装脚本装的 Hare 换到新版本，按正确顺序重启，没连上就自动回滚（docs/install.md 第 7 节）。
//
//   取包（与 install.sh 同一套来源：Release 整包 / --ref 源码包 / --bundle-url）→ 核对 sha256 → 解到 versions/ →
//   兼容性检查（Node、zmx；不通过就不切换）→ 原子地换 current → 重启（relay 在前、daemon 在后）→
//   限定时间内 relay 上看到本机在线且报的是新版本 → 否则换回旧目录、再重启、等旧版本连上，退出码 1。
//
// 重启只动 daemon 本身：zmx 会话各有自己的守护进程，都不受影响（systemd 单元缺 KillMode=process 时先重写单元）。
// 升级从不动 zmx：换 zmx 可能结束所有会话。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import paths from './paths.js';
import service from './service.js';
import { isRunning, readPidFile, stopDaemon } from './daemon-pid.mts';
import versionCompare from './version-compare.js';
import { buildInfo, buildInfoOf, describe, sameBuild, versionDirName, BUILD_FILE } from './version-info.mts';
import type { BuildInfo } from './version-info.mts';
import { bundleUrl, sourceUrl } from './release-source.mts';
import { waitOnline, describeSelf } from './relay-self.mts';
import * as zx from './terminal/zmx-exec.mts';

type Layout = NonNullable<ReturnType<typeof paths.installLayout>>;

export interface UpgradeOptions {
  /** Release 版本（如 v4.3.0）；不给就是最新。 */
  version?: string | null;
  /** 按 ref 取源码包（本机 npm ci）。 */
  ref?: string | null;
  /** 直接给整包地址（http(s):// 或 file://），旁边要有 .sha256。 */
  bundleUrl?: string | null;
  /** 已经是这个版本时也重装。 */
  force?: boolean;
  /** 等新版本连上 relay 的秒数。 */
  timeoutSeconds?: number;
  log?: (line: string) => void;
}

class UpgradeError extends Error {}

function run(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (c) => { output += c; });
    child.stderr.on('data', (c) => { output += c; });
    child.on('error', (e) => { output += e.message; });
    child.on('close', (code) => resolve({ code: code ?? 1, output: output.trim() }));
  });
}

/** 与 install.sh 同样的下载参数：重试 3 次，低于 1KB/s 持续 60 秒判失败；file:// 也走 curl。 */
async function download(url: string, out: string, what: string, log: (s: string) => void): Promise<void> {
  log(`下载 ${what}: ${url}`);
  const r = await run('curl', ['-fsSL', '--retry', '3', '--connect-timeout', '20', '--speed-limit', '1024', '--speed-time', '60', '-o', out, url]);
  if (r.code !== 0) {
    throw new UpgradeError(`下载 ${what} 失败（${r.output}）。网络慢或不通时：HARE_GITHUB_PROXY=<代理前缀>、https_proxy=<代理>，`
      + '或在别的机器上下好整包后 hare upgrade --bundle-url file:///<路径>/hare.tar.gz');
  }
}

const sha256 = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** 解开 tar.gz 到 dir，返回里面唯一的顶层目录。 */
async function extract(tarball: string, dir: string): Promise<string> {
  const r = await run('tar', ['-xzf', tarball, '-C', dir]);
  if (r.code !== 0) throw new UpgradeError(`解包失败: ${r.output}`);
  const [top] = fs.readdirSync(dir);
  if (!top) throw new UpgradeError('包是空的');
  return path.join(dir, top);
}

async function fetchBundle(url: string, work: string, log: (s: string) => void): Promise<string> {
  const tarball = path.join(work, 'hare.tar.gz');
  await download(url, tarball, 'Hare', log);
  await download(`${url}.sha256`, `${tarball}.sha256`, 'Hare 的校验和', log);
  const want = fs.readFileSync(`${tarball}.sha256`, 'utf8').trim().split(/\s+/)[0];
  const got = sha256(tarball);
  if (want !== got) throw new UpgradeError(`Hare 包的 sha256 不符（期望 ${want}，实际 ${got}）：文件损坏或被替换`);
  log('  sha256 核对通过');
  return extract(tarball, fs.mkdtempSync(path.join(work, 'x-')));
}

/** GitHub 的源码包由 git archive 生成，第一个 pax 头里记着提交号。 */
function archiveCommit(tarball: string): string | null {
  const head = zlib.gunzipSync(fs.readFileSync(tarball)).subarray(0, 1024).toString('latin1');
  return /\d+ comment=([0-9a-f]{40})\n/.exec(head)?.[1] || null;
}

async function fetchSource(ref: string, layout: Layout, work: string, log: (s: string) => void): Promise<string> {
  const tarball = path.join(work, 'source.tar.gz');
  await download(sourceUrl(ref), tarball, `Hare 源码（${ref}）`, log);
  log('  源码包没有校验和，只靠 HTTPS');
  const dir = await extract(tarball, fs.mkdtempSync(path.join(work, 'x-')));
  const nodeDir = path.dirname(fs.realpathSync(layout.node));
  const env = { ...process.env, PATH: `${nodeDir}:${process.env.PATH || ''}`, ...(process.env.HARE_NPM_REGISTRY ? { npm_config_registry: process.env.HARE_NPM_REGISTRY } : {}) };
  for (const d of [dir, path.join(dir, 'packages', 'server')]) {
    log(`  npm ci --omit=dev（${d}）`);
    const r = await run(path.join(nodeDir, 'npm'), ['ci', '--omit=dev', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: d, env });
    if (r.code !== 0) throw new UpgradeError(`npm ci 失败（${d}）：${r.output.split('\n').slice(-5).join(' / ')}。连不上 npm registry 时设 HARE_NPM_REGISTRY=https://registry.npmmirror.com`);
  }
  const { version } = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version: string };
  fs.writeFileSync(path.join(dir, BUILD_FILE), `${JSON.stringify({ version, commit: archiveCommit(tarball), source: 'ref', ref, builtAt: new Date().toISOString() }, null, 2)}\n`);
  return dir;
}

/** 新版本能不能在这台机器上跑：Node 版本、zmx 版本。不能就不切换。 */
function checkCompatible(dir: string, info: BuildInfo, layout: Layout): void {
  const engines = String((JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { engines?: { node?: string } }).engines?.node || '');
  const need = /^>=\s*(\d+(?:\.\d+){0,2})$/.exec(engines)?.[1];
  const have = /^v(\d+\.\d+\.\d+)/.exec(spawnSync(layout.node, ['--version'], { encoding: 'utf8' }).stdout.trim())?.[1];
  if (need && (!have || versionCompare.compareVersions(have, need) < 0)) {
    throw new UpgradeError(`新版本要求 Node ${engines}，${layout.node} 是 ${have ? `v${have}` : '跑不起来的'}。先重跑安装脚本（加 --private-node 装一份私有 Node），再升级`);
  }
  if (info.zmx) {
    const probe = zx.probeZmx(process.env.PATH || '');
    if (!probe.version || versionCompare.compareVersions(probe.version, info.zmx.min) < 0) {
      throw new UpgradeError(`新版本要求 zmx ≥ ${info.zmx.min}，这台机器上是 ${probe.version || '没有'}。升级 zmx 可能结束所有会话：先在 Dashboard 里收尾，`
        + `装好 zmx ${info.zmx.tested} 再升级（升级本身不动 zmx）`);
    }
  }
}

/** 原子地把 current 指到 versions/<name>（symlink 到临时名再 rename）。返回原来指向的相对路径。 */
function switchCurrent(layout: Layout, target: string): string {
  const link = path.join(layout.prefix, 'current');
  const before = fs.readlinkSync(link);
  const tmp = path.join(layout.prefix, `.current-${process.pid}`);
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(target, tmp);
  fs.renameSync(tmp, link);
  return before;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 本机 relay 托管的 HTTP 端口（没装 relay 托管时 null）。 */
function relayPort(platform: string | null): number | null {
  const file = platform ? service.serviceFilePath(platform, 'relay') : null;
  if (!file || !fs.existsSync(file)) return null;
  const m = /PORT(?:=|<\/key><string>)(\d+)/.exec(fs.readFileSync(file, 'utf8'));
  return m ? Number(m[1]) : null;
}

async function waitRelayUp(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/machines/self`, { signal: AbortSignal.timeout(3000) });
      if (res.status === 401) return true;   // 没带令牌：relay 起来了才会这样回
    } catch { /* 还没起来 */ }
    await sleep(500);
  }
  return false;
}

/**
 * 重启一个托管单元。macOS 上旧版本装的 LaunchAgent 没有 ProcessType=Interactive（系统会给它限速，机器忙时
 * daemon / relay 回不了心跳）：先原地补上并重新加载，这一步本身就是重启，返回 true。其余情况照常重启，返回 false。
 */
function restartManaged(platform: string | null, kind: 'daemon' | 'relay'): boolean {
  if (platform === 'launchd' && service.ensureLaunchdInteractive(kind)) return true;
  service.restartService({ platform, kind });
  return false;
}

/**
 * 按正确顺序重启：relay（本机装了 relay 托管时）→ daemon。返回 daemon 这一侧做了什么（null = daemon 没在跑也没有托管，没动它）。
 * startIfStopped：没有托管、daemon 也没在跑时把它起来（回滚用：新版本的 daemon 可能已经崩了退出）。
 */
async function restartAll(layout: Layout, timeoutMs: number, log: (s: string) => void, { startIfStopped = false } = {}): Promise<string | null> {
  const platform = service.detectPlatform();
  const port = relayPort(platform);
  if (port) {
    restartManaged(platform, 'relay');
    log(`  已重启 relay（${service.serviceFilePath(platform, 'relay')}）`);
    if (!await waitRelayUp(port, timeoutMs)) throw new UpgradeError(`relay 在 ${timeoutMs / 1000} 秒内没有在端口 ${port} 上起来`);
  }
  if (!fs.existsSync(paths.getConfigPath())) return null;
  const unitFile = platform ? service.serviceFilePath(platform) : null;
  if (platform && unitFile && fs.existsSync(unitFile)) {
    // 旧单元缺 KillMode=process 时 restart 会把会话一起杀掉：先重写单元（installService 会写入并重启）
    if (platform === 'systemd-user' && !/^KillMode=process$/m.test(fs.readFileSync(unitFile, 'utf8'))) {
      service.installService({ platform });
      return '托管单元缺 KillMode=process，重写单元并重启了 daemon';
    }
    return restartManaged(platform, 'daemon')
      ? '托管单元缺 ProcessType=Interactive，补上并重新加载了 daemon'
      : `已重启托管的 daemon（${platform}）`;
  }
  let stopped = '';
  if (isRunning()) {
    const pid = daemonPid() as number;
    stopDaemon();
    for (let i = 0; i < 100 && alive(pid); i += 1) await sleep(100);
    stopped = `按 PID ${pid} 停掉了手动起的 daemon，`;
  } else if (!startIfStopped) {
    return null;
  }
  const r = await run(layout.launcher, ['--daemon', 'start']);
  if (r.code !== 0) throw new UpgradeError(`daemon 启动失败: ${r.output}`);
  return `${stopped}以后台方式起了新的 daemon`;
}

const daemonPid = (): number | null => readPidFile()?.pid ?? null;

/**
 * 重启之后，等 relay 上看到本机在线且报的是 build。重装同一版时旧进程报的也是这个版本，它断开之前就会被认成新的：
 * 还要 pid 文件里已经不是重启前的那个进程。
 */
const waitRestarted = (build: BuildInfo, oldPid: number | null, timeoutMs: number) =>
  waitOnline({ timeoutMs, accept: (b) => sameBuild(b.daemon, build) && daemonPid() !== oldPid });

function logTail(): string {
  try { return fs.readFileSync(paths.getLogPath(), 'utf8').trim().split('\n').slice(-15).join('\n'); } catch { return '（没有日志）'; }
}

/** 留当前与上一个版本，其余删掉（含没收拾干净的 .incoming-*）。 */
function prune(layout: Layout, keep: string[]): void {
  const dir = path.join(layout.prefix, 'versions');
  const kept = new Set(keep.map((k) => path.basename(k)));
  for (const name of fs.readdirSync(dir)) {
    if (!kept.has(name)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

export async function runUpgrade(opts: UpgradeOptions = {}): Promise<number> {
  const log = opts.log || ((s: string) => console.log(s));
  const layout = paths.installLayout();
  if (!layout) {
    log(`这份 Hare 不是安装脚本装的（${paths.repoRoot()}），hare upgrade 只管安装脚本的目录结构。`);
    log('  git 检出：git pull 之后重启 daemon（托管的：hare service install）；');
    log('  或者用安装脚本装一份可升级的（docs/install.md），之后就能 hare upgrade。');
    return 1;
  }
  const timeoutMs = (opts.timeoutSeconds ?? 60) * 1000;
  const work = fs.mkdtempSync(path.join(layout.prefix, 'versions', '.incoming-'));
  const current = buildInfo();
  try {
    const dir = opts.ref ? await fetchSource(opts.ref, layout, work, log) : await fetchBundle(opts.bundleUrl || bundleUrl(opts.version || null), work, log);
    const next = buildInfoOf(dir);
    if (sameBuild(next, current) && !opts.force) {
      log(`已经是 ${describe(next)}，不用升级（要重装加 --force）`);
      return 0;
    }
    checkCompatible(dir, next, layout);
    let name = versionDirName(next);
    // 重装正在用的这一版：不动正在运行的目录，换到带时间后缀的新目录，没连上还能换回来
    if (path.basename(fs.realpathSync(path.join(layout.prefix, 'current'))) === name) name += `-r${Date.now()}`;
    const target = path.join(layout.prefix, 'versions', name);
    fs.rmSync(target, { recursive: true, force: true });
    fs.renameSync(dir, target);
    const previous = switchCurrent(layout, path.join('versions', name));
    log(`切换: ${describe(current)} → ${describe(next)}（${layout.prefix}/current → versions/${name}）`);

    const oldPid = daemonPid();
    let what: string | null;
    try {
      what = await restartAll(layout, timeoutMs, log);
    } catch (e) {
      what = `重启失败：${(e as Error).message}`;
    }
    if (what === null) {
      log('daemon 没在跑、也没有托管：只换了代码，没有启动它（要启动：hare setup）');
      prune(layout, [name, previous]);
      return 0;
    }
    log(`  ${what}`);
    const { ok, last } = what.startsWith('重启失败') ? { ok: false, last: null } : await waitRestarted(next, oldPid, timeoutMs);
    if (ok) {
      log(`✅ 升级完成：relay 上看到本机在线，版本 ${describe(next)}`);
      prune(layout, [name, previous]);
      return 0;
    }
    log(`❌ ${timeoutMs / 1000} 秒内没确认新版本连上：${last ? describeSelf(last) : what}`);
    log(`daemon 日志最后几行（${paths.getLogPath()}）：\n${logTail()}`);
    log(`回滚到 ${describe(current)} …`);
    switchCurrent(layout, previous);
    const failedPid = daemonPid();
    try {
      log(`  ${await restartAll(layout, timeoutMs, log, { startIfStopped: true })}`);
    } catch (e) {
      log(`  回滚后重启失败：${(e as Error).message}`);
    }
    const back = await waitRestarted(current, failedPid, timeoutMs);
    log(back.ok ? `↩️  已回滚，旧版本 ${describe(current)} 重新连上了` : `⚠️  已换回旧代码，但 ${timeoutMs / 1000} 秒内没确认它连上：${describeSelf(back.last)}；hare doctor 看原因`);
    fs.rmSync(target, { recursive: true, force: true });
    return 1;
  } catch (e) {
    if (!(e instanceof UpgradeError)) throw e;
    log(`❌ ${e.message}`);
    log('没有切换，当前版本照常运行。');
    return 1;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
