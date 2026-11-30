// tests/helpers/release-fixtures.mts
// 安装脚本与 `hare upgrade` 的测试用件（docs/install.md 第 12 节）：
//   - 本地静态文件服务器：代替 GitHub Release / nodejs.org / zmx 的下载地址（测试里不上外网），记下每个被请求的路径；
//   - 真的 Release 整包：用 scripts/pack-release.mts 从这份检出打；再按需改 BUILD.json / 某个文件重新打包，造出「新版本」「坏版本」。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const INSTALL_SH = path.join(ROOT, 'install.sh');

export interface StaticServer {
  url: string;
  /** 被请求过的路径（按顺序）。 */
  requests: string[];
  close(): Promise<void>;
}

export async function serveDir(dir: string): Promise<StaticServer> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url || '/', 'http://x').pathname);
    requests.push(rel);
    const file = path.join(dir, path.normalize(rel));
    if (!file.startsWith(dir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Length': fs.statSync(file).size });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => { server.close(() => r()); }) };
}

/**
 * 异步跑一个命令（测试进程里有 relay / 静态服务器，同步等子进程会把它们堵住）。
 * 不给 input 时 stdin 接 /dev/null：以前一律开管道再 end('')，像 `sh -c 'command -v zmx'` 这种瞬间退出的子进程
 * 会让这次写碰上已关闭的管道，抛出没人接的 EPIPE，把整条用例判成 uncaughtException（2026-11-30 在 Linux 上偶发）。
 */
export function runAsync(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const input = opts.input;
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env || process.env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let out = '';
    child.stdout!.on('data', (c) => { out += c; });
    child.stderr!.on('data', (c) => { out += c; });
    if (input !== undefined) child.stdin?.end(input);
    child.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 把 <dir>/hare 打成 <outDir>/hare.tar.gz + .sha256（与 pack-release.mts 同样的 tar 参数）。 */
async function tarUp(stage: string, outDir: string): Promise<string> {
  fs.mkdirSync(outDir, { recursive: true });
  const tarball = path.join(outDir, 'hare.tar.gz');
  const noXattrs = process.platform === 'darwin' ? ['--no-xattrs', '--no-mac-metadata'] : [];
  const r = await runAsync('tar', [...noXattrs, '-czf', tarball, '-C', stage, 'hare'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  if (r.code !== 0) throw new Error(`打包失败: ${r.out}`);
  fs.writeFileSync(`${tarball}.sha256`, `${sha256File(tarball)}  hare.tar.gz\n`);
  return tarball;
}

/** 用 scripts/pack-release.mts 从这份检出打一个真的整包到 outDir。 */
export async function packRelease(outDir: string): Promise<string> {
  const r = await runAsync(process.execPath, [path.join(ROOT, 'scripts', 'pack-release.mts'), '--out', outDir], { cwd: ROOT });
  if (r.code !== 0) throw new Error(`pack-release 失败: ${r.out}`);
  return path.join(outDir, 'hare.tar.gz');
}

/**
 * 从一个整包派生一个新包：改 BUILD.json 的提交号（= 另一个版本），可选地改某个文件的内容（造坏版本）。
 * @param edit 相对包根的路径 → 改写函数
 */
export async function deriveRelease(from: string, outDir: string, commit: string, edit: Record<string, (text: string) => string> = {}): Promise<string> {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-derive-'));
  try {
    const r = await runAsync('tar', ['-xzf', from, '-C', stage]);
    if (r.code !== 0) throw new Error(`解包失败: ${r.out}`);
    const buildFile = path.join(stage, 'hare', 'BUILD.json');
    const build = JSON.parse(fs.readFileSync(buildFile, 'utf8'));
    fs.writeFileSync(buildFile, JSON.stringify({ ...build, commit }, null, 2));
    for (const [rel, fn] of Object.entries(edit)) {
      const file = path.join(stage, 'hare', rel);
      const before = fs.readFileSync(file, 'utf8');
      const after = fn(before);
      if (after === before) throw new Error(`${rel} 没有被改动（替换的锚点不在了？）`);
      fs.writeFileSync(file, after);
    }
    return await tarUp(stage, outDir);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
