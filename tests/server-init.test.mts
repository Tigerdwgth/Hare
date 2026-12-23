// tests/server-init.test.mts
// `hare server init`（lib/server-init.mts，docs/install.md 第 9 节）：真 CLI 子进程、真 relay 子进程（packages/server/index.js）、
// 真 HTTP 登录与邀请码签发。托管那一步用 PATH 最前面的 launchctl / systemctl 替身（helpers/service-manager.mts，按单元真的起进程），
// 不碰本机真实的 launchd / systemd。
//   1. 没有用户时不给 --admin / 不给密码：说清楚要什么；
//   2. 建管理员 + 数据目录在 HARE_HOME/relay（不在代码树里）；按打印的方式起 relay，管理员能登录，hare invite 打印开发机上的一行安装命令；
//   3. 端口被别的程序占着：什么都不装，不给 hare invite 那一行（它会把管理员密码发到那个端口上）；
//   4. 重跑不再建用户；装托管：单元里写了 DB_PATH / PORT / HOST，并 (重新) 加载、启动，relay 应答了才报成功；
//   5. 别的程序占着某个网卡地址的这个端口：不把那个地址当作 relay 的地址打印出来；
//   6. relay 起不来：退出码 1，给出日志。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { stopChild } from './helpers/stop-child.mts';
import type { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { runAsync } from './helpers/release-fixtures.mts';
import { relayUnit } from '../lib/relay-up.mts';
import { installServiceManager, serviceCalls, stopManaged } from './helpers/service-manager.mts';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
let root: string;
let home: string;
let hareHome: string;
let bin: string;
let svcDir: string;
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
  hareHome = path.join(root, 'data');   // 不是默认的 ~/.hare
  bin = path.join(root, 'bin');
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  svcDir = path.join(root, 'svc');
  installServiceManager(bin, svcDir);
});

after(async () => {
  if (relay) await stopChild(relay);
  await stopManaged(svcDir);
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
  assert.match(r.out, new RegExp(`HARE_HOME=${hareHome} DB_PATH=${dbPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} PORT=${port} HOST=127\\.0\\.0\\.1 `));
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
  await stopChild(relay);
});

/** 本机的一个网卡地址；没有时退回回环。 */
const lanAddress = (): string => Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address ?? '127.0.0.1';

const svc = require('../lib/service.js');
const platform = svc.detectPlatform();
const unitFile = () => (platform === 'launchd' ? path.join(home, 'Library', 'LaunchAgents', `${svc.RELAY_LAUNCHD_LABEL}.plist`) : path.join(home, '.config', 'systemd', 'user', svc.RELAY_SYSTEMD_UNIT));

test('端口被别的程序占着：说出端口、什么都不装，不给 hare invite 那一行', async () => {
  const other = net.createServer();
  await new Promise<void>((resolve) => { other.listen(0, '127.0.0.1', resolve); });
  try {
    const { port } = other.address() as net.AddressInfo;
    for (const host of ['127.0.0.1', '0.0.0.0']) {
      const r = await cli(['server', 'init', '--port', String(port), '--host', host]);
      assert.equal(r.code, 1, r.out);
      assert.ok(r.out.includes(`:${port} 监听不了`), r.out);
      assert.doesNotMatch(r.out, /hare invite/);
      assert.ok(!fs.existsSync(unitFile()));
    }
  } finally {
    other.close();
  }
});

test('重跑不再建用户；装托管：单元里写了数据目录与端口，并重新加载、启动；relay 应答了才报成功', async t => {
  const port = await freePort();
  // 只监听一个网卡地址（tailnet IP 就是这种用法）：等应答也要去问那个地址，不能问 127.0.0.1
  const lan = lanAddress();
  const secure = `https://relay.example.com:${await freePort()}`;
  fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({ server: { httpsEntry: secure } }));
  const args = ['server', 'init', '--admin', 'bob', '--port', String(port), '--host', lan];
  const r = await cli(args);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /已有 1 个用户（管理员：alice），不再新建/);
  const unit = fs.readFileSync(unitFile(), 'utf8');
  assert.ok(unit.includes(path.join(hareHome, 'relay', 'users.db')));
  assert.ok(unit.includes(path.join(ROOT, 'packages', 'server', 'index.js')));
  assert.match(unit, new RegExp(`PORT(=|</key><string>)${port}`));
  const calls = serviceCalls(svcDir);
  if (platform === 'systemd-user') {
    assert.match(unit, /^KillMode=process$/m);
    assert.match(calls, /systemctl --user restart hare-relay\.service/);
  } else {
    assert.match(calls, /launchctl bootstrap gui\/\d+ .*com\.hare\.relay\.plist/);
  }
  assert.ok(r.out.includes(`hare invite --server http://${lan}:${port} --user alice`), r.out);
  assert.equal((await fetch(`http://${lan}:${port}/api/machines/self`)).status, 401);
  const page = await fetch(`http://${lan}:${port}/`, { headers: { accept: 'text/html' }, redirect: 'manual' });
  assert.equal(page.headers.get('location'), `${secure}/`, '托管的 relay 读的是 HARE_HOME 下的 config.json');

  // 自己的 relay 正占着这个端口：重跑照样能装
  const again = await cli(args);
  assert.equal(again.code, 0, again.out);
  assert.equal((await fetch(`http://${lan}:${port}/api/machines/self`)).status, 401);

  // hare upgrade 重启 relay 后从单元里读地址去等它
  const realHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = realHome; });
  assert.deepEqual(relayUnit(platform), { host: lan, port });
});

test('重跑改成监听全部网卡，而某个网卡地址的端口归别的程序：访问地址和 hare invite 里没有它', { skip: platform !== 'launchd' && '只有 macOS 允许这样同时监听' }, async () => {
  const lan = lanAddress();
  const other = net.createServer((s) => { s.end('HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n'); });
  await new Promise<void>((resolve) => { other.listen(0, lan, resolve); });
  try {
    const { port } = other.address() as net.AddressInfo;
    const local = await cli(['server', 'init', '--port', String(port), '--host', '127.0.0.1']);
    assert.equal(local.code, 0, local.out);
    for (let run = 0; run < 2; run += 1) {
      const r = await cli(['server', 'init', '--port', String(port)]);
      assert.equal(r.code, 0, r.out);
      assert.ok(!r.out.includes(`http://${lan}:`), r.out);
      assert.match(r.out, /应答的不是 relay/);
      const invite = /hare invite --server (\S+)/.exec(r.out)![1];
      assert.equal((await fetch(`${invite}/api/machines/self`)).status, 401);
    }
  } finally {
    await stopManaged(svcDir);
    other.close();
  }
});

test('relay 起不来：等不到应答就退出码 1，给出日志在哪，不给 hare invite 那一行', async () => {
  await stopManaged(svcDir);
  const port = await freePort();
  fs.writeFileSync(path.join(hareHome, 'relay', 'cluster.json'), 'not json');   // relay 启动时读它，读不懂就退出
  const script = `import { runServerInit } from ${JSON.stringify(path.join(ROOT, 'lib', 'server-init.mts'))};
    process.exitCode = await runServerInit({ port: ${port}, host: '127.0.0.1', startTimeoutMs: 4000 });`;
  const r = await runAsync(process.execPath, ['--input-type=module', '-e', script], { env: env() });
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(`relay 4 秒内没有在 127.0.0.1:${port} 上应答`), r.out);
  assert.match(r.out, platform === 'launchd' ? /SyntaxError.*not valid JSON/ : /journalctl --user -u hare-relay\.service/);
  assert.doesNotMatch(r.out, /hare invite/);
});
