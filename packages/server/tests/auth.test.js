// packages/server/tests/auth.test.js
const assert = require('node:assert');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');

// 用临时数据库测试
process.env.DB_PATH = '/tmp/test-auth.db';
// 不设的话 auth.js 会在 DB_PATH 同目录（/tmp）生成并留下一份 jwt-secret
process.env.JWT_SECRET = 'auth-test-secret';
// 清理旧测试数据库
try { fs.unlinkSync('/tmp/test-auth.db'); } catch {}

const { createUser, verifyPassword, generateToken, verifyToken } = require('../auth');

test('createUser + verifyPassword', async () => {
  const user = await createUser('testuser', 'password123');
  assert.equal(user.username, 'testuser');
  const ok = await verifyPassword('testuser', 'password123');
  assert.ok(ok);
  const fail = await verifyPassword('testuser', 'wrongpass');
  assert.equal(fail, null);
});

test('generateToken + verifyToken', () => {
  const token = generateToken({ id: 1, username: 'testuser' });
  assert.ok(token);
  const payload = verifyToken(token);
  assert.equal(payload.username, 'testuser');
});

test('verifyToken invalid', () => {
  const result = verifyToken('invalid.token.here');
  assert.equal(result, null);
});

test('saveDb 换文件落盘：写入新库时旧库原地不动，不留临时文件，首建权限 0600', async () => {
  const dbPath = process.env.DB_PATH;
  await createUser('atomic-a', 'password123');
  const before = fs.readFileSync(dbPath);
  // 拿着旧库的文件句柄：原地截断重写（旧实现）会让这个句柄读到新内容或半截内容
  const fd = fs.openSync(dbPath, 'r');
  try {
    await createUser('atomic-b', 'password123');
    const viaOldFd = Buffer.alloc(before.length + 1);
    const n = fs.readSync(fd, viaOldFd, 0, viaOldFd.length, 0);
    assert.equal(n, before.length, '旧库没有被截断或改写');
    assert.ok(viaOldFd.subarray(0, n).equals(before));
  } finally {
    fs.closeSync(fd);
  }
  // 新库是完整的，能读出刚建的用户
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs();
  const reloaded = new SQL.Database(fs.readFileSync(dbPath));
  const rows = reloaded.exec("SELECT username FROM users WHERE username = 'atomic-b'");
  assert.equal(rows[0]?.values[0][0], 'atomic-b');
  const leftovers = fs.readdirSync(path.dirname(dbPath)).filter(f => f.startsWith(path.basename(dbPath)) && f.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
});
