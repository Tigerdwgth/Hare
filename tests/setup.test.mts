// tests/setup.test.mts
// 一步到位的 `hare join` / `hare setup`（lib/setup.mts，docs/install.md 第 6 节）。全是真组件：本进程里的真 relay（helpers/real-relay.js）、
// 管理员经 HTTP 签发的真邀请码、真 CLI 子进程、真 daemon（由流水自己以后台方式起）、私有 zmx socket 目录；
// 托管那一步用 PATH 最前面的 launchctl / systemctl 替身（只记录参数），不碰本机真实的 launchd / systemd。
//   1. join：加入 → 后端自检 → 起 daemon → 状态 hook → MCP → relay 上看到本机在线；
//   2. 重跑：setup 与带同一个（已用过的）邀请码的 join 都识别出做过的步骤，不再用掉邀请码、不重复装 hook；
//   3. 托管：先停掉手动起的 daemon 再装单元（否则托管拉起的那个判「已在运行」被反复重启）；再跑一次时单元一样、服务在跑就跳过；
//   4. 托管单元的 PATH 里找不到 zmx：停在后端自检，不写托管单元。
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

const require = createRequire(import.meta.url);
const MACHINE = 'setupbox';
const skip = zmxSkipReason();
const zmxIso = (skip ? null : createIsolatedZmx('hst-')) as IsolatedZmx;
let rig: DaemonRig;
let bin: string;
let code: string;

const pathEnv = (withZmx = true): string => `${withZmx ? `${bin}:` : `${path.join(bin, '..', 'bin-nozmx')}:`}/usr/bin:/bin:/usr/sbin:/sbin`;

/** 异步跑 CLI（relay 在本进程里，同步等子进程会堵住它）。 */
async function cli(args: string[], { withZmx = true }: { withZmx?: boolean } = {}): Promise<{ code: number; out: string }> {
  const child = spawn(process.execPath, [CLI, ...args], { env: rig.env({ PATH: pathEnv(withZmx) }), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const exit = await new Promise<number>((resolve) => { child.on('close', (c) => resolve(c ?? -1)); });
  return { code: exit, out };
}

const server = (): string => `http://127.0.0.1:${rig.relay.port}`;
const pidFile = (): string => path.join(rig.hareHome, 'daemon.pid');
const daemonPid = (): number | null => (fs.existsSync(pidFile()) ? JSON.parse(fs.readFileSync(pidFile(), 'utf8')).pid : null);
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const svcCalls = (): string[] => (fs.existsSync(path.join(rig.data, 'svc-calls.log')) ? fs.readFileSync(path.join(rig.data, 'svc-calls.log'), 'utf8').trim().split('\n') : []);

before(async () => {
  if (skip) return;
  rig = await createDaemonRig({ machine: 'placeholder', prefix: 'hst-data-', zmx: zmxIso, tmux: null, owned: [] });
  bin = path.join(rig.data, 'bin');
  const noZmx = path.join(rig.data, 'bin-nozmx');
  fs.mkdirSync(bin);
  fs.mkdirSync(noZmx);
  for (const dir of [bin, noZmx]) fs.symlinkSync(process.execPath, path.join(dir, 'node'));
  fs.symlinkSync(zmxIso.real, path.join(bin, 'zmx'));
  fs.mkdirSync(path.join(rig.home, '.claude'));   // 这台「机器」用过 Claude Code（PATH 里没有 claude 命令：MCP 一步记为 skipped）
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  const invite = await rig.relay.request('POST', '/api/machines/invite', { token: login.body.token, body: { machineId: MACHINE } });
  code = invite.body.code;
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
  for (const step of ['加入 relay', '终端后端', '托管', '状态 hook', 'MCP 工具', '确认连上']) assert.match(r.out, new RegExp(`\\] ${step} …`));
  assert.match(r.out, new RegExp(`${MACHINE} → ws://127\\.0\\.0\\.1:${rig.relay.port}/ws`));
  assert.match(r.out, /Claude Code 新增 9 条/);
  assert.match(r.out, /看得到这台机器在线/);
  assert.ok(rig.relay.relay.machines.has(MACHINE));
  const settings = JSON.parse(fs.readFileSync(path.join(rig.home, '.claude', 'settings.json'), 'utf8'));
  assert.ok(JSON.stringify(settings).includes(path.join(path.dirname(CLI), '..', 'hooks', 'status.js').replace(/\/bin\/\.\./, '')));
});

test('重跑：setup 与带用过的邀请码的 join 都跳过做过的步骤，不再用掉邀请码', { skip }, async () => {
  const pid = daemonPid();
  const again = await cli(['setup', '--no-service']);
  assert.equal(again.code, 0, again.out);
  assert.doesNotMatch(again.out, /加入 relay/);
  assert.match(again.out, /daemon 已经在跑/);
  assert.match(again.out, /Claude Code 新增 0 条/);
  const rejoin = await cli(['join', '--server', server(), '--code', code, '--no-service']);
  assert.equal(rejoin.code, 0, rejoin.out);
  assert.match(rejoin.out, /已经加入 .*（setupbox），邀请码没有用掉/);
  assert.equal(daemonPid(), pid, 'daemon 没被重启');
});

test('托管：先停掉手动起的 daemon 再装单元；再跑一次时单元一样、服务在跑就跳过', { skip }, async () => {
  const manual = daemonPid() as number;
  assert.ok(manual && alive(manual));
  const log = path.join(rig.data, 'svc-calls.log');
  const running = path.join(rig.data, 'svc-running');
  const shim = (name: string): string => `#!/bin/sh\necho "${name} $*" >> "${log}"\ncase "$*" in\n  *is-active*) [ -f "${running}" ] && { echo active; exit 0; }; echo inactive; exit 3;;\n  print*) [ -f "${running}" ] && { echo "state = running"; exit 0; }; exit 113;;\nesac\nexit 0\n`;
  fs.writeFileSync(path.join(bin, 'systemctl'), shim('systemctl'), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'launchctl'), shim('launchctl'), { mode: 0o755 });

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
    assert.deepEqual(svcCalls().filter((c) => !c.includes('show-environment')), ['systemctl --user daemon-reload', 'systemctl --user enable hare-daemon.service', 'systemctl --user restart hare-daemon.service']);
  } else {
    assert.ok(svcCalls().some((c) => c.startsWith('launchctl bootstrap gui/')));
  }

  fs.writeFileSync(running, '');
  fs.rmSync(log);
  const again = await cli(['setup', '--wait', '0']);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /已是最新、服务在运行/);
  assert.ok(!svcCalls().some((c) => /restart|bootstrap/.test(c)), '没有重装、没有重启');
});

test('托管单元的 PATH 里找不到 zmx：停在后端自检，不写新的托管单元', { skip }, async () => {
  const svc = require('../lib/service.js');
  const file = svc.detectPlatform() === 'launchd' ? path.join(rig.home, 'Library', 'LaunchAgents', `${svc.LAUNCHD_LABEL}.plist`) : path.join(rig.home, '.config', 'systemd', 'user', svc.SYSTEMD_UNIT);
  fs.rmSync(file);
  const r = await cli(['setup', '--wait', '0'], { withZmx: false });
  assert.equal(r.code, 1);
  assert.match(r.out, /❌ .*找不到 zmx/);
  assert.match(r.out, /二选一/);
  assert.ok(!fs.existsSync(file));
});
