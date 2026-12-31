// tests/doctor.test.mts
// `hare doctor`（docs/install.md 第 5 节）：真 relay + 真 daemon 子进程（helpers/daemon-rig.mts）+ 私有 zmx socket 目录，
// doctor 本身也是真 CLI 子进程（`bin/cli.js doctor --json`）。托管单元写在临时 HOME 里，launchctl / systemctl 是 PATH 最前面的
// 记录参数的替身（tests/service.test.js 同一套写法），不碰本机真实的 launchd / systemd。
//   1. 装好、连上：没有 ❌，relay 看得到本机在线、上报的版本就是这份代码；
//   2. 托管单元坏了：指向不存在的 node、systemd 单元缺 KillMode=process、服务没在跑 —— 逐项报出来、带修法；
//   3. 令牌被撤销：报「不认这台机器的令牌」并给出重新签发的命令；relay 连不上时报连不上；
//   4. daemon 没在跑时退出码 1；
//   5. 配置文件写坏了：说清是哪个文件，其余检查照做。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import { CLI, createDaemonRig } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const MACHINE = 'doctorbox';
const skip = zmxSkipReason();
const zmxIso = (skip ? null : createIsolatedZmx('hdr-')) as IsolatedZmx;
let rig: DaemonRig;
let bin: string;

interface Check { id: string; level: 'ok' | 'warn' | 'fail'; title: string; fix?: string }
interface Result { ok: boolean; checks: Check[] }

/** 这台「机器」的 PATH：私有 bin（node、zmx、托管命令的替身）+ 系统目录。没有 claude / codex / opencode。 */
const pathEnv = (): string => `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`;

/** 异步起 doctor：relay 就在本测试进程里，同步等子进程会把 relay 的事件循环堵死（LESSONS_LEARNED「慢调用一律异步」）。 */
async function doctor(extra: Record<string, string | undefined> = {}): Promise<{ code: number; result: Result }> {
  const child = spawn(process.execPath, [CLI, 'doctor', '--json'], { env: rig.env({ PATH: pathEnv(), ...extra }), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  const code = await new Promise<number>((resolve) => { child.on('close', (c) => resolve(c ?? -1)); });
  assert.ok(out, `doctor 没有输出：${err}`);
  return { code, result: JSON.parse(out) as Result };
}

const byId = (result: Result, id: string): Check => {
  const c = result.checks.find((x) => x.id === id);
  assert.ok(c, `没有 ${id} 这一项：${result.checks.map((x) => x.id).join(', ')}`);
  return c;
};
const fails = (result: Result): string[] => result.checks.filter((c) => c.level === 'fail').map((c) => `${c.id}: ${c.title}`);

/** 托管命令的替身：记录参数；`print` / `is-active` 回答「在运行」。 */
function writeServiceShims(running: boolean): void {
  const log = path.join(rig.data, 'svc-calls.log');
  const launchctl = `#!/bin/sh\necho "launchctl $*" >> "${log}"\ncase "$*" in "print gui/"*/*) ${running ? 'echo "state = running"' : 'exit 113'};; esac\nexit 0\n`;
  const systemctl = `#!/bin/sh\necho "systemctl $*" >> "${log}"\ncase "$*" in *is-active*) ${running ? 'echo active; exit 0' : 'echo inactive; exit 3'};; esac\nexit 0\n`;
  fs.writeFileSync(path.join(bin, 'launchctl'), launchctl, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemctl'), systemctl, { mode: 0o755 });
}

/** 在临时 HOME 里写一份托管单元（与 hare service install 同一份生成代码），可以改坏。 */
function writeUnit(mutate: (text: string) => string = (t) => t): string {
  const svc = require('../lib/service.js');
  const platform = svc.detectPlatform();
  const file = platform === 'launchd'
    ? path.join(rig.home, 'Library', 'LaunchAgents', `${svc.LAUNCHD_LABEL}.plist`)
    : path.join(rig.home, '.config', 'systemd', 'user', svc.SYSTEMD_UNIT);
  const env = { PATH: pathEnv(), LANG: 'en_US.UTF-8' };
  const text = platform === 'launchd'
    ? svc.buildLaunchdPlist({ node: process.execPath, cli: CLI, home: rig.hareHome, log: path.join(rig.hareHome, 'daemon.log'), env })
    : svc.buildSystemdUserUnit({ node: process.execPath, cli: CLI, home: rig.hareHome, env });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, mutate(text));
  return platform;
}

before(async () => {
  if (skip) return;
  rig = await createDaemonRig({ machine: MACHINE, prefix: 'hdr-data-', zmx: zmxIso, owned: [] });
  bin = path.join(rig.data, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.symlinkSync(zmxIso.real, path.join(bin, 'zmx'));
  rig.writeConfig();
  await rig.startDaemon({ PATH: pathEnv() });
});

after(async () => {
  if (skip) return;
  try { await rig?.close(); } finally { zmxIso.kill(); }
});

test('装好、连上：没有 ❌；relay 看得到本机在线，上报的版本就是这份代码', { skip }, async () => {
  writeServiceShims(true);
  writeUnit();
  const { code, result } = await doctor();
  assert.deepEqual(fails(result), []);
  assert.equal(code, 0);
  assert.equal(result.ok, true);
  const { buildInfo, describe } = require('../lib/version-info.mts');
  assert.match(byId(result, 'relay.online').title, new RegExp(`看得到这台机器在线.*daemon ${describe(buildInfo()).replace(/[()（）]/g, '.')}`));
  assert.equal(byId(result, 'node-pty').level, 'ok');
  assert.equal(byId(result, 'backend').level, 'ok');
  assert.equal(byId(result, 'service.running').level, 'ok');
  assert.ok(!result.checks.some((c) => c.id === 'service.processtype' || c.id === 'service.killmode'), '刚生成的单元不缺项');
  // PATH 里没有任何 agent：不报 agent 接入
  assert.ok(!result.checks.some((c) => c.id.startsWith('hooks.') || c.id.startsWith('mcp.')));
});

test('配置文件不是合法 JSON：报出是哪个文件、坏在哪，不依赖配置的检查照常做', { skip }, async () => {
  const file = path.join(rig.hareHome, 'config.json');
  const good = fs.readFileSync(file, 'utf8');
  try {
    for (const [text, what] of [[good.replace(/}$/, ',}'), /不是合法的 JSON/], ['[]', /不是一个 JSON 对象/], ['"x"', /不是一个 JSON 对象/], ['null', /不是一个 JSON 对象/]] as const) {
      fs.writeFileSync(file, text);
      // 用户的 shell 里没有这几个测试变量；带着它们，zmx 的 socket 目录不从配置里读，看不到配置坏了的后果
      const { code, result } = await doctor({ HARE_ZMX_DIR: undefined, HARE_ZMX_GUARD: undefined, NODE_TEST_CONTEXT: undefined });
      assert.equal(code, 1);
      const config = byId(result, 'config');
      assert.equal(config.level, 'fail');
      assert.match(config.title, what);
      assert.ok(config.title.includes(file));
      assert.ok(!result.checks.some((c) => c.id === 'backend' || c.id === 'relay'), '要读配置的检查跳过');
      for (const id of ['node.path', 'node-pty', 'daemon', 'service.running', `disk:${rig.hareHome}`]) byId(result, id);
    }
  } finally {
    fs.writeFileSync(file, good);
  }
});

test('OpenCode 的状态插件是从前装的（用 PATH 里的 node）：提醒重装；重装过、或指向的 Node 没了，分别报正常和 ❌', { skip }, async () => {
  fs.writeFileSync(path.join(bin, 'opencode'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const plugins = path.join(rig.home, '.config', 'opencode', 'plugins');
  const plugin = path.join(plugins, 'hare-status.js');
  const source = path.join(import.meta.dirname, '..', 'hooks', 'opencode-status.mjs');
  const check = async (): Promise<Check> => byId((await doctor()).result, 'hooks.OpenCode');
  try {
    fs.mkdirSync(plugins, { recursive: true });
    fs.writeFileSync(plugin, `export { HareStatus } from ${JSON.stringify(source)};\n`);
    const old = await check();
    assert.equal(old.level, 'warn');
    assert.match(old.fix || '', /--install-status-hooks/);
    const { installOpencodePlugin } = require('../lib/agent-hooks.js');
    installOpencodePlugin({ home: rig.home, statusScript: path.join(path.dirname(source), 'status.js') });
    assert.equal((await check()).level, 'ok');
    fs.writeFileSync(plugin, fs.readFileSync(plugin, 'utf8').replace(JSON.stringify(process.execPath), '"/nonexistent/node"'));
    assert.equal((await check()).level, 'fail');
  } finally {
    fs.rmSync(path.join(bin, 'opencode'));
    fs.rmSync(plugins, { recursive: true });
  }
});

test('托管单元坏了：指向不存在的 node、缺 KillMode=process、服务没在跑，逐项报出并给修法', { skip }, async () => {
  writeServiceShims(false);
  const platform = writeUnit((t) => t.split(process.execPath).join('/nonexistent/bin/node').replace(/^KillMode=process\n/m, '')
    .replace(/^ *<key>ProcessType<\/key>.*\n/m, ''));
  const { code, result } = await doctor();
  assert.equal(code, 1);
  assert.match(byId(result, 'service.file').title, /\/nonexistent\/bin\/node/);
  assert.equal(byId(result, 'node.service').level, 'fail');
  assert.equal(byId(result, 'service.running').level, 'fail');
  if (platform === 'systemd-user') {
    const km = byId(result, 'service.killmode');
    assert.equal(km.level, 'fail');
    assert.match(km.fix || '', /hare service install/);
  } else {
    // macOS：旧版本装的 LaunchAgent 没有 ProcessType=Interactive，会被系统限速
    const pt = byId(result, 'service.processtype');
    assert.equal(pt.level, 'warn');
    assert.match(pt.fix || '', /hare service install/);
  }
  // 终端后端按托管单元里的 PATH 查（单元里的 PATH 有 zmx）
  assert.match(byId(result, 'backend').title, /托管单元的 PATH/);
});

test('托管单元的 PATH 里没有 zmx：按它报 ❌，而不是按当前 shell 的 PATH 报正常', { skip }, async () => {
  writeServiceShims(true);
  writeUnit((t) => t.split(pathEnv()).join('/usr/bin:/bin'));
  const { result } = await doctor();
  const backend = byId(result, 'backend');
  assert.equal(backend.level, 'fail');
  assert.match(backend.fix || '', /hare service install/);
});

test('令牌被撤销：报不认令牌并给出重新签发的命令；relay 地址连不上时报连不上', { skip }, async () => {
  fs.rmSync(path.join(rig.home, 'Library'), { recursive: true, force: true });
  fs.rmSync(path.join(rig.home, '.config'), { recursive: true, force: true });
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  const del = await rig.relay.request('DELETE', `/api/machines/${MACHINE}`, { token: login.body.token });
  assert.equal(del.status, 200);
  await rig.stopDaemon();
  const revoked = await doctor();
  const token = byId(revoked.result, 'relay.token');
  assert.equal(token.level, 'fail');
  assert.match(token.fix || '', new RegExp(`hare invite --machine-id ${MACHINE}`));
  assert.equal(byId(revoked.result, 'daemon').level, 'fail');
  assert.equal(revoked.code, 1);

  // relay 地址指到一个没人监听的端口
  const cfgFile = path.join(rig.hareHome, 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  cfg.centralServer.url = 'ws://127.0.0.1:1/ws';
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const down = byId((await doctor()).result, 'relay');
  assert.equal(down.level, 'fail');
  assert.match(down.title, /连不上 relay http:\/\/127\.0\.0\.1:1/);
});
