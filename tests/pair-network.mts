// 显式运行 node --test tests/pair-network.mts，需要可达 Tailcat 公共 DERP。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { once } from 'node:events';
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
  assert.equal(await pair(['off'], '', true).done, 0);
  await until(() => !fs.existsSync(path.join(rig.hareHome, 'pair', 'ready.json')), '关闭入口');
});
