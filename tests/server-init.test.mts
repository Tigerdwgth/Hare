// tests/server-init.test.mts
// `hare server init`（lib/server-init.mts，docs/install.md 第 9 节）：真 CLI 子进程、真 relay 子进程（packages/server/index.js）、
// 真 HTTP 登录与邀请码签发。托管那一步用 PATH 最前面的 launchctl / systemctl 替身（只记录参数），不碰本机真实的 launchd / systemd。
//   1. 没有用户时不给 --admin / 不给密码：说清楚要什么；
//   2. 建管理员 + 数据目录在 HARE_HOME/relay（不在代码树里）；按打印的方式起 relay，管理员能登录，hare invite 打印开发机上的一行安装命令；
//   3. 重跑不再建用户；装托管：单元里写了 DB_PATH / PORT / HOST，并 (重新) 加载、启动。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { runAsync } from './helpers/release-fixtures.mts';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
let root: string;
let home: string;
let hareHome: string;
let bin: string;
let relay: ChildProcess | null = null;

const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  HOME: home, HARE_HOME: hareHome, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, LANG: 'en_US.UTF-8', TMPDIR: os.tmpdir(), ...extra,
});
const cli = (args: string[], extra: Record<string, string> = {}) => runAsync(process.execPath, [CLI, ...args], { env: env(extra) });

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address() as net.AddressInfo; s.close(() => resolve(port)); });
  });
}

before(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-si-')));
  home = path.join(root, 'home');
  hareHome = path.join(home, '.hare');
  bin = path.join(root, 'bin');
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  const log = path.join(root, 'svc-calls.log');
  for (const name of ['systemctl', 'launchctl']) {
    // launchctl print 以非零退出 = 没有加载着（installService 卸下旧 job 后等的就是这个）
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n[ "$1" = print ] && exit 113\nexit 0\n`, { mode: 0o755 });
  }
});

after(() => {
  if (relay && relay.exitCode === null) relay.kill('SIGTERM');   // 按 PID 收自己起的 relay
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

test('没有用户时：不给 --admin、不给密码都说清楚要什么', async () => {
  const noAdmin = await cli(['server', 'init', '--no-service']);
  assert.equal(noAdmin.code, 1);
  assert.match(noAdmin.out, /用 --admin <用户名> 指定第一个管理员/);
  const noPassword = await cli(['server', 'init', '--admin', 'alice', '--no-service']);
  assert.equal(noPassword.code, 1);
  assert.match(noPassword.out, /在终端里运行，或设环境变量 HARE_ADMIN_PASSWORD/);
});

test('建管理员、数据目录在 HARE_HOME/relay；起 relay 后管理员能登录，hare invite 打印一行安装命令（git 检出上签发：装 main 的源码）', async () => {
  const port = await freePort();
  const r = await cli(['server', 'init', '--admin', 'alice', '--port', String(port), '--host', '127.0.0.1', '--no-service'], { HARE_ADMIN_PASSWORD: 'correct-horse' });
  assert.equal(r.code, 0, r.out);
  const dbPath = path.join(hareHome, 'relay', 'users.db');
  assert.ok(fs.existsSync(dbPath));
  assert.equal(fs.statSync(path.join(hareHome, 'relay')).mode & 0o777, 0o700);
  assert.ok(!r.out.includes('correct-horse'), '密码不进输出');
  assert.match(r.out, new RegExp(`DB_PATH=${dbPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} PORT=${port} HOST=127\\.0\\.0\\.1 `));
  assert.match(r.out, new RegExp(`hare invite --server http://127\\.0\\.0\\.1:${port} --user alice`));

  // 照打印的方式起 relay（前台，按 PID 收）
  relay = spawn(process.execPath, [path.join(ROOT, 'packages', 'server', 'index.js')], { env: env({ DB_PATH: dbPath, PORT: String(port), HOST: '127.0.0.1' }), stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  let login: Response | null = null;
  for (let i = 0; i < 100 && !login; i += 1) {
    try { login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'correct-horse' }) }); } catch { await new Promise((res) => { setTimeout(res, 100); }); }
  }
  assert.ok(login, 'relay 起来了');
  assert.equal(login.status, 200);
  const invite = await cli(['invite', '--server', base, '--user', 'alice'], { HARE_PASSWORD: 'correct-horse' });
  assert.equal(invite.code, 0, invite.out);
  assert.match(invite.out, new RegExp(`curl -fsSL https://raw\\.githubusercontent\\.com/Tigerdwgth/Hare/main/install\\.sh \\| sh -s -- --ref main --server ${base.replace(/[.]/g, '\\.')} --code \\S+`));
  assert.doesNotMatch(invite.out, /<这台机器/, '命令可以原样复制执行（没有会被 shell 当成重定向的占位符）');
  relay.kill('SIGTERM');
  await new Promise((res) => { relay?.once('exit', res); });
});

test('重跑不再建用户；装托管：单元里写了数据目录与端口，并重新加载、启动', async () => {
  const r = await cli(['server', 'init', '--admin', 'bob', '--port', '3100']);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /已有 1 个用户（管理员：alice），不再新建/);
  const svc = require('../lib/service.js');
  const platform = svc.detectPlatform();
  const file = platform === 'launchd' ? path.join(home, 'Library', 'LaunchAgents', `${svc.RELAY_LAUNCHD_LABEL}.plist`) : path.join(home, '.config', 'systemd', 'user', svc.RELAY_SYSTEMD_UNIT);
  const unit = fs.readFileSync(file, 'utf8');
  assert.ok(unit.includes(path.join(hareHome, 'relay', 'users.db')));
  assert.ok(unit.includes(path.join(ROOT, 'packages', 'server', 'index.js')));
  assert.match(unit, /PORT(=|<\/key><string>)3100/);
  const calls = fs.readFileSync(path.join(root, 'svc-calls.log'), 'utf8');
  if (platform === 'systemd-user') {
    assert.match(unit, /^KillMode=process$/m);
    assert.match(calls, /systemctl --user restart hare-relay\.service/);
  } else {
    assert.match(calls, /launchctl bootstrap gui\/\d+ .*com\.hare\.relay\.plist/);
  }
  assert.match(r.out, /hare invite --server http:\/\/\S+:3100 --user alice/);
});
