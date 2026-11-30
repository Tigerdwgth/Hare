// scripts/pack-release.mts
// 打 Release 整包 hare.tar.gz（docs/install.md 第 8 节）：
//   node scripts/pack-release.mts [--out <目录>] [--commit <提交号>]
//
// 包里是：
//   - `npm pack --dry-run` 列出的文件（package.json 的 files 白名单，tests/package-files.test.mts 核对它装得下 CLI 与 relay 的依赖图）；
//   - 根目录与 packages/server 两份**生产依赖**：从这份检出里已经装好的 node_modules 按 `npm ls --omit=dev` 的结果拷贝
//     （CI 里先 `npm ci`；本地开发机上的 dev 依赖不会混进去）。唯一的原生模块 node-pty 用 N-API、自带 macOS / Linux 预编译，
//     所以一个包四个平台通用；去掉它的 Windows 预编译、源码与本地编译产物（build/ 在加载顺序里排在 prebuilds/ 前面，混进去会在别的平台上加载失败）；
//   - BUILD.json：版本号、提交号、要求的 zmx 版本（lib/version-info.mts 读）。
// 输出 <out>/hare.tar.gz 与 <out>/hare.tar.gz.sha256（`sha256sum -c` 的格式）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { MIN_VERSION, TESTED_VERSION } from '../lib/terminal/zmx-exec.mts';
import { BUILD_FILE } from '../lib/version-info.mts';
import { BUNDLE_NAME } from '../lib/release-source.mts';

const ROOT = path.resolve(import.meta.dirname, '..');
const TOP = 'hare';
// node-pty 里运行时用不到、又占地方或会被误加载的部分（相对包目录）
const NODE_PTY_DROP = ['build', 'src', 'third_party', 'deps', 'prebuilds/win32-arm64', 'prebuilds/win32-x64'];

function arg(name: string): string | null {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? (process.argv[i + 1] as string) : null;
}

function run(cmd: string, args: string[], cwd: string): string {
  return execFileSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

/** files 白名单里的文件（相对仓库根）。 */
function packedFiles(): string[] {
  const [packed] = JSON.parse(run('npm', ['pack', '--dry-run', '--ignore-scripts', '--json'], ROOT)) as { files: { path: string }[] }[];
  return (packed as { files: { path: string }[] }).files.map((f) => f.path);
}

/** 某个目录（根 / packages/server）的生产依赖目录，相对它自己的 node_modules。 */
function prodDeps(dir: string): string[] {
  // npm ls 遇到多余 / 缺失的包会以非零退出，但 --parseable 的列表照样给全；只在一个都没列出来时报错
  let out: string;
  try { out = run('npm', ['ls', '--omit=dev', '--all', '--parseable'], dir); } catch (e) { out = String((e as { stdout?: string }).stdout || ''); }
  const marker = `${path.sep}node_modules${path.sep}`;
  const deps = out.split('\n').map((l) => l.trim()).filter((l) => l.includes(marker)).map((l) => l.slice(l.indexOf(marker) + marker.length));
  if (!deps.length) throw new Error(`${dir} 里没有装好的生产依赖：先在那里 npm ci`);
  return [...new Set(deps)];
}

/** 拷一个包（不含它下面的 node_modules：嵌套依赖在 npm ls 的列表里单独出现）。 */
function copyPackage(srcModules: string, dstModules: string, rel: string): void {
  const src = path.join(srcModules, rel);
  const dst = path.join(dstModules, rel);
  const drop = rel === 'node-pty' ? new Set(NODE_PTY_DROP.map((d) => path.join(src, d))) : new Set<string>();
  fs.cpSync(src, dst, {
    recursive: true,
    filter: (p) => p === src || (!drop.has(p) && path.relative(src, p).split(path.sep)[0] !== 'node_modules'),
  });
}

function main(): void {
  const out = path.resolve(arg('out') || path.join(ROOT, 'dist-release'));
  const commit = arg('commit') || run('git', ['rev-parse', 'HEAD'], ROOT).trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`提交号不对: ${commit}`);
  const version = String(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-pack-'));
  try {
    const dest = path.join(stage, TOP);
    for (const rel of packedFiles()) {
      fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), path.join(dest, rel));
      fs.chmodSync(path.join(dest, rel), fs.statSync(path.join(ROOT, rel)).mode & 0o777);
    }
    for (const dir of ['.', 'packages/server']) {
      const srcModules = path.join(ROOT, dir, 'node_modules');
      for (const rel of prodDeps(path.join(ROOT, dir))) copyPackage(srcModules, path.join(dest, dir, 'node_modules'), rel);
    }
    const build = { version, commit, source: 'release', builtAt: new Date().toISOString(), zmx: { min: MIN_VERSION, tested: TESTED_VERSION } };
    fs.writeFileSync(path.join(dest, BUILD_FILE), `${JSON.stringify(build, null, 2)}\n`);

    fs.mkdirSync(out, { recursive: true });
    const tarball = path.join(out, BUNDLE_NAME);
    // macOS 的 bsdtar 默认把扩展属性打进包（GNU tar 解开时会刷一屏「未知的扩展头」），关掉
    const noXattrs = process.platform === 'darwin' ? ['--no-xattrs', '--no-mac-metadata'] : [];
    execFileSync('tar', [...noXattrs, '-czf', tarball, '-C', stage, TOP], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    const sha = crypto.createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
    fs.writeFileSync(`${tarball}.sha256`, `${sha}  ${BUNDLE_NAME}\n`);
    console.log(`${tarball}（${(fs.statSync(tarball).size / 1024 / 1024).toFixed(1)} MB）`);
    console.log(`版本 ${version}，提交 ${commit}，sha256 ${sha}`);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

main();
