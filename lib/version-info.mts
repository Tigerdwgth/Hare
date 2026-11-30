// lib/version-info.mts
// 「这份代码是哪个版本」：daemon 注册时上报、relay 透传与比对、`hare doctor` / `hare upgrade` 判断新旧（docs/install.md 第 8、10 节）。
//
// 两种来源：
//   - 发布包 / 安装脚本装的源码包：根目录有 BUILD.json（scripts/pack-release.mts 或 install.sh 写的），里面有提交号；
//   - git 检出：package.json 的版本号 + `git rev-parse HEAD`。
// 进程内只算一次（换代码要重启进程，本来就是这样）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import paths from './paths.js';

export const BUILD_FILE = 'BUILD.json';

export interface BuildInfo {
  /** package.json 的 version。 */
  version: string;
  /** 完整提交号；取不到为 null。 */
  commit: string | null;
  /** release：Release 整包；ref：按分支 / tag / 提交取的源码包；git：git 检出；unknown：都不是。 */
  source: 'release' | 'ref' | 'git' | 'unknown';
  /** 源码包按哪个 ref 取的（只有 source = ref 时有）。 */
  ref?: string;
  /** 这一版要求的 zmx 版本（pack / install 时从 lib/terminal/zmx-exec.mts 读出）。 */
  zmx?: { min: string; tested: string };
}

function readJson(file: string): Record<string, unknown> | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { return null; }
}

/** 读某个代码目录的版本（`hare upgrade` 用它看新解出来的那一份）。 */
export function buildInfoOf(root: string): BuildInfo {
  const pkgVersion = String(readJson(path.join(root, 'package.json'))?.version || '0.0.0');
  const build = readJson(path.join(root, BUILD_FILE));
  if (build) {
    const source = build.source === 'ref' ? 'ref' : 'release';
    const zmx = build.zmx as BuildInfo['zmx'] | undefined;
    return {
      version: String(build.version || pkgVersion),
      commit: typeof build.commit === 'string' && build.commit ? build.commit : null,
      source,
      ...(typeof build.ref === 'string' ? { ref: build.ref } : {}),
      ...(zmx ? { zmx } : {}),
    };
  }
  if (fs.existsSync(path.join(root, '.git'))) {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', timeout: 5000 });
    const commit = r.status === 0 ? r.stdout.trim() : '';
    return { version: pkgVersion, commit: /^[0-9a-f]{40}$/.test(commit) ? commit : null, source: 'git' };
  }
  return { version: pkgVersion, commit: null, source: 'unknown' };
}

/** 比较 / 描述用：relay 透传的 daemon 自报值里两项都可能是 null。 */
export interface VersionLike {
  version?: string | null;
  commit?: string | null;
}

let cached: BuildInfo | null = null;

/** 本进程在跑的这份代码的版本。 */
export function buildInfo(): BuildInfo {
  cached ??= buildInfoOf(paths.repoRoot());
  return cached;
}

/** 给人看的一行：`4.3.0（ab238aaabe0e）`。 */
export function describe(info: VersionLike | null | undefined): string {
  if (!info?.version) return '未知（旧版本不上报）';
  return info.commit ? `${info.version}（${info.commit.slice(0, 12)}）` : info.version;
}

/** 两份版本是不是同一份代码：都有提交号时比提交号，否则比版本号。 */
export function sameBuild(a: VersionLike | null | undefined, b: VersionLike | null | undefined): boolean {
  if (!a?.version || !b?.version) return false;
  if (a.commit && b.commit) return a.commit === b.commit;
  return a.version === b.version;
}

/** `versions/` 下的目录名：版本号 + 提交号前 12 位。 */
export function versionDirName(info: Pick<BuildInfo, 'version' | 'commit'>): string {
  return info.commit ? `${info.version}-${info.commit.slice(0, 12)}` : info.version;
}
