// tests/setup.test.mts
// 一步到位的 `hare join` / `hare setup`（lib/setup.mts，docs/install.md 第 6 节）。全是真组件：本进程里的真 relay（helpers/real-relay.js）、
// 管理员经 HTTP 签发的真邀请码、真 CLI 子进程、真 daemon（由流水自己以后台方式起）、私有 zmx socket 目录；
// 托管那一步用 PATH 最前面的 launchctl / systemctl 替身（只记录参数，会真的起进程的那种见 join-commands.test.mts），不碰本机真实的
// launchd / systemd：launchd 的服务名一个账号一份，换了 HOME 也会动到这台电脑上真的那个。
//   1. join：后端自检 → 加入 → 起 daemon → 状态 hook → MCP → relay 上看到本机在线；
//   2. 重跑：setup 与带同一个（已用过的）邀请码的 join 都识别出做过的步骤，不重启 daemon、不重复装 hook；不指名的新码不会被用掉；
//   3. 换令牌：给这台机器签的码换一把新的，旧的当场失效，daemon 用新的重新连上；给别的机器签的码不换；
//   4. 托管：先停掉手动起的 daemon 再装单元（否则托管拉起的那个判「已在运行」被反复重启）；再跑一次时单元一样、服务在跑就跳过，
//      换过令牌就重启；单元文件在、服务却没在跑的，按没有托管办；
//   5. 找不到 zmx：停在后端自检，不写托管单元，也不用掉邀请码。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import { CLI, createDaemonRig, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { processLooksLikeDaemon } from '../lib/daemon-pid.mts';

const require = createRequire(import.meta.url);
const MACHINE = 'setupbox';
const skip = zmxSkipReason();
const zmxIso = (skip ? null : createIsolatedZmx('hst-')) as IsolatedZmx;
let rig: DaemonRig;
let bin: string;
let code: string;

const pathEnv = (withZmx = true): string => `${withZmx ? `${bin}:` : `${path.join(bin, '..', 'bin-nozmx')}:`}/usr/bin:/bin:/usr/sbin:/sbin`;

/** 异步跑 CLI（relay 在本进程里，同步等子进程会堵住它）。home：换一个 HARE_HOME，当另一台还没加入的机器。 */
async function cli(args: string[], { withZmx = true, home }: { withZmx?: boolean; home?: string } = {}): Promise<{ code: number; out: string }> {
  const env = rig.env({ PATH: pathEnv(withZmx), ...(home ? { HARE_HOME: home } : {}) });
  const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const exit = await new Promise<number>((resolve) => { child.on('close', (c) => resolve(c ?? -1)); });
  return { code: exit, out };
}

const server = (): string => `http://127.0.0.1:${rig.relay.port}`;
const pidFile = (): string => path.join(rig.hareHome, 'daemon.pid');
const token = (): string => JSON.parse(fs.readFileSync(path.join(rig.hareHome, 'config.json'), 'utf8')).centralServer.machineToken;

/** 管理员签一个邀请码；给了名字就只能换成那台机器的令牌。 */
async function issue(machineId?: string): Promise<string> {
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  return (await rig.relay.request('POST', '/api/machines/invite', { token: login.body.token, body: { machineId } })).body.code;
}
/** relay 认不认这把令牌。 */
const accepted = async (machineToken: string): Promise<boolean> =>
  (await fetch(`${server()}/api/machines/self`, { headers: { 'x-machine-token': machineToken, 'x-machine-id': MACHINE } })).status === 200;
const pending = (): number => require('../packages/server/machine-tokens.js').listPendingInvites().length;
const daemonPid = (): number | null => (fs.existsSync(pidFile()) ? JSON.parse(fs.readFileSync(pidFile(), 'utf8')).pid : null);
/** 容器里没有人收走的僵尸进程不算 */
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return processLooksLikeDaemon(pid); } catch { return false; } };
/** launchctl / systemctl 的替身：记下参数；服务在不在跑看 svc-running 这个文件。 */
function serviceShim(name: string): string {
  const [log, running] = ['svc-calls.log', 'svc-running'].map((f) => path.join(rig.data, f));
  return `#!/bin/sh
echo "${name} $*" >> "${log}"
case "$*" in
  *is-active*) [ -f "${running}" ] && { echo active; exit 0; }; echo inactive; exit 3;;
  "print gui/"*/*) [ -f "${running}" ] && { echo "state = running"; exit 0; }; exit 113;;
  bootout*) rm -f "${running}";;
  bootstrap*|*restart*) : > "${running}";;
esac
exit 0
`;
}
const svcCalls = (): string[] => (fs.existsSync(path.join(rig.data, 'svc-calls.log')) ? fs.readFileSync(path.join(rig.data, 'svc-calls.log'), 'utf8').trim().split('\n') : []);

before(async () => {
  if (skip) return;
  rig = await createDaemonRig({ machine: 'placeholder', prefix: 'hst-data-', zmx: zmxIso, owned: [] });
  bin = path.join(rig.data, 'bin');
  const noZmx = path.join(rig.data, 'bin-nozmx');
  fs.mkdirSync(bin);
  fs.mkdirSync(noZmx);
  for (const dir of [bin, noZmx]) {
    fs.symlinkSync(process.execPath, path.join(dir, 'node'));
    for (const name of ['launchctl', 'systemctl']) fs.writeFileSync(path.join(dir, name), serviceShim(name), { mode: 0o755 });
  }
  fs.symlinkSync(zmxIso.real, path.join(bin, 'zmx'));
  fs.mkdirSync(path.join(rig.home, '.claude'));   // 这台「机器」用过 Claude Code（PATH 里没有 claude 命令：MCP 一步记为 skipped）
  code = await issue(MACHINE);
});

after(async () => {
  if (skip) return;
  try {
    // 流水以后台方式起的 daemon：按本测试 HARE_HOME 里的 pid 文件停（只会是自己起的那个）
    const pid = daemonPid();
    if (pid && alive(pid)) process.kill(pid, 'SIGTERM');
    await rig?.close();
  } finally {
    zmxIso.kill();
  }
});

test('join：一条命令加入、起 daemon、装 hook，relay 上看到本机在线', { skip }, async () => {
  const r = await cli(['join', '--server', server(), '--code', code, '--no-service']);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual([...r.out.matchAll(/^\[\d\/\d\] (.+) …$/gm)].map((m) => m[1]), ['终端后端', '加入 relay', '托管', '状态 hook', 'MCP 工具', '确认连上']);
  assert.match(r.out, new RegExp(`${MACHINE} → ws://127\\.0\\.0\\.1:${rig.relay.port}/ws`));
  assert.match(r.out, /Claude Code 新增 10 条/);
  assert.match(r.out, /看得到这台机器在线/);
  assert.ok(rig.relay.relay.machines.has(MACHINE));
  const settings = JSON.parse(fs.readFileSync(path.join(rig.home, '.claude', 'settings.json'), 'utf8'));
  assert.ok(settings.hooks.SessionStart[0].hooks[0].command.includes(path.join(path.dirname(CLI), '..', 'hooks', 'status.js')));
});

test('重跑：setup 与带用过的邀请码的 join 都跳过做过的步骤；不指名的新码不会被用掉', { skip }, async () => {
  const pid = daemonPid(), before = token();
  const again = await cli(['setup', '--no-service']);
  assert.equal(again.code, 0, again.out);
  assert.doesNotMatch(again.out, /加入 relay/);
  assert.match(again.out, /daemon 已经在跑/);
  assert.match(again.out, /Claude Code 新增 0 条/);
  const rejoin = await cli(['join', '--server', server(), '--code', code, '--no-service']);
  assert.equal(rejoin.code, 0, rejoin.out);
  assert.match(rejoin.out, /已经加入 .*（setupbox），令牌照旧（邀请码已被使用）/);
  const unnamed = await cli(['join', '--server', server(), '--code', await issue(), '--machine-id', 'other-name', '--no-service']);
  assert.equal(unnamed.code, 0, unnamed.out);
  assert.match(unnamed.out, /已经加入 .*（setupbox），邀请码没有用掉/);
  assert.equal(pending(), 1);
  assert.equal(daemonPid(), pid, 'daemon 没被重启');
  assert.equal(token(), before);
});

test('换令牌：在已经加入的机器上用给它签的码，旧令牌当场失效，daemon 用新的重新连上', { skip }, async () => {
  const pid = daemonPid() as number, old = token();
  assert.ok(await accepted(old));
  const r = await cli(['join', '--server', server(), '--code', await issue(MACHINE), '--no-service']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`停掉了还在用旧配置的 daemon（PID ${pid}，会话不受影响）`));
  assert.match(r.out, /看得到这台机器在线/);
  assert.notEqual(token(), old);
  assert.equal(await accepted(old), false);
  assert.ok(await accepted(token()));
  assert.ok(!alive(pid));
  assert.notEqual(daemonPid(), pid);
});

test('给别的机器签的码：不换，那台机器不受影响，码也没有用掉', { skip }, async () => {
  const pid = daemonPid(), before = token(), waiting = pending();
  const r = await cli(['join', '--server', server(), '--code', await issue('workbox'), '--no-service']);
  assert.equal(r.code, 1);
  assert.match(r.out, /这个邀请码是给 workbox 的，这台电脑已经以 setupbox 加入，什么都没有改/);
  assert.doesNotMatch(r.out, /重新签发|重跑这条命令/);
  assert.equal(pending(), waiting + 1);
  assert.equal(token(), before);
  assert.equal(daemonPid(), pid);
});

test('还没加入的机器加入失败：只有码不能用了才叫人换码', { skip }, async () => {
  const join = (address: string, inviteCode: string, name: string) =>
    cli(['join', '--server', address, '--code', inviteCode, '--machine-id', name], { home: path.join(rig.data, 'second') });
  const taken = await join(server(), await issue(), MACHINE);
  assert.equal(taken.code, 1);
  assert.match(taken.out, /名字 setupbox 已登记，邀请码没有用掉.*加上 --machine-id 和另一个名字再跑一次/);
  assert.doesNotMatch(taken.out, /重新签发/);
  const unreachable = await join('http://127.0.0.1:1', code, 'laptop-a');
  assert.equal(unreachable.code, 1);
  assert.match(unreachable.out, /连不上 http:\/\/127\.0\.0\.1:1[\s\S]*改好后重跑这条命令/);
  assert.doesNotMatch(unreachable.out, /重新签发|没有用掉/);
  const used = await join(server(), code, 'laptop-a');
  assert.equal(used.code, 1);
  assert.match(used.out, /邀请码已被使用[\s\S]*重新签发邀请码/);
});

test('托管：先停掉手动起的 daemon 再装单元；再跑一次时单元一样、服务在跑就跳过；换过令牌就重启', { skip }, async () => {
  const manual = daemonPid() as number;
  assert.ok(manual && alive(manual));
  const r = await cli(['setup', '--wait', '0']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`先停掉了手动起的 daemon（PID ${manual}，会话不受影响）`));
  await until(() => !alive(manual), '手动起的 daemon 退出');
  const svc = require('../lib/service.js');
  const platform = svc.detectPlatform();
  const file = platform === 'launchd' ? path.join(rig.home, 'Library', 'LaunchAgents', `${svc.LAUNCHD_LABEL}.plist`) : path.join(rig.home, '.config', 'systemd', 'user', svc.SYSTEMD_UNIT);
  const unit = fs.readFileSync(file, 'utf8');
  assert.ok(unit.includes(rig.hareHome), '单元里写了 HARE_HOME');
  assert.ok(unit.includes(bin), '单元里的 PATH 是装的时候的 PATH（zmx 在里面）');
  if (platform === 'systemd-user') {
    assert.match(unit, /^KillMode=process$/m);
    assert.deepEqual(svcCalls().filter((c) => !c.startsWith('systemctl --user show')), ['systemctl --user daemon-reload', 'systemctl --user enable hare-daemon.service', 'systemctl --user restart hare-daemon.service']);
  } else {
    assert.ok(svcCalls().some((c) => c.startsWith('launchctl bootstrap gui/')));
  }

  fs.rmSync(path.join(rig.data, 'svc-calls.log'));
  // 托管拉起的那个 daemon：替身不会真的起进程，这里照单元里的命令起
  const started = await cli(['--daemon', 'start']);
  assert.equal(started.code, 0, started.out);
  await until(() => daemonPid(), 'daemon 起来');
  const again = await cli(['setup', '--wait', '0']);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /已是最新、服务在运行/);
  assert.ok(!svcCalls().some((c) => /restart|bootstrap/.test(c)), '没有重装、没有重启');

  // --join-only 只换令牌；它让人接着跑的 hare setup 要让 daemon 用上新的
  const only = await cli(['join', '--join-only', '--server', server(), '--code', await issue(MACHINE)]);
  assert.equal(only.code, 0, only.out);
  assert.ok(!svcCalls().some((c) => /restart|bootstrap/.test(c)));
  const after = await cli(['setup', '--wait', '0']);
  assert.equal(after.code, 0, after.out);
  assert.ok(svcCalls().some((c) => /restart|bootstrap/.test(c)), after.out);
});

test('--no-service 但装着托管：停掉用旧配置的 daemon，由托管拉起，不另起一个', { skip }, async () => {
  const pid = daemonPid() as number;
  assert.ok(alive(pid));
  const r = await cli(['setup', '--no-service', '--wait', '0']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, new RegExp(`停掉了还在用旧配置的 daemon（PID ${pid}，会话不受影响）；托管会重新拉起它`));
  assert.ok(!alive(pid));
  assert.equal(daemonPid(), null);
});

test('单元文件在、服务却没在跑：--no-service 自己起、换了令牌自己重启；装托管时先停掉手动起的', { skip }, async () => {
  fs.rmSync(path.join(rig.data, 'svc-running'));
  const started = await cli(['setup', '--no-service']);
  assert.equal(started.code, 0, started.out);
  const first = daemonPid() as number;
  assert.ok(alive(first));
  const rotated = await cli(['join', '--server', server(), '--code', await issue(MACHINE), '--no-service']);
  assert.equal(rotated.code, 0, rotated.out);
  assert.match(rotated.out, new RegExp(`停掉了还在用旧配置的 daemon（PID ${first}，会话不受影响）`));
  assert.match(rotated.out, /看得到这台机器在线/);
  const manual = daemonPid() as number;
  assert.ok(manual !== first && alive(manual));
  const managed = await cli(['setup', '--wait', '0']);
  assert.equal(managed.code, 0, managed.out);
  assert.match(managed.out, new RegExp(`先停掉了手动起的 daemon（PID ${manual}，会话不受影响）`));
  await until(() => !alive(manual), '手动起的 daemon 退出');
});

test('找不到 zmx：停在后端自检，不写新的托管单元，也不用掉邀请码', { skip }, async () => {
  const svc = require('../lib/service.js');
  const file = svc.detectPlatform() === 'launchd' ? path.join(rig.home, 'Library', 'LaunchAgents', `${svc.LAUNCHD_LABEL}.plist`) : path.join(rig.home, '.config', 'systemd', 'user', svc.SYSTEMD_UNIT);
  fs.rmSync(file);
  const r = await cli(['setup', '--wait', '0'], { withZmx: false });
  assert.equal(r.code, 1);
  assert.match(r.out, /❌ .*找不到 zmx/);
  assert.match(r.out, /装 zmx/);
  assert.ok(!fs.existsSync(file));

  const waiting = pending(), before = token();
  const join = await cli(['join', '--server', server(), '--code', await issue(MACHINE)], { withZmx: false });
  assert.equal(join.code, 1);
  assert.match(join.out, /找不到 zmx[\s\S]*重跑这条命令（邀请码没有用掉）/);
  assert.equal(pending(), waiting + 1);
  assert.equal(token(), before);
  assert.ok(!fs.existsSync(file));
});
