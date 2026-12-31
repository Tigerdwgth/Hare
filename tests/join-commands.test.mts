// tests/join-commands.test.mts
// 签发邀请码以后给人的命令（lib/join-commands.mts，docs/install.md 第 6 节）：Dashboard 的「管理开发机」和 `hare invite` 都印它。
// 除了头一个，都是把印出来的那一行原样交给 shell 执行：本进程里的真 relay、管理员经 HTTP 签发的真邀请码、真 CLI、真 daemon；
// 托管用 helpers/service-manager.mts（真的起进程、退出了真的再拉起），不碰本机的 launchd / systemd。
//   1. 命令里写哪个地址、先给哪一条；`hare invite` 印的就是这两条；
//   2. 换令牌：托管着的（停掉马上被拉起、过十秒才被拉起）、手动起的、重装过系统的、在另一个地址加入的，都换到新令牌、连上、只剩一个 daemon；
//   3. 服务管理用不了（没有 systemd 的容器、没有人登录桌面的 Mac）、又留着一份单元文件：同样；`hare service install` 在那里什么都不写；
//   4. 贴错终端（命令里也许是同一个 relay 的另一个地址）、码用过了、终端里找不到 zmx、旧单元会连会话一起结束：什么都不动，码没有用掉；
//   5. 同一个账号里的第二个 Hare（另一个数据目录，HOME 也另有一个，或者同一个）：不碰由系统托管的那个。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { IsolatedZmx } from './helpers/isolated-zmx.mts';
import { CLI, createDaemonRig, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { installIdleServiceManager, installServiceManager, stopManaged } from './helpers/service-manager.mts';
import { joinCommands } from '../lib/join-commands.mts';

const require = createRequire(import.meta.url);
const skip = zmxSkipReason();
const zmxIso = (skip ? null : createIsolatedZmx('hjc-')) as IsolatedZmx;
let rig: DaemonRig;
const cleanups: Array<() => Promise<void>> = [];
/** 还在执行的命令，各自是一个进程组。超时的测试停在半路时，先结束它们再删临时目录：launchctl / systemctl 的替身一没，接着叫到的就是真的 */
const running = new Set<ChildProcess>();

const server = (): string => `http://127.0.0.1:${rig.relay.port}`;
const pending = (): number => require('../packages/server/machine-tokens.js').listPendingInvites().length;

/** 管理员签一个邀请码；给了名字就只能换成那台机器的令牌。 */
async function issue(machineId?: string) {
  const login = await rig.relay.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } });
  return (await rig.relay.request('POST', '/api/machines/invite', { token: login.body.token, body: { machineId } })).body;
}
/** 给已经装了 Hare 和 zmx 的机器的那一行。 */
async function printed(machineId?: string): Promise<string> {
  return joinCommands(await issue(machineId), server()).commands.find((c) => c.where === 'installed')!.text;
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

interface Computer {
  id: string;
  home: string;
  /** 在它的终端里执行一段命令。 */
  sh(text: string, path?: string): Promise<{ code: number; out: string }>;
  token(): string;
  url(): string;
  daemonPid(): number | null;
  /** 托管替身起的那个进程。 */
  managedPid(): number | null;
}

/**
 * 一台开发机：自己的 HOME、配置目录、PATH 和托管。respawnMs = 0：daemon 早就起来了，停掉马上被拉起。unmanaged：服务管理用不了。
 * account：和那一台是同一个账号，托管是同一份（launchd / systemd 按账号分，不看 HOME）。sameHome：HOME 也是它的。
 */
function computer(id: string, { respawnMs = 10_000, unmanaged = false, account = id, sameHome = false } = {}): Computer {
  const root = path.join(rig.data, id), svc = path.join(rig.data, account, 'svc');
  const [hareHome, bin, ipc] = ['hare', 'bin', 'ipc'].map((d) => path.join(root, d)) as [string, string, string], home = path.join(sameHome ? path.join(rig.data, account) : root, 'home');
  for (const d of [home, hareHome, bin, ipc]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fs.symlinkSync(zmxIso.real, path.join(bin, 'zmx'));
  fs.writeFileSync(path.join(bin, 'hare'), `#!/bin/sh\nexec '${process.execPath}' '${CLI}' "$@"\n`, { mode: 0o755 });
  if (unmanaged) installIdleServiceManager(bin, false); else installServiceManager(bin, svc, { respawnMs });
  // 托管起的 daemon 拿不到测试的环境变量：hook 事件目录和 zmx 的 socket 目录写进配置
  fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({ ipcDir: ipc, terminal: { zmx: { socketDir: zmxIso.dir } } }), { mode: 0o600 });
  const read = (file: string): string => fs.readFileSync(file, 'utf8');
  const pidIn = (file: string, parse: (text: string) => number): number | null => {
    const pid = fs.existsSync(file) ? parse(read(file)) : 0;
    return pid && alive(pid) ? pid : null;
  };
  const it: Computer = {
    id, home,
    async sh(text, pathEnv = `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`) {
      const env = rig.env({ HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipc, PATH: pathEnv, HARE_PASSWORD: 'admin-pass' });
      const child = spawn('/bin/sh', ['-c', text], { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      running.add(child);
      let out = '';
      child.stdout.on('data', (c) => { out += c; });
      child.stderr.on('data', (c) => { out += c; });
      const [code] = await once(child, 'close');
      running.delete(child);
      return { code: code ?? -1, out };
    },
    token: () => JSON.parse(read(path.join(hareHome, 'config.json'))).centralServer.machineToken,
    url: () => JSON.parse(read(path.join(hareHome, 'config.json'))).centralServer.url,
    daemonPid: () => pidIn(path.join(hareHome, 'daemon.pid'), (text) => JSON.parse(text).pid),
    managedPid: () => pidIn(path.join(svc, 'pid'), Number),
  };
  cleanups.push(async () => {
    await stopManaged(svc);
    const pid = it.daemonPid();
    if (pid) process.kill(pid, 'SIGTERM');
  });
  return it;
}

/** 第一次加入，连上为止。 */
async function joined(id: string, options: { respawnMs?: number; unmanaged?: boolean; address?: string; service?: boolean } = {}): Promise<Computer> {
  const m = computer(id, options);
  const r = await m.sh(`hare join --server ${options.address ?? server()} --code ${(await issue()).code} --machine-id ${id} --no-hooks --no-messaging${options.service === false ? ' --no-service' : ''}`);
  assert.equal(r.code, 0, r.out);
  return m;
}
const accepted = async (id: string, machineToken: string): Promise<boolean> =>
  (await fetch(`${server()}/api/machines/self`, { headers: { 'x-machine-token': machineToken, 'x-machine-id': id } })).status === 200;

/** 执行给它签的那一行：换到新令牌、连上，在跑的 daemon 只有一个，而且用的是新令牌。 */
async function rotates(m: Computer, before: string): Promise<void> {
  const r = await m.sh(await printed(m.id));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /看得到这台机器在线/);
  assert.notEqual(m.token(), before);
  assert.equal(await accepted(m.id, before), false, '旧令牌失效');
  assert.ok(await accepted(m.id, m.token()));
  await until(() => rig.relay.relay.machines.has(m.id) && m.daemonPid(), `${m.id} 在线`);
}

before(async () => {
  if (skip) return;
  rig = await createDaemonRig({ machine: 'placeholder', prefix: 'hjc-data-', zmx: zmxIso, owned: [] });
});

after(async () => {
  if (skip) return;
  try {
    await Promise.all([...running].map((child) => {
      process.kill(-child.pid!, 'SIGKILL');
      return once(child, 'close');
    }));
    await Promise.all(cleanups.map((stop) => stop()));
    await rig?.close();
  } finally {
    zmxIso.kill();
  }
});

test('命令里的地址：用签发时的那个；relay 说了自己的地址就用它的，除非那只是本机地址', () => {
  const invite = { code: 'vai_X', machineId: null, install: 'curl https://example.com/install.sh | sh -s --' };
  const rejoin = (address: string) => `hare join --join-only --server ${address} --code vai_X && hare --daemon stop && hare setup`;
  const fresh = joinCommands(invite, 'https://relay.example.com');
  assert.deepEqual(fresh, {
    server: 'https://relay.example.com',
    commands: [
      { where: 'missing', text: 'curl https://example.com/install.sh | sh -s -- --server https://relay.example.com --code vai_X' },
      { where: 'installed', text: rejoin('https://relay.example.com') },
    ],
  });
  // 换令牌的机器多半什么都装着：那一条在前
  assert.deepEqual(joinCommands({ ...invite, machineId: 'workbox' }, 'https://relay.example.com').commands, [...fresh.commands].reverse());
  // 旧 relay 不给安装命令
  assert.deepEqual(joinCommands({ code: 'vai_X', machineId: null }, 'https://relay.example.com').commands, [fresh.commands[1]]);
  // zsh 把方括号当通配符
  assert.equal(joinCommands({ code: 'vai_X', machineId: null }, 'http://[fd7a:115c:a1e0::1]:3000').commands[0]!.text, rejoin("'http://[fd7a:115c:a1e0::1]:3000'"));
  const viaEntry = (own: string) => joinCommands({ ...invite, server: own }, 'http://192.0.2.7:7383');
  assert.equal(viaEntry('http://192.0.2.10:3000').commands[1]!.text, rejoin('http://192.0.2.10:3000'));
  assert.equal(viaEntry('http://127.0.0.1:3000').server, 'http://192.0.2.7:7383');
});

test('hare invite 印的就是这两条；本机地址要说明只能在这台电脑上用', { skip }, async () => {
  const m = computer('laptop-a');
  for (const [named, note] of [['workbox', ''], ['', '机器名默认取那台机器的主机名']] as const) {
    const r = await m.sh(`hare invite --server ${server()} --user admin ${named && `--machine-id ${named}`}`);
    assert.equal(r.code, 0, r.out);
    const code = /邀请码: (\S+)/.exec(r.out)![1]!;
    const { install } = await issue();
    const lines = r.out.split('\n').map((l) => l.trim());
    const at = joinCommands({ code, machineId: named || null, install }, server()).commands.map((c) => lines.indexOf(c.text));
    assert.ok(at.every((i) => i > 0) && at[0]! < at[1]!, r.out);
    assert.match(r.out, /是本机地址，别的电脑连不上/);
    assert.ok(r.out.includes(note));
  }
});

test('换令牌：托管着的 daemon，停掉以后马上被拉起、或者过十秒才被拉起', { skip }, async () => {
  for (const respawnMs of [0, 10_000]) {
    const m = await joined(`managed-${respawnMs}`, { respawnMs });
    assert.equal(m.daemonPid(), m.managedPid());
    await rotates(m, m.token());
    const onlyManaged = () => until(() => m.managedPid() && m.daemonPid() === m.managedPid(), '占着 pid 文件的就是托管的那个，没有第二个');
    await onlyManaged();
    // --no-service 不碰托管：停掉旧的，新的还是由托管拉起
    const before = m.token();
    const r = await m.sh(`hare join --server ${server()} --code ${(await issue(m.id)).code} --no-service --no-hooks --no-messaging --wait 60`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /停掉了还在用旧配置的 daemon（.*）；托管会重新拉起它/);
    assert.notEqual(m.token(), before);
    await onlyManaged();
  }
});

test('换令牌：手动起的 daemon；重装过系统、什么都没在跑的；在 relay 的另一个地址加入的', { skip }, async () => {
  const byHand = await joined('by-hand', { service: false });
  const old = byHand.daemonPid();
  await rotates(byHand, byHand.token());
  assert.notEqual(byHand.daemonPid(), old);
  await until(() => !alive(old!), '原来那个退出了');

  const lost = await joined('reinstalled', { service: false });
  process.kill(lost.daemonPid()!, 'SIGTERM');
  await until(() => !rig.relay.relay.machines.has('reinstalled'), '断开');
  fs.rmSync(path.join(rig.data, 'reinstalled'), { recursive: true });
  await rotates(computer('reinstalled'), 'the-token-is-gone');

  const moved = await joined('moved', { address: server().replace('127.0.0.1', 'localhost') });
  await rotates(moved, moved.token());
  assert.equal(moved.url(), rig.relay.wsUrl);
});

test('没有 systemd 的容器、没有人登录桌面的 Mac，还留着一份单元文件：照样换好、连上', { skip }, async () => {
  const linux = process.platform === 'linux';
  const why = linux ? /这台机器上用不了用户级 systemd/ : /这台 Mac 上还没有人登录桌面/;
  const m = await joined('unmanaged', { unmanaged: true });
  const unit = require('../lib/service.js').serviceFilePath().replace(require('node:os').homedir(), m.home);
  const install = await m.sh('hare service install');
  assert.equal(install.code, 1);
  assert.match(install.out, new RegExp(`没有安装托管：${why.source}`));
  assert.ok(!fs.existsSync(unit), '没有留下用不上的单元');
  // 旧版本会留下
  fs.mkdirSync(path.dirname(unit), { recursive: true });
  fs.writeFileSync(unit, linux ? '[Service]\nExecStart=/bin/false\n' : '<plist><dict><key>ProgramArguments</key><array><string>/bin/false</string></array></dict></plist>\n');
  await rotates(m, m.token());
  const doctor = await m.sh('hare doctor');
  assert.match(doctor.out, new RegExp(`${why.source}.*，托管单元 .* 不起作用`));
  assert.match(doctor.out, linux ? /hare service uninstall 删掉它/ : /登录桌面.*再跑 hare setup/);
  assert.doesNotMatch(doctor.out, /托管单元里的 Node|按托管单元的 PATH/, '不照着没用的单元查');
  // 只给 hare join 的码也一样：不能以为托管会把它拉起来
  const again = m.token();
  const r = await m.sh(`hare join --server ${server()} --code ${(await issue('unmanaged')).code} --no-hooks --no-messaging`);
  assert.equal(r.code, 0, r.out);
  assert.notEqual(m.token(), again);
  assert.ok(m.daemonPid());
});

test('贴错终端、码用过了、终端里找不到 zmx：令牌和 daemon 都不动，码没有用掉', { skip }, async () => {
  const m = await joined('laptop-b');
  const [pid, token] = [m.daemonPid(), m.token()];
  const nothingChanged = () => { assert.equal(m.token(), token); assert.equal(m.daemonPid(), pid); };

  const other = await printed('workbox');
  const waiting = pending();
  // 面板常常是从 relay 的另一个地址打开的（https 的、另一台 relay 的）：不能靠地址认
  for (const line of [other, other.replace('127.0.0.1', 'localhost')]) {
    const wrong = await m.sh(line);
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /这个邀请码是给 workbox 的，这台电脑已经以 laptop-b 加入，什么都没有改.*再加上 --machine-id workbox/);
    nothingChanged();
  }

  const own = await printed('laptop-b');
  const noZmx = path.join(rig.data, 'bin-nozmx');
  fs.mkdirSync(noZmx);
  for (const name of ['node', 'hare', 'launchctl', 'systemctl']) fs.symlinkSync(path.join(rig.data, 'laptop-b', 'bin', name), path.join(noZmx, name));
  for (const line of [own, own.replace('127.0.0.1', 'localhost')]) {
    const blind = await m.sh(line, `${noZmx}:/usr/bin:/bin`);
    assert.equal(blind.code, 1);
    assert.match(blind.out, /找不到 zmx/);
    assert.match(blind.out, /令牌没有换，邀请码也没有用掉/);
    nothingChanged();
  }
  if (process.platform === 'linux') {
    const unit = path.join(m.home, '.config', 'systemd', 'user', 'hare-daemon.service'), good = fs.readFileSync(unit, 'utf8');
    fs.writeFileSync(unit, good.replace('KillMode=process\n', ''));
    const early = await m.sh(own);
    assert.equal(early.code, 1);
    assert.match(early.out, /缺 KillMode=process，重启 daemon 会结束所有会话。先执行 hare service install 补上/);
    nothingChanged();
    fs.writeFileSync(unit, good);
  }
  assert.equal(pending(), waiting + 1);

  assert.equal((await m.sh(own)).code, 0);
  const spent = [m.daemonPid(), m.token()];
  const twice = await m.sh(own);
  assert.equal(twice.code, 1);
  assert.match(twice.out, /邀请码已被使用\nrelay 认得这台机器现在的令牌（laptop-b）。如果这个码就是它用掉的，接着执行 hare setup 就行/);
  assert.deepEqual([m.daemonPid(), m.token()], spent);

  // 说了名字就照说的办：这台改叫 workbox
  const renamed = await m.sh(other.replace(' && ', ' --machine-id workbox && '));
  assert.equal(renamed.code, 0, renamed.out);
  await until(() => rig.relay.relay.machines.has('workbox') && !rig.relay.relay.machines.has('laptop-b'), '改用 workbox 这个名字');
});

for (const sameHome of [false, true]) test(`同一个账号里的第二个 Hare（${sameHome ? '同一个' : '另一个'} HOME）：不碰由系统托管的那个，自己在后台起；那个的数据没了才接手`, { skip }, async () => {
  const [one, two] = sameHome ? ['third', 'fourth'] as const : ['first', 'second'] as const;
  const first = await joined(one);
  const pid = first.managedPid();
  const second = computer(two, { account: one, sameHome });
  const r = await second.sh(`hare join --server ${server()} --code ${(await issue()).code} --machine-id ${two} --no-hooks --no-messaging`);
  assert.equal(r.code, 0, r.out);
  const other = path.join(rig.data, one, 'hare');
  assert.ok(r.out.includes(`这个账号下由系统托管的是另一个 Hare（数据目录 ${other}），一个账号只能托管一个；已以后台方式启动`), r.out);
  assert.ok(second.daemonPid());
  for (const what of ['install', 'uninstall']) {
    const refused = await second.sh(`hare service ${what}`);
    assert.equal(refused.code, 1, refused.out);
    assert.ok(refused.out.includes(`另一个 Hare（数据目录 ${other}，这里是 ${path.join(rig.data, two, 'hare')}）`), refused.out);
  }
  assert.ok((await second.sh('hare doctor')).out.includes(`由系统托管的是另一个 Hare（数据目录 ${other}）`));
  await rotates(second, second.token());
  assert.equal(first.managedPid(), pid);
  assert.equal(first.daemonPid(), pid);

  fs.renameSync(other, `${other}-gone`);
  // 还在跑的那个会写它的项目目录表，目录就又有了
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'project-dirs.json'), '{}');
  const setup = await second.sh('hare setup --no-hooks --no-messaging');
  assert.equal(setup.code, 0, setup.out);
  assert.equal(second.daemonPid(), second.managedPid(), setup.out);
});
