// tests/package-files.test.mts
// 根 package.json 的 `files` 白名单必须装得下 relay 与 CLI 启动时 require 到的每一个本仓库文件：
// 白名单是手写的，新增一个服务端模块忘了登记，打出来的包就起不了 relay（2026-11 漏过 session-folders 与通知那几个文件）。
// 清单以 `npm pack --dry-run` 的真实输出为准，依赖关系从源码里的 require / import 顺藤摸瓜，不手抄一份名单来比。
//
// 注意这只保证「文件都在包里」，不代表「从 npm 包能起 relay」：Node 不给 node_modules 下的 .mts 剥类型
// （ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING），packages/server 的依赖也不在根 package.json 里。见 docs/typescript.md 4.4。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const ROOT = path.join(import.meta.dirname, '..');
// 从这些入口开始找：CLI（hare 命令）、relay（hare --server 与 systemd 起的都是 index.js）
const ENTRIES = ['bin/cli.js', 'packages/server/index.js'];
const SPECIFIER = /require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|from\s+['"](\.{1,2}\/[^'"]+)['"]/g;

/** 相对 import 解析成仓库里的真实文件（与 Node 的 CommonJS 规则一致：先原样，再补 .js，再找目录下的 index.js）。 */
function resolveLocal(fromFile: string, spec: string): string {
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`${path.relative(ROOT, fromFile)} 引用的 ${spec} 在仓库里不存在`);
}

/** 从入口出发能 require / import 到的所有本仓库文件（相对仓库根的路径）。 */
function reachableFiles(): Set<string> {
  const seen = new Set<string>();
  const queue = ENTRIES.map(e => path.join(ROOT, e));
  while (queue.length) {
    const file = queue.pop() as string;
    const rel = path.relative(ROOT, file);
    if (seen.has(rel)) continue;
    seen.add(rel);
    if (!/\.(c|m)?(j|t)s$/.test(file)) continue;
    for (const m of fs.readFileSync(file, 'utf8').matchAll(SPECIFIER)) queue.push(resolveLocal(file, m[1] || m[2]));
  }
  return seen;
}

test('package.json 的 files 装得下 CLI 与 relay 启动时引用到的每一个文件', async () => {
  const { stdout } = await promisify(execFile)('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
  const [packed] = JSON.parse(stdout) as { files: { path: string }[] }[];
  const inPackage = new Set(packed.files.map(f => f.path));
  const reachable = reachableFiles();
  assert.ok(reachable.has('packages/server/session-folders.mts'), '依赖图里应能找到 relay 的 .mts 模块（找不到说明遍历本身坏了）');
  assert.ok(reachable.has('packages/server/notify-delivery.js'));
  assert.deepEqual([...reachable].filter(f => !inPackage.has(f)).sort(), []);
});
