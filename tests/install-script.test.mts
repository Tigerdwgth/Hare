// tests/install-script.test.mts
// install.sh 本身的行为（docs/install.md 第 4 节）：真 /bin/sh 跑真脚本，临时 HOME，下载地址指向本地静态服务器（测试不上外网）。
//   1. `curl | sh` 半路断开：无论断在哪里，都什么也不做（整段在函数里、最后一行才调用）；
//   2. 下载的 zmx 校验和不符：报错、删掉文件、不装；下载失败：报出地址并提示换镜像的变量；
//   3. ~/.local/bin/hare 已经是别人的：不覆盖，改用绝对路径；
//   4. --ref 源码安装：源码包经 HARE_GITHUB_PROXY 取（本地静态服务器上放的是真 git archive），npm ci 真的去问 HARE_NPM_REGISTRY；
//      registry 什么都不给时报清楚、不留半装的版本（成功路径要真 registry，在 Linux 验证机上用 npmmirror 跑过）；
//   5. 重跑时 PATH 最前面就是 <prefix>/bin（Hare 的终端里就是这样）、HARE_NODE=node：<prefix>/bin/node 不会指向自己；
//   6. PATH 里的 node 太旧、也没有 zmx：装私有 Node 24 与 zmx 1.0.2，启动器用私有 Node（不动 PATH 里那份）。
//      这一条要官方包：HARE_TEST_DOWNLOADS 指向放着 node-v24.22.3-<平台>.tar.gz 与 zmx-1.0.2-<平台>.tar.gz 的目录时才跑。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { INSTALL_SH, packRelease, runAsync, serveDir } from './helpers/release-fixtures.mts';
import type { StaticServer } from './helpers/release-fixtures.mts';

const NODE_PLAT = `${process.platform === 'darwin' ? 'darwin' : 'linux'}-${process.arch === 'arm64' ? 'arm64' : 'x64'}`;
const ZMX_PLAT = `${process.platform === 'darwin' ? 'macos' : 'linux'}-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}`;
const NODE_TARBALL = `node-v24.22.3-${NODE_PLAT}.tar.gz`;
const ZMX_TARBALL = `zmx-1.0.2-${ZMX_PLAT}.tar.gz`;
const downloads = process.env.HARE_TEST_DOWNLOADS || '';
const haveDownloads = !!downloads && [NODE_TARBALL, ZMX_TARBALL].every((f) => fs.existsSync(path.join(downloads, f)));
const downloadSkip = haveDownloads ? false : `要官方 Node / zmx 包：设 HARE_TEST_DOWNLOADS 指向放着 ${NODE_TARBALL} 与 ${ZMX_TARBALL} 的目录`;

let root: string;
let served: string;
let files: StaticServer;
let registry: StaticServer | null = null;

/** 一台全新的「机器」：空 HOME，PATH 只有一个私有 bin（放这台机器有的命令）+ 系统目录。 */
function machine(name: string, binaries: Record<string, string>): { home: string; env: NodeJS.ProcessEnv; prefix: string } {
  const home = path.join(root, name);
  const bin = path.join(home, 'sysbin');
  fs.mkdirSync(bin, { recursive: true });
  for (const [cmd, target] of Object.entries(binaries)) {
    if (target.startsWith('#!')) fs.writeFileSync(path.join(bin, cmd), target, { mode: 0o755 });
    else fs.symlinkSync(target, path.join(bin, cmd));
  }
  const env: NodeJS.ProcessEnv = { HOME: home, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, LANG: 'en_US.UTF-8', TMPDIR: os.tmpdir(), HARE_BUNDLE_URL: `${files.url}/hare.tar.gz` };
  return { home, env, prefix: path.join(home, '.local', 'share', 'hare') };
}

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-is-')));
  served = path.join(root, 'served');
  await packRelease(served);
  fs.mkdirSync(path.join(served, 'zmx-bad'));
  fs.writeFileSync(path.join(served, 'zmx-bad', ZMX_TARBALL), 'not the real zmx');
  if (haveDownloads) {
    fs.mkdirSync(path.join(served, 'node', 'v24.22.3'), { recursive: true });
    fs.mkdirSync(path.join(served, 'zmx'));
    fs.symlinkSync(path.join(downloads, NODE_TARBALL), path.join(served, 'node', 'v24.22.3', NODE_TARBALL));
    fs.symlinkSync(path.join(downloads, ZMX_TARBALL), path.join(served, 'zmx', ZMX_TARBALL));
  }
  files = await serveDir(served);
});

after(async () => {
  await files?.close();
  await registry?.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

test('curl | sh 半路断开：断在哪里都什么也不做', async () => {
  const script = fs.readFileSync(INSTALL_SH);
  const m = machine('truncated', { node: process.execPath });
  for (let i = 1; i < 20; i += 1) {
    const cut = script.subarray(0, Math.floor((script.length * i) / 20)).toString('utf8').replace(/�+$/, '');
    const r = await runAsync('/bin/sh', ['-s', '--', '--server', 'http://relay.example.com', '--code', 'X'], { env: m.env, input: cut });
    assert.ok(!fs.existsSync(path.join(m.home, '.local')), `断在 ${i * 5}% 处时有东西被装上了：${r.out}`);
  }
});

test('zmx 校验和不符：报错、删掉文件、不装；下载失败：报出地址并提示换镜像', async () => {
  const bad = machine('badsum', { node: process.execPath });
  const r = await runAsync('/bin/sh', [INSTALL_SH], { env: { ...bad.env, HARE_ZMX_MIRROR: `${files.url}/zmx-bad` } });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /zmx 1\.0\.2 的 sha256 不符（期望 [0-9a-f]{64}，实际 [0-9a-f]{64}）/);
  assert.ok(!fs.existsSync(path.join(bad.prefix, 'bin', 'zmx')));
  assert.deepEqual(fs.readdirSync(path.join(bad.prefix, 'downloads')), []);
  assert.ok(!fs.existsSync(path.join(bad.prefix, 'current')), '没往下走');

  const gone = machine('dlfail', { node: process.execPath });
  const f = await runAsync('/bin/sh', [INSTALL_SH], { env: { ...gone.env, HARE_ZMX_MIRROR: `${files.url}/nowhere` } });
  assert.equal(f.code, 1, f.out);
  assert.match(f.out, new RegExp(`下载 zmx 1\\.0\\.2 失败：${files.url}/nowhere/${ZMX_TARBALL}`));
  assert.match(f.out, /HARE_GITHUB_PROXY/);
  assert.match(f.out, /HARE_NODE_MIRROR=https:\/\/npmmirror\.com\/mirrors\/node/);
});

test('~/.local/bin/hare 已经是别人的：不覆盖，提示用绝对路径', async () => {
  const zmx = (await runAsync('/bin/sh', ['-c', 'command -v zmx'])).out.trim();
  const m = machine('taken', { node: process.execPath, ...(zmx ? { zmx } : {}) });
  fs.mkdirSync(path.join(m.home, '.local', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(m.home, '.local', 'bin', 'hare'), '#!/bin/sh\necho old\n', { mode: 0o755 });
  const r = await runAsync('/bin/sh', [INSTALL_SH, ...(zmx ? [] : ['--no-zmx'])], { env: m.env });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /已经存在、不是这次装的.*没有覆盖/);
  assert.equal(fs.readFileSync(path.join(m.home, '.local', 'bin', 'hare'), 'utf8'), '#!/bin/sh\necho old\n');
  assert.match(r.out, new RegExp(`自检：${path.join(m.prefix, 'bin', 'hare').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} doctor`));
});

test('重跑时先找到的就是 <prefix>/bin 里的 node / zmx：链接不会指向自己；HARE_NODE 可以写命令名', async () => {
  const zmx = (await runAsync('/bin/sh', ['-c', 'command -v zmx'])).out.trim();
  const m = machine('rerun', { node: process.execPath, ...(zmx ? { zmx } : {}) });
  const args = [INSTALL_SH, ...(zmx ? [] : ['--no-zmx'])];
  const bin = path.join(m.prefix, 'bin');
  const systemNode = path.join(m.home, 'sysbin', 'node');
  const works = async (env: NodeJS.ProcessEnv, extra: string[], target: string) => {
    const r = await runAsync('/bin/sh', [...args, ...extra], { env });
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.readlinkSync(path.join(bin, 'node')), target);
    assert.equal((await runAsync(path.join(bin, 'node'), ['--version'], { env })).out.trim(), process.version);
    if (zmx) assert.equal(fs.readlinkSync(path.join(bin, 'zmx')), path.join(m.home, 'sysbin', 'zmx'));
  };
  await works({ ...m.env, HARE_NODE: 'node' }, [], systemNode);
  const inHare = { ...m.env, PATH: `${bin}:${m.env.PATH}` };
  await works(inHare, [], systemNode);
  await works(inHare, ['--prefix', `${m.prefix}/`], systemNode);
  await works({ ...inHare, HARE_NODE: 'node' }, [], systemNode);

  const bad = await runAsync('/bin/sh', args, { env: { ...m.env, HARE_NODE: './node' } });
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /HARE_NODE/);
});

test('--ref 源码安装：从 GitHub（经代理前缀）取源码包，npm ci 用 HARE_NPM_REGISTRY；装不上依赖时不留半装的版本', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  // 与 GitHub 的 /archive/<ref>.tar.gz 同一种东西：git archive，带一层顶层目录，pax 头里记着提交号
  const archive = path.join(served, 'gh', 'https:', 'github.com', 'Tigerdwgth', 'Hare', 'archive', 'main.tar.gz');
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  execFileSync('git', ['-C', repoRoot, 'archive', '--format=tar.gz', '--prefix=Hare-main/', '-o', archive, 'HEAD']);
  const emptyRegistry = path.join(root, 'registry');
  fs.mkdirSync(emptyRegistry);
  registry = await serveDir(emptyRegistry);   // 什么包都没有：每个请求 404，但记下来
  const zmx = (await runAsync('/bin/sh', ['-c', 'command -v zmx'])).out.trim();
  const m = machine('fromsource', { node: process.execPath, ...(zmx ? { zmx } : {}) });
  const r = await runAsync('/bin/sh', [INSTALL_SH, '--ref', 'main', ...(zmx ? [] : ['--no-zmx'])], {
    env: { ...m.env, HARE_GITHUB_PROXY: `${files.url}/gh/`, HARE_NPM_REGISTRY: registry.url },
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /下载 Hare 源码（main）: http:\/\/127\.0\.0\.1:\d+\/gh\/https:\/\/github\.com\/Tigerdwgth\/Hare\/archive\/main\.tar\.gz/);
  assert.ok(files.requests.includes('/gh/https://github.com/Tigerdwgth/Hare/archive/main.tar.gz'), '源码包经代理前缀取');
  assert.ok(registry.requests.length > 0, `npm ci 去问了 HARE_NPM_REGISTRY：${r.out}`);
  assert.doesNotMatch(r.out, /not found\s*$/m, '没有把 npm_config_registry=… 当成命令名');
  assert.match(r.out, /❌ npm ci 失败（.*app）。连不上 npm registry 时设 HARE_NPM_REGISTRY/);
  assert.ok(!fs.existsSync(path.join(m.prefix, 'current')), '没切到半装的版本');
  assert.deepEqual(fs.readdirSync(path.join(m.prefix, 'versions')), [], '没有半装的版本目录（含解了一半的 .incoming-*）');
  assert.ok(!fs.existsSync(path.join(m.prefix, 'downloads', 'source.tar.gz')), '下载的源码包删掉了');
});

test('PATH 里的 node 太旧、也没有 zmx：装私有 Node 与 zmx，启动器用私有 Node，不动 PATH 里那份', { skip: downloadSkip }, async () => {
  const oldNode = '#!/bin/sh\n[ "$1" = --version ] && { echo v20.11.0; exit 0; }\necho "这是 PATH 里的旧 node，不该被用来跑 Hare" >&2\nexit 1\n';
  const m = machine('oldnode', { node: oldNode });
  const r = await runAsync('/bin/sh', [INSTALL_SH], { env: { ...m.env, HARE_NODE_MIRROR: `${files.url}/node`, HARE_ZMX_MIRROR: `${files.url}/zmx` } });
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /PATH 里的 .*node 是 v20\.11\.0，低于 22\.18\.0：装一份私有的 Node 24\.22\.3/);
  assert.ok(files.requests.includes(`/node/v24.22.3/${NODE_TARBALL}`));
  assert.ok(files.requests.includes(`/zmx/${ZMX_TARBALL}`));
  const privateNode = path.join(m.prefix, 'node', `node-v24.22.3-${NODE_PLAT}`, 'bin', 'node');
  assert.equal(fs.readlinkSync(path.join(m.prefix, 'bin', 'node')), privateNode);
  assert.ok(!fs.lstatSync(path.join(m.prefix, 'bin', 'zmx')).isSymbolicLink(), 'zmx 是下载的那份');
  const status = await runAsync(path.join(m.prefix, 'bin', 'hare'), ['--daemon', 'status'], { env: m.env });
  assert.equal(status.code, 0, status.out);
  assert.match(status.out, /zmx: .*\/bin\/zmx 1\.0\.2/);
  const doc = JSON.parse((await runAsync(path.join(m.prefix, 'bin', 'hare'), ['doctor', '--json'], { env: m.env })).out) as { checks: Array<{ id: string; level: string; title: string }> };
  assert.match(doc.checks.find((c) => c.id === 'node.fixed')?.title || '', /v24\.22\.3/);
  assert.equal(doc.checks.find((c) => c.id === 'node.runtime')?.title.includes('v24.22.3'), true, 'doctor 本身跑在私有 Node 上');
  // 启动器把 <prefix>/bin 放在 PATH 最前面：经 hare 起的一切（daemon、它建的会话、hook、MCP）看到的 node 都是固定的那份
  assert.match(doc.checks.find((c) => c.id === 'node.path')?.title || '', new RegExp(`v24\\.22\\.3（${path.join(m.prefix, 'bin', 'node').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}）`));
});
