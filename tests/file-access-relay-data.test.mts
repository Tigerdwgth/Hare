// tests/file-access-relay-data.test.mts
// relay 的数据目录（jwt-secret、users.db、cluster.json）不让浏览器经 daemon 读：真 relay + 真 daemon 子进程（helpers/daemon-rig.mts），
// 浏览器发 read_file / list_dir，断言回 access_denied。开发机兼跑 relay 节点（可接任）时这些文件就在本机的 HARE_HOME 下；
// 没配 DB_PATH 的 relay 则把它们放在代码旁的 packages/server/。同目录下普通的东西（uploads）照常能读。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createDaemonRig, until } from './helpers/daemon-rig.mts';
import type { BrowserMessage } from './helpers/legacy.mts';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';

const machineId = 'workbox';
const ROOT = path.resolve(import.meta.dirname, '..');

interface Reply extends BrowserMessage {
  requestId?: string;
  code?: string;
  content?: string;
}

test('relay 数据目录与密钥文件：read_file / list_dir 一律 access_denied；HARE_HOME 下别的文件照常读', async t => {
  const zmx = createIsolatedZmx('hare-relaydata-');
  if (!zmx) return t.skip('zmx unavailable');
  const rig = await createDaemonRig({ machine: machineId, prefix: 'hare-relaydata-', zmx, owned: [] });
  t.after(async () => {
    await rig.close();
    zmx.kill();
  });
  const put = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const secrets = [
    put(path.join(rig.hareHome, 'relay', 'jwt-secret'), 'secret-a'),
    put(path.join(rig.hareHome, 'relay-node', 'cluster.json'), '{"secret":"b"}'),
    put(path.join(rig.hareHome, 'relay-cluster', 'users.db'), 'db'),
    // HARE_HOME 不是 ~/.hare 时，~/.hare 下的同名目录也拦
    put(path.join(rig.home, '.hare', 'relay-cluster', 'jwt-secret'), 'secret-c'),
    // 代码旁的默认数据目录（不必真的存在：先判黑名单再读）
    path.join(ROOT, 'packages', 'server', 'jwt-secret'),
    path.join(ROOT, 'packages', 'server', 'users.db'),
    path.join(ROOT, 'packages', 'server', 'users.db.4242.tmp'),
    path.join(ROOT, 'packages', 'server', 'cluster.json'),
  ];
  const allowed = put(path.join(rig.hareHome, 'uploads', 'note.txt'), 'hello upload');
  // 用户的 fileAccess.blockedDirs 会整体替换默认黑名单；relay 数据目录照样拦
  rig.writeConfig({ fileAccess: { blockedDirs: ['.ssh'] } });
  await rig.startDaemon();

  let seq = 0;
  const ask = async (type: string, file: string): Promise<Reply> => {
    const requestId = `r${++seq}`;
    rig.browser.send(JSON.stringify({ type, machineId, path: file, requestId }));
    return until(() => (rig.browser.msgs as Reply[]).find(m => m.requestId === requestId), `${type} ${file}`);
  };

  for (const file of secrets) {
    assert.equal((await ask('read_file', file)).code, 'access_denied', file);
  }
  assert.equal((await ask('list_dir', path.join(rig.hareHome, 'relay-node'))).code, 'access_denied');
  assert.equal((await ask('list_dir', path.join(rig.hareHome, 'relay'))).code, 'access_denied');

  const ok = await ask('read_file', allowed);
  assert.equal(ok.code, undefined);
  assert.equal(ok.content, 'hello upload');
  // 代码目录本身不拦，只拦那几样数据文件
  const pkg = await ask('read_file', path.join(ROOT, 'packages', 'server', 'package.json'));
  assert.equal(pkg.code, undefined);
});
