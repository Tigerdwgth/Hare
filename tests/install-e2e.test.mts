// tests/install-e2e.test.mts
// 从零装一台开发机、升级、升挂了回滚、自检全绿（docs/install.md 第 12 节）。全部是真组件：
//   - 真 install.sh（/bin/sh 跑），在临时 HOME 里从零安装；Hare 整包由 scripts/pack-release.mts 从这份检出现打，
//     经本地静态服务器下发（代替 GitHub Release，测试不上外网）；
//   - 真 relay（helpers/real-relay.js）+ 管理员经 HTTP 签发的真邀请码；install.sh 末尾的 `hare join` 起真 daemon；
//   - 会话建在私有 zmx socket 目录里（helpers/isolated-zmx.mts），daemon 只按 pid 文件里的 PID 停。
// 这台「机器」PATH 里的 node 够新、zmx 已装：走「用现成的」分支（私有 Node / zmx 的下载分支在 install-script.test.mts）。
//   1. 装好：启动器、current 链接、daemon 连上 relay 并报出这份包的提交号；状态 hook 用的是安装目录里固定的 Node；
//   2. 建一个会话；hare upgrade 到新包：daemon 换了进程、报新提交号，会话还活着、还能用。还留着一份用不上的托管单元（没有 systemd 的
//      容器、没有人登录桌面的 Mac），照样按 PID 停掉旧的、起新的；后面几步是服务管理能用、但没装托管的机器；
//   3. 升级到一个「起来但连不上 relay」的坏包：限定时间内没确认就自动回滚，旧版本重新连上，会话还活着；
//   4. 已是最新时不动；hare doctor 没有 ❌。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import { createDaemonRig, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { installIdleServiceManager } from './helpers/service-manager.mts';
import { INSTALL_SH, deriveRelease, packRelease, runAsync, serveDir } from './helpers/release-fixtures.mts';
import type { StaticServer } from './helpers/release-fixtures.mts';
import { serviceFilePath } from '../lib/service.js';

const MACHINE = 'gpubox1';
const skip = zmxSkipReason();
const zmxIso = (skip ? null : createIsolatedZmx('hie-')) as IsolatedZmx;
const B_COMMIT = 'b'.repeat(40);
const C_COMMIT = 'c'.repeat(40);
let rig: DaemonRig;
let files: StaticServer;
let bin: string;
let prefix: string;
let headCommit: string;

const launcher = (): string => path.join(prefix, 'bin', 'hare');
// 带上从托管进程继承来的环境变量：GitHub 的 runner 本身是 systemd 服务，测试进程带着 INVOCATION_ID；托管的 daemon 开出的
// 会话里也带着 XPC_SERVICE_NAME / INVOCATION_ID。`--daemon start` 曾凭它们判成「被托管拉起」留在前台，`hare join` 永远等不到它退出
const env = (): NodeJS.ProcessEnv => rig.env({
  PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, INVOCATION_ID: 'inherited-from-a-systemd-unit', XPC_SERVICE_NAME: 'com.example.parent',
});
const hare = (...args: string[]) => runAsync(launcher(), args, { env: env() });
const daemonInfo = () => (rig.relay.relay.machines.get(MACHINE) as { daemon?: { commit: string | null } } | undefined)?.daemon;
const pidFile = (): string => path.join(rig.hareHome, 'daemon.pid');
const daemonPid = (): number | null => (fs.existsSync(pidFile()) ? JSON.parse(fs.readFileSync(pidFile(), 'utf8')).pid : null);
const currentTarget = (): string => fs.readlinkSync(path.join(prefix, 'current'));
const unitFile = (): string => serviceFilePath()!.replace(os.homedir(), rig.home);

/** 浏览器打开会话、敲一行、等输出（daemon 换过进程后要重新打开终端）。 */
async function ask(sessionId: string, text: string, pattern: RegExp): Promise<string> {
  const at = rig.browser.msgs.length;
  rig.toRelay({ type: 'open_terminal', sessionId, cols: 100, rows: 30 });
  await until(() => rig.ptyText(sessionId, at).length > 0, `${sessionId} 的终端打开`);
  const typed = rig.browser.msgs.length;
  rig.toRelay({ type: 'terminal_input', sessionId, data: Buffer.from(`${text}\r`).toString('base64') });
  const m = await until(() => pattern.exec(rig.ptyText(sessionId, typed).replace(text, '')), `${sessionId}：${text} 的输出`);
  return m[1] as string;
}

before(async () => {
  if (skip) return;
  rig = await createDaemonRig({ machine: MACHINE, prefix: 'hie-data-', zmx: zmxIso, owned: ['keep'] });
  bin = path.join(rig.data, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.symlinkSync(zmxIso.real, path.join(bin, 'zmx'));
  // launchd 里的名字一个账号只有一份，换 HOME 也隔不开：装托管的那一步万一没跳过，也碰不到本机正在用的那个
  installIdleServiceManager(bin, false);
  fs.mkdirSync(path.join(rig.home, '.claude'));
  prefix = path.join(rig.home, '.local', 'share', 'hare');
  const releases = path.join(rig.data, 'releases');
  const a = await packRelease(path.join(releases, 'a'));
  headCommit = JSON.parse((await runAsync('tar', ['-xzOf', a, 'hare/BUILD.json'])).out).commit;
  await deriveRelease(a, path.join(releases, 'b'), B_COMMIT);
  // 坏版本：daemon 起得来，但永远不连 relay（「升级后没连上」最难发现的那种）
  await deriveRelease(a, path.join(releases, 'c'), C_COMMIT, { 'lib/daemon.js': (t) => t.replace('    wsClientDash.connect();\n', '    // 坏版本：不连 relay\n') });
  // 与 b 同一个版本的坏包
  await deriveRelease(a, path.join(releases, 'b-bad'), B_COMMIT, { 'lib/daemon.js': (t) => t.replace('    wsClientDash.connect();\n', '    // 坏包：不连 relay\n') });
  files = await serveDir(releases);
});

after(async () => {
  if (skip) return;
  try {
    const pid = daemonPid();
    if (pid) { try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ } }
    await files?.close();
    await rig?.close();
  } finally {
    zmxIso.kill();
  }
});

test('从零安装并加入 relay：启动器、current、daemon 连上并报出这份包的提交号；hook 用固定的 Node', { skip }, async () => {
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  const { code } = (await rig.relay.request('POST', '/api/machines/invite', { token: login.body.token, body: { machineId: MACHINE } })).body;
  const r = await runAsync('/bin/sh', [INSTALL_SH, '--server', `http://127.0.0.1:${rig.relay.port}`, '--code', code, '--no-service'],
    { env: { ...env(), HARE_BUNDLE_URL: `${files.url}/a/hare.tar.gz` } });
  assert.equal(r.code, 0, r.out);
  assert.ok(!r.out.includes(code), '邀请码不出现在安装脚本的输出里');
  assert.match(r.out, /用 PATH 里的 .*node（v\d+/);
  assert.match(r.out, /sha256 核对通过/);
  assert.match(r.out, /✅ 这台机器已经接上 Dashboard/);
  assert.equal(fs.readlinkSync(path.join(rig.home, '.local', 'bin', 'hare')), launcher());
  assert.equal(currentTarget(), path.join('versions', `4.3.0-${headCommit.slice(0, 12)}`.replace(/^4\.3\.0/, JSON.parse(fs.readFileSync(path.join(prefix, 'current', 'package.json'), 'utf8')).version)));
  await until(() => daemonInfo()?.commit === headCommit, 'daemon 报出这份包的提交号');
  const settings = fs.readFileSync(path.join(rig.home, '.claude', 'settings.json'), 'utf8');
  assert.ok(settings.includes(JSON.stringify(`"${path.join(prefix, 'bin', 'node')}" "${path.join(prefix, 'current', 'hooks', 'status.js')}"`).slice(1, -1)),
    'hook 命令是「安装目录里固定的 node + current/ 下的 status.js」，升级换 current 后不用重写');

  // 同一条命令再跑一次：各步识别出已经做过
  const again = await runAsync('/bin/sh', [INSTALL_SH, '--server', `http://127.0.0.1:${rig.relay.port}`, '--code', code, '--no-service'], { env: env() });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /已装 .*跳过；升级用 hare upgrade/);
  assert.match(again.out, /已经加入 .*令牌照旧（邀请码已被使用）/);
});

test('升级到新版本：daemon 换了进程、报新提交号；升级前建的会话还活着、还能用', { skip }, async () => {
  rig.toRelay({ type: 'open_terminal', create: true, sessionId: 'keep', cols: 100, rows: 30, command: ['/bin/sh'], cwd: rig.data });
  await until(() => rig.sessionOf('keep'), '新会话进列表');
  assert.equal(await ask('keep', 'echo "v[$((6*7))]"', /v\[(\d+)\]/), '42');
  const before = daemonPid();

  const unit = unitFile();
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  fs.writeFileSync(unit, '[Service]\nExecStart=/bin/false\n');
  const r = await hare('upgrade', '--bundle-url', `${files.url}/b/hare.tar.gz`, '--timeout', '30');
  // 往后是另一种机器：服务管理能用，但没有装托管
  fs.rmSync(unit);
  installIdleServiceManager(bin, true);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /✅ 升级完成/);
  assert.equal(currentTarget(), path.join('versions', `${path.basename(currentTarget()).split('-')[0]}-${B_COMMIT.slice(0, 12)}`));
  assert.equal(daemonInfo()?.commit, B_COMMIT);
  assert.notEqual(daemonPid(), before, 'daemon 换了进程');
  assert.ok(zmxIso.names().includes('cc-keep'), '会话的 zmx 守护进程还在');
  await until(() => rig.sessionOf('keep'), '新 daemon 照样列出这个会话');
  assert.equal(await ask('keep', 'echo "w[$((40+2))]"', /w\[(\d+)\]/), '42', '经新 daemon 照样能附着、输入');
  // 只留当前与上一个版本
  assert.equal(fs.readdirSync(path.join(prefix, 'versions')).length, 2);
});

test('升级到起来却连不上 relay 的坏包：限定时间内没确认就回滚，旧版本重新连上，会话还活着', { skip }, async () => {
  const r = await hare('upgrade', '--bundle-url', `${files.url}/c/hare.tar.gz`, '--timeout', '8');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /秒内没确认新版本连上/);
  assert.match(r.out, /已回滚，旧版本 .*重新连上了/);
  assert.ok(currentTarget().endsWith(B_COMMIT.slice(0, 12)));
  assert.equal(daemonInfo()?.commit, B_COMMIT);
  assert.ok(!fs.readdirSync(path.join(prefix, 'versions')).some((n) => n.endsWith(C_COMMIT.slice(0, 12))), '坏版本的目录删掉了');
  assert.ok(zmxIso.names().includes('cc-keep'));
  assert.equal(await ask('keep', 'echo "x[$((50-8))]"', /x\[(\d+)\]/), '42');
});

test('--force 重装同一版：损坏的文件（含 daemon.js 本身）换成包里的，daemon 换了进程；再跑安装脚本不切回坏的那份；重装的包连不上时回到原目录', { skip }, async () => {
  // 损坏的是 daemon.js 时，upgrade 自己也不能加载它，还要能停掉在跑的 daemon
  const damaged = ['hooks/status.js', 'lib/daemon.js'].map((f) => path.join(prefix, 'current', f));
  const read = () => damaged.map((f) => fs.readFileSync(f, 'utf8'));
  const good = read();
  for (const f of damaged) fs.writeFileSync(f, '}{');
  const before = daemonPid();
  const r = await hare('upgrade', '--force', '--bundle-url', `${files.url}/b/hare.tar.gz`, '--timeout', '30');
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /✅ 升级完成/);
  assert.deepEqual(read(), good);
  assert.notEqual(daemonPid(), before);
  assert.equal(daemonInfo()?.commit, B_COMMIT);
  assert.equal(fs.readdirSync(path.join(prefix, 'versions')).length, 2);

  const reinstalled = currentTarget();
  const again = await runAsync('/bin/sh', [INSTALL_SH, '--no-service'], { env: { ...env(), HARE_BUNDLE_URL: `${files.url}/b/hare.tar.gz` } });
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /当前就是 .*不用换/);
  assert.equal(currentTarget(), reinstalled, '没有切回换下来的那份');
  assert.deepEqual(read(), good);
  assert.ok(!fs.readdirSync(path.join(prefix, 'versions')).some((n) => n.startsWith('.incoming-')));

  const bad = await hare('upgrade', '--force', '--bundle-url', `${files.url}/b-bad/hare.tar.gz`, '--timeout', '8');
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /已回滚，旧版本 .*重新连上了/);
  assert.equal(currentTarget(), reinstalled);
  assert.deepEqual(fs.readdirSync(path.join(prefix, 'versions')), [path.basename(reinstalled)], '重装失败的那一份删掉了');
  assert.ok(zmxIso.names().includes('cc-keep'));
});

test('已是最新时不动；hare doctor 没有 ❌', { skip }, async () => {
  const pid = daemonPid();
  const same = await hare('upgrade', '--bundle-url', `${files.url}/b/hare.tar.gz`);
  assert.equal(same.code, 0, same.out);
  assert.match(same.out, /已经是 .*不用升级/);
  assert.equal(daemonPid(), pid);

  const doc = await hare('doctor', '--json');
  const result = JSON.parse(doc.out) as { ok: boolean; checks: Array<{ id: string; level: string; title: string }> };
  assert.deepEqual(result.checks.filter((c) => c.level === 'fail').map((c) => `${c.id}: ${c.title}`), []);
  assert.equal(doc.code, 0);
  assert.equal(result.checks.find((c) => c.id === 'node.fixed')?.level, 'ok');
  assert.equal(result.checks.find((c) => c.id === 'relay.online')?.level, 'ok');
  assert.equal(result.checks.find((c) => c.id === 'hooks.Claude Code')?.level, 'ok');
});
