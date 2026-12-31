// tests/file-access-relay-data.test.mts
// relay 的数据目录（jwt-secret、users.db、cluster.json）不让浏览器经 daemon 读：真 relay + 真 daemon 子进程（helpers/daemon-rig.mts），
// 浏览器发 read_file / list_dir，断言回 access_denied。开发机兼跑 relay 节点（可接任）时这些文件就在本机的 HARE_HOME 下；
// 没配 DB_PATH 的 relay 则把它们放在代码旁的 packages/server/。同目录下普通的东西（uploads）照常能读。
// 受保护的路径本身是软链接（搬到数据盘、账号切换器）时一样拦。判断之前先求真实路径（realPathDeep），它单独有一条。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import fileAccess from '../lib/file-access.js';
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
  // 受保护的路径搬到「数据盘」，原位只剩软链接；数据盘上的邻居照常能读
  const disk = path.join(rig.data, 'disk');
  const link = (target: string, at: string) => {
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(target, at);
  };
  put(path.join(disk, 'ssh', 'config'), 'Host workbox');
  put(path.join(disk, 'accounts', 'alice.json'), '{"token":"c"}');
  put(path.join(disk, 'claude', '.credentials.json'), '{"token":"d"}');
  put(path.join(disk, 'relay', 'users.db'), 'db');
  link(path.join(disk, 'ssh'), path.join(rig.home, '.ssh'));
  link(path.join(disk, 'accounts', 'alice.json'), path.join(rig.home, '.codex', 'auth.json'));
  link(path.join(disk, 'claude'), path.join(rig.home, '.claude'));
  link(path.join(disk, 'relay'), path.join(rig.home, '.hare', 'relay'));
  // 目录是真的、里面单个文件是软链接（dotfiles 管理器的做法），以及绕一道的软链接
  put(path.join(disk, 'dotfiles', 'credentials'), 'secret');
  link(path.join(disk, 'dotfiles', 'credentials'), path.join(rig.home, '.aws', 'credentials'));
  link(path.join(rig.home, '.aws', 'credentials'), path.join(rig.home, 'work', 'aws'));
  link(path.join(disk, 'dotfiles'), path.join(rig.home, '.aws', 'more'));
  const linked = [
    path.join(rig.home, '.aws', 'credentials'), path.join(rig.home, 'work', 'aws'), path.join(rig.home, '.aws', 'more', 'credentials'),
    path.join(rig.home, '.ssh', 'config'), path.join(disk, 'ssh', 'config'),
    path.join(rig.home, '.codex', 'auth.json'), path.join(disk, 'accounts', 'alice.json'),
    path.join(rig.home, '.claude', '.credentials.json'), path.join(disk, 'claude', '.credentials.json'),
    path.join(rig.home, '.hare', 'relay', 'users.db'),
  ];
  const neighbours = [put(path.join(disk, 'accounts', 'notes.txt'), 'plain'), put(path.join(disk, 'claude', 'CLAUDE.md'), 'plain')];
  link(neighbours[0]!, path.join(rig.home, 'work', 'notes.txt'));
  neighbours.push(path.join(rig.home, 'work', 'notes.txt'));
  const allowed = put(path.join(rig.hareHome, 'uploads', 'note.txt'), 'hello upload');
  // 用户的 fileAccess.blockedDirs 会整体替换默认黑名单；relay 数据目录照样拦
  rig.writeConfig({ fileAccess: { blockedDirs: ['.ssh', '.aws', '.codex/auth.json', '.claude/.credentials.json'] } });
  await rig.startDaemon();

  let seq = 0;
  const ask = async (type: string, file: string): Promise<Reply> => {
    const requestId = `r${++seq}`;
    rig.browser.send(JSON.stringify({ type, machineId, path: file, requestId }));
    return until(() => (rig.browser.msgs as Reply[]).find(m => m.requestId === requestId), `${type} ${file}`);
  };

  for (const file of [...secrets, ...linked]) {
    assert.equal((await ask('read_file', file)).code, 'access_denied', file);
  }
  assert.equal((await ask('list_dir', path.join(rig.hareHome, 'relay-node'))).code, 'access_denied');
  assert.equal((await ask('list_dir', path.join(rig.hareHome, 'relay'))).code, 'access_denied');

  assert.equal((await ask('list_dir', path.join(rig.home, '.ssh'))).code, 'access_denied');
  assert.equal((await ask('list_dir', path.join(disk, 'ssh'))).code, 'access_denied');
  assert.equal((await ask('list_dir', path.join(rig.home, '.aws', 'more'))).code, 'access_denied');
  for (const file of neighbours) assert.equal((await ask('read_file', file)).content, 'plain', file);

  // 账号切换器在 daemon 运行时改了指向：新的目标立即拦
  const next = put(path.join(disk, 'accounts', 'bob.json'), '{"token":"e"}');
  fs.unlinkSync(path.join(rig.home, '.codex', 'auth.json'));
  link(next, path.join(rig.home, '.codex', 'auth.json'));
  assert.equal((await ask('read_file', next)).code, 'access_denied');

  const ok = await ask('read_file', allowed);
  assert.equal(ok.code, undefined);
  assert.equal(ok.content, 'hello upload');
  // 代码目录本身不拦，只拦那几样数据文件
  const pkg = await ask('read_file', path.join(ROOT, 'packages', 'server', 'package.json'));
  assert.equal(pkg.code, undefined);
});

test('真实路径：解析到最深一层存在的地方，后面的原样接上；几万层都不存在也不费时间，判断能不能碰时也一样', () => {
  const { realPathDeep, isBlockedRequest } = fileAccess;
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-realpath-')));
  try {
    fs.mkdirSync(path.join(dir, 'disk', 'notes'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'disk', 'file.txt'), '');
    fs.symlinkSync(path.join(dir, 'disk'), path.join(dir, 'link'));
    fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'dangling'));
    for (const [asked, real] of [
      ['link', 'disk'], ['link/notes', 'disk/notes'], ['link/notes/new/a.md', 'disk/notes/new/a.md'],
      ['link/file.txt/below', 'disk/file.txt/below'], ['dangling/a', 'dangling/a'], ['nowhere/a', 'nowhere/a'],
    ] as const) assert.equal(realPathDeep(path.join(dir, asked)), path.join(dir, real));
    const deep = path.join(dir, 'link', ...Array(30_000).fill('x'));
    const started = performance.now();
    assert.equal(realPathDeep(deep), deep.replace('/link/', '/disk/'));
    assert.equal(isBlockedRequest(deep), false);
    assert.ok(performance.now() - started < 500);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
