// packages/server/tests/server-id.test.mts
// whoami 的 serverId（notify-store.js serverId）：手机 App 靠它认出几个网址是同一个服务器，所以它必须跟着数据走。
// 每次读取都是一个新进程打开真的 users.db，等于 relay 重启一次。集群里各入口相同、换主后不变在 cluster-e2e.test.mts。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const SERVER_DIR = path.resolve(import.meta.dirname, '..');

function run(db: string, code: string): string {
  return execFileSync(process.execPath, ['-e', code], {
    cwd: SERVER_DIR, encoding: 'utf8', env: { ...process.env, DB_PATH: db, HARE_HOME: path.dirname(db) },
  });
}
const createUser = (db: string, name: string) => run(db, `require('./auth').createUser('${name}', 'secret-pass').then(() => process.exit(0))`);
const serverId = (db: string) => run(db, "const s = require('./notify-store'); s.init().then(() => process.stdout.write(s.serverId()))");

test('serverId：晚生成的密钥也只生成一次；重启、备份恢复都不变；别的服务器不同', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-server-id-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const db = path.join(root, 'users.db');
  // 建管理员在先、第一次启动在后：这时库里已经有账号，还没有密钥
  createUser(db, 'alice');
  const first = serverId(db);
  assert.match(first, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(serverId(db), first, '重启');

  const backup = path.join(root, 'backup.db');
  fs.copyFileSync(db, backup);
  createUser(db, 'bob');
  assert.equal(serverId(db), first, '之后又有别的写入');
  const restored = path.join(root, 'restored', 'users.db');
  fs.mkdirSync(path.dirname(restored));
  fs.copyFileSync(backup, restored);
  assert.equal(serverId(restored), first, '备份恢复到另一台机器');

  const other = path.join(root, 'other', 'users.db');
  fs.mkdirSync(path.dirname(other));
  createUser(other, 'alice');
  assert.notEqual(serverId(other), first);
});
