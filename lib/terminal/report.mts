import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as zx from './zmx-exec.mts';

// PATH 里找不到 zmx 时再看这几处常见的安装位置：装了但不在 PATH 里，要明说是 PATH 的问题
const COMMON_DIRS = (): string[] => [path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.nix-profile', 'bin')];

export interface BackendReport {
  ok: boolean;
  /** 给人看的几行（已经带好缩进）。 */
  lines: string[];
  /** ok 为 false 时的完整报错（问题和修复步骤），可以直接 throw / 打印。 */
  error: string | null;
}

/** PATH 之外的常见位置里有没有 zmx（有就是「装了但 daemon 找不到」）。 */
function zmxOutsidePath(pathEnv: string): string | null {
  const inPath = new Set(pathEnv.split(':').filter(Boolean).map((d) => path.resolve(d)));
  for (const dir of COMMON_DIRS()) {
    const bin = path.join(dir, zx.ZMX_BIN);
    if (inPath.has(path.resolve(dir))) continue;
    try { fs.accessSync(bin, fs.constants.X_OK); return bin; } catch { /* 这里没有 */ }
  }
  return null;
}

/**
 * @param pathEnv daemon 将要用的 PATH（`hare service install` 写进托管单元的就是当前 shell 的 PATH）
 * @param pathLabel 报告里怎么称呼这个 PATH
 */
export function backendReport({ pathEnv = process.env.PATH || '', pathLabel = 'daemon 的 PATH' }: { pathEnv?: string; pathLabel?: string } = {}): BackendReport {
  const lines = ['终端后端: zmx'];
  const probe = zx.probeZmx(pathEnv);
  const problem = zx.probeProblem(probe);
  const dir = zx.socketDirOrNull();
  if (dir) lines.push(`  zmx socket 目录: ${dir}`);
  if (!problem) {
    lines.push(`  zmx: ${probe.bin} ${probe.version}（需要 ≥ ${zx.MIN_VERSION}，实测 ${zx.TESTED_VERSION}）✅`);
    if (probe.version !== zx.TESTED_VERSION) lines.push(`  注意：装的不是实测版本 ${zx.TESTED_VERSION}；升级 / 换 zmx 版本前先在 Dashboard 里收尾，换版本可能结束所有会话`);
    return { ok: true, lines, error: null };
  }
  const outside = probe.bin ? null : zmxOutsidePath(pathEnv);
  const detail = outside
    ? `${pathLabel} 里找不到 zmx：${outside} 装着，但 ${path.dirname(outside)} 不在${pathLabel}里（${pathLabel}=${pathEnv}）。`
      + `把它加进 PATH 后在同一个 shell 里重跑 \`hare service install\`，或把 zmx 放到 PATH 里已有的目录。`
    : problem.replace('daemon 的 PATH', pathLabel);
  const error = `${detail}\n${zx.installHint()}`;
  lines.push(`  ❌ ${error.split('\n').join('\n  ')}`);
  return { ok: false, lines, error };
}
