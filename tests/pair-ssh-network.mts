// 显式运行 node --test tests/pair-ssh-network.mts。需要本机 SSH 服务和公共 DERP。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { dispatch } from '../lib/pair-share.mts';
import { ensureBinary, hostTunnel, startTailcat } from '../lib/tailcat.mts';
import { CLI, until } from './helpers/daemon-rig.mts';
import { stopChild } from './helpers/stop-child.mts';
import { randomBytes } from 'node:crypto';

test('两个独立 HOME 通过 Tailcat 双向连接本机 OpenSSH，支持单独撤销反向授权', { timeout: 100000 }, async t => {
  ensureBinary();
  const run = promisify(execFile);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-ssh-'));
  const old = process.env.HARE_HOME;
  const home = process.env.HARE_HOME = path.join(root, 'host');
  const other = path.join(root, 'client');
  for (const dir of [home, other]) fs.mkdirSync(path.join(dir, 'pair'), { recursive: true });
  const host = hostTunnel(() => '', { rejectUnauthorized: true }, msg => t.diagnostic(msg));
  const timer = setInterval(host.poll, 250);
  const env = { ...process.env, HARE_HOME: other };
  let client: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    clearInterval(timer);
    if (client) await stopChild(client);
    host.stop();
    await until(() => !fs.existsSync(path.join(home, 'pair', 'ready.json')), '关闭测试入口');
    if (old === undefined) delete process.env.HARE_HOME;
    else process.env.HARE_HOME = old;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const init = startTailcat('init', {});
  fs.writeFileSync(path.join(home, 'pair', 'host.json'), await init.ready);
  await init.done;
  const ready = path.join(home, 'pair', 'ready.json');
  await until(() => fs.existsSync(ready), '启动测试入口');
  const { address } = JSON.parse(fs.readFileSync(ready, 'utf8'));
  fs.writeFileSync(path.join(other, 'pair', 'share.json'), JSON.stringify({
    address, name: 'laptop-a', sshToken: randomBytes(24).toString('base64url'), dir: other, cwd: other,
  }));
  client = spawn(process.execPath, [CLI, 'pair', '_share'], { env });
  let log = '';
  client.stderr!.on('data', d => log += d);
  client.stdout!.on('data', d => log += d);
  await until(() => log.includes('共享 ID'), '注册 SSH', 35000, () => log);
  const peer = (await dispatch({ type: 'list' }))[0];
  assert.ok(peer.ssh);
  const hostFile = path.join(other, 'pair', 'ssh-host');
  assert.ok(!fs.existsSync(hostFile));
  await run(process.execPath, [CLI, 'pair', 'ssh-on', peer.id]);
  await until(() => fs.existsSync(hostFile), '反向授权', 15000);
  const known = path.join(root, 'known_hosts');
  fs.writeFileSync(known, 'loopback ' + fs.readFileSync('/etc/ssh/ssh_host_ed25519_key.pub', 'utf8'));
  for (const dest of ['laptop-a', 'host']) {
    const args = ['-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', '-o', 'StrictHostKeyChecking=yes',
      '-o', 'HostKeyAlias=loopback', '-o', 'UserKnownHostsFile=' + known,
      '-o', 'ProxyCommand="' + process.execPath + '" "' + CLI + '" pair ssh-proxy %h', dest + '.hare', 'true'];
    try {
      await run('ssh', args, { env: dest === 'host' ? env : process.env, timeout: 28000 });
      t.diagnostic(dest + ' verified host key and logged in');
    } catch (e) {
      // 测试机可禁止本地账号自登录。此时仍须完成主机密钥校验并进入系统账号认证阶段。
      assert.match((e as { stderr: string }).stderr, /Permission denied \(/);
      t.diagnostic(dest + ' verified host key, no local login credentials');
    }
  }
  await run(process.execPath, [CLI, 'pair', 'ssh-off']);
  await until(() => !fs.existsSync(hostFile), '撤销反向 SSH');
  assert.equal((await dispatch({ type: 'list' }))[0].id, peer.id);
});
