// 显式运行 node --test tests/pair-network.mts，需要可达 Tailcat 公共 DERP。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { once } from 'node:events';
import pty from 'node-pty';
import { WebSocket } from 'ws';
import { CLI, createDaemonRig, until } from './helpers/daemon-rig.mts';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import { stopChild } from './helpers/stop-child.mts';
import { ensureBinary } from '../lib/tailcat.mts';

test('全新 HOME 配对、登录、WebSocket、重连、注册与入口重启', { skip: zmxSkipReason(), timeout: 180000 }, async (t) => {
  ensureBinary();
  const host = createIsolatedZmx()!;
  const client = createIsolatedZmx()!;
  const rig = await createDaemonRig({ machine: 'workbox', prefix: 'hare-pair-', zmx: host, owned: [] });
  const home = path.join(rig.data, 'client');
  fs.mkdirSync(home);
  const env = rig.env({ HOME: home, HARE_HOME: home, HARE_ZMX_DIR: client.dir, CLAUDE_HOOKS_FEISHU_IPC_DIR: path.join(home, 'ipc') });
  const config = path.join(home, 'config.json');
  const children = new Set<ReturnType<typeof spawn>>();
  t.after(async () => {
    for (const child of children) await stopChild(child);
    const pid = path.join(home, 'daemon.pid');
    if (fs.existsSync(pid)) process.kill(JSON.parse(fs.readFileSync(pid, 'utf8')).pid, 'SIGTERM');
    await rig.close();
    host.kill();
    client.kill();
  });
  function pair(args: string[], input = '', old = false) {
    const proc = spawn(process.execPath, [CLI, 'pair', ...args], { env: old ? rig.env() : env });
    children.add(proc);
    let out = '';
    proc.stdout.on('data', (d) => out += d);
    proc.stderr.on('data', (d) => out += d);
    proc.stdin.end(input + '\n');
    const done = once(proc, 'exit').then(([code]) => { children.delete(proc); return code; });
    const wait = (re: RegExp) => until(() => {
      const m = out.match(re);
      if (!m && proc.exitCode !== null) throw new Error(out);
      return m;
    }, String(re), 35000, () => out + rig.logSince().slice(-700));
    return { proc, wait, done, log: () => out };
  }
  rig.writeConfig({ directTerminal: false, relayEntry: false });
  await rig.startDaemon();
  const offer = pair(['host'], '', true);
  const key = (await offer.wait(/hare_[\w-]{22}/))[0];
  const connect = pair(['connect', '--port', '17383'], key);
  await connect.wait(/http:\/\/127.0.0.1:17383/);
  assert.equal(await offer.done, 0);
  assert.equal(fs.existsSync(config), false);
  const url = 'http://127.0.0.1:17383';
  const post = async (route: string, body: object, token = '') => {
    const res = await fetch(url + route, { method: 'POST', headers: {
      'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
    }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    assert.equal(res.ok, true, route + ' ' + res.status);
    return res.json() as Promise<Record<string, string>>;
  };
  const { token } = await post('/api/login', { username: 'admin', password: 'admin-pass' });
  const ws = new WebSocket('ws://127.0.0.1:17383/ws?token=' + token);
  const [data] = await once(ws, 'message');
  assert.ok(JSON.parse(data.toString()).type);
  ws.close();
  assert.equal(rig.relay.relay.machines.size, 1);
  const { code } = await post('/api/machines/invite', { machineId: 'laptop-a' }, token);
  await stopChild(connect.proc);
  const open = pair(['open', '--port', '17383']);
  await open.wait(/http:\/\/127.0.0.1:17383/);
  await post('/api/login', { username: 'admin', password: 'admin-pass' });
  await stopChild(open.proc);
  // 普通浏览入口不提供反向授权。共享明确指定本地启动器，测试用替身记录参数和 stdin。
  const empty = pair(['peers'], '', true);
  assert.equal(await empty.done, 0, empty.log());
  assert.match(empty.log(), /暂无共享/);
  const received = path.join(home, 'received');
  const task = path.join(home, 'prompt');
  fs.writeFileSync(path.join(home, 'test-codex'), '#!/bin/sh\n[ "$#" = 2 ] && [ "$1" = exec ] && [ "$2" = - ] || exit 1\ncat > prompt\n', { mode: 0o755 });
  const shared = pty.spawn(process.execPath, [CLI, 'pair', 'share', 'laptop-a', '--dir', received, '--codex', 'test-codex'],
    { cwd: home, env: { ...env, PATH: home + ':' + env.PATH }, cols: 160, rows: 30 });
  let output = '';
  let exitCode: number | undefined;
  shared.onData(chunk => output += chunk);
  shared.onExit(event => { exitCode = event.exitCode; });
  t.after(() => { if (exitCode === undefined) shared.kill(); });
  const wait = (pattern: RegExp) => until(() => {
    const match = output.match(pattern);
    if (!match && exitCode !== undefined) throw new Error(output);
    return match;
  }, String(pattern), 30000, () => output);
  const id = (await wait(/共享 ID ([0-9a-f]{10})/))[1];
  const list = pair(['peers'], '', true);
  assert.equal(await list.done, 0, list.log());
  assert.ok(list.log().includes(id + ' laptop-a'));
  output = '';
  const deny = pair(['task', id, 'do not start'], '', true);
  await wait(/y\/N/);
  shared.write('\r');
  assert.equal(await deny.done, 1, deny.log());
  assert.match(deny.log(), /已拒绝/);
  assert.equal(fs.existsSync(task), false);
  output = '';
  const cancel = pair(['task', id, 'withdraw'], '', true);
  await wait(/y\/N/);
  await stopChild(cancel.proc);
  await wait(/已取消/);
  assert.equal(fs.existsSync(task), false);
  output = '';
  const prompt = 'read "test.txt"\n$(echo hello) --help';
  const run = pair(['task', 'laptop-a', prompt], '', true);
  await wait(/y\/N/);
  shared.write('y\r');
  assert.equal(await run.done, 0, run.log() + output);
  assert.equal(fs.readFileSync(task, 'utf8'), prompt);
  output = '';
  const file = path.join(rig.data, 'test.txt');
  fs.writeFileSync(file, 'Hare Tailcat transfer test\n');
  const send = pair(['send', '--to', 'laptop-a', file], '', true);
  await wait(/y\/N/);
  assert.match(output, /test\.txt/);
  assert.equal(fs.existsSync(received), false);
  shared.write('y\r');
  assert.equal(await send.done, 0, send.log() + output);
  assert.doesNotMatch(send.log() + output, /harefile_/);
  assert.equal(fs.readFileSync(path.join(received, 'test.txt'), 'utf8'), fs.readFileSync(file, 'utf8'));
  shared.write('\x03');
  await until(() => exitCode !== undefined, '共享正常结束', 5000, () => output);
  assert.equal(exitCode, 0, output);
  const offline = pair(['task', id, 'offline'], '', true);
  assert.equal(await offline.done, 1, offline.log());
  assert.match(offline.log(), /离线/);
  // 无终端的常驻服务只有明确选择自动收件才跳过弹窗，仍然保护同名文件。
  const settings = path.join(home, 'pair', 'share.json');
  fs.writeFileSync(settings, JSON.stringify({
    address: fs.readFileSync(path.join(home, 'pair', 'address'), 'utf8'),
    name: 'laptop-a', dir: received, cwd: home, trusted: true,
  }));
  const desktop = pair(['_share']);
  await desktop.wait(/共享 ID/);
  const noTasks = pair(['task', 'laptop-a', 'must not run'], '', true);
  assert.equal(await noTasks.done, 1, noTasks.log());
  assert.match(noTasks.log(), /只开启了收件/);
  const autoSend = pair(['send', '--to', 'laptop-a', file], '', true);
  assert.equal(await autoSend.done, 0, autoSend.log() + desktop.log());
  assert.equal(fs.readFileSync(path.join(received, 'test-1.txt'), 'utf8'), fs.readFileSync(file, 'utf8'));
  await stopChild(desktop.proc);
  const trusted = JSON.parse(fs.readFileSync(settings, 'utf8'));
  fs.writeFileSync(settings, JSON.stringify({ ...trusted, launcher: path.join(home, 'test-codex') }));
  const withTasks = pair(['_share']);
  await withTasks.wait(/共享 ID/);
  const automatic = pair(['task', 'laptop-a', 'trusted request'], '', true);
  assert.equal(await automatic.done, 0, automatic.log() + withTasks.log());
  assert.equal(fs.readFileSync(task, 'utf8'), 'trusted request');
  await stopChild(withTasks.proc);
  fs.unlinkSync(settings);
  // 新机没有浏览记录时，也能直接用同一个邀请码找到旧机并注册。
  fs.unlinkSync(path.join(home, 'pair', 'address'));
  const invite = pair(['host'], code, true);
  await invite.wait(/hare pair connect/);
  const join = pair(['join', '--machine-id', 'laptop-a', '--no-service', '--no-hooks', '--no-messaging'], code);
  assert.equal(await join.done, 0, join.log());
  assert.equal(await invite.done, 0);
  assert.ok(rig.relay.relay.machines.has('laptop-a'));
  assert.ok(!fs.readFileSync(config, 'utf8').includes(code));
  await rig.stopDaemon();
  await rig.startDaemon();
  await until(() => rig.relay.relay.machines.has('laptop-a'), '旧机重启后新机自动重连', 65000,
    () => fs.readFileSync(path.join(home, 'daemon.log'), 'utf8').slice(-900));
  // 换令牌：命令里 relay 的地址它连不到，在它上面再执行一次 hare pair join。走 daemon 自己的隧道，浏览用的那份配对记录不在也行
  const saved = () => JSON.parse(fs.readFileSync(config, 'utf8')).centralServer;
  const codeFor = async (machineId: string) => (await rig.relay.request('POST', '/api/machines/invite', { token, body: { machineId } })).body.code;
  const before = saved();
  const rotated = pair(['join', '--no-service', '--no-hooks', '--no-messaging'], await codeFor('laptop-a'));
  assert.equal(await rotated.done, 0, rotated.log());
  assert.notEqual(saved().machineToken, before.machineToken);
  assert.equal(saved().tailcatAddress, before.tailcatAddress);
  // 给别的机器签的码：这台不改名
  const wrong = pair(['join', '--no-service'], await codeFor('workbox'));
  assert.equal(await wrong.done, 1);
  assert.match(wrong.log(), /这个邀请码是给 workbox 的，这台电脑已经以 laptop-a 加入/);
  assert.equal(await pair(['off'], '', true).done, 0);
  await until(() => !fs.existsSync(path.join(rig.hareHome, 'pair', 'ready.json')), '关闭入口');
});
