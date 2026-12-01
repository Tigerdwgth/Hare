// packages/server/tests/auth.test.js
const assert = require('node:assert');
const { test, after } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-auth-'));
process.env.DB_PATH = path.join(dataDir, 'users.db');
process.env.JWT_SECRET = 'auth-test-secret';
after(() => fs.rmSync(dataDir, { recursive: true }));

const { createUser, verifyPassword, generateToken, verifyToken, updatePassword, getDb, listUsers, updateProfile, getProfile, tokenVersionOf } = require('../auth');

test('bootstrap insert only creates the first account', async () => {
  await getDb();
  const inserts = await Promise.all(Array.from({ length: 2 }, () =>
    createUser('alice', 'alice-pass', null, { onlyIfEmpty: true })));
  assert.equal(inserts.filter(row => row === null).length, 1);
  const first = inserts.find(row => row !== null);
  assert.equal(first.role, 'admin');
  assert.equal(await createUser('bob', 'bob-pass', null, { onlyIfEmpty: true }), null);
  assert.equal((await listUsers()).length, 1);
});

test('password verification binds a credential version through signing', async () => {
  const verified = await verifyPassword('alice', 'alice-pass');
  assert.equal(verified.tv, 0);
  await updatePassword('alice', 'alice-pass', 'alice-new-pass');
  assert.equal(verifyToken(generateToken(verified)), null);
  const updated = await verifyPassword('alice', 'alice-new-pass');
  assert.equal(verifyToken(generateToken(updated)).tv, 1);
});

test('password change requires a matched and updated credential row', async () => {
  await createUser('kai', 'kai-pass');
  const updates = await Promise.allSettled(Array.from({ length: 2 }, () =>
    updatePassword('kai', 'kai-pass', 'kai-new-pass')));
  const failures = updates.filter(update => update.status === 'rejected');
  assert.equal(failures.length, 1);
  assert.match(failures[0].reason.message, /Invalid old password/);
  assert.equal((await verifyPassword('kai', 'kai-new-pass')).tv, 1);
});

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

test('a failed account save preserves the live and persisted accounts', async () => {
  await createUser('bob', 'initial-password');
  const previous = await getProfile('bob');
  const tmp = `${process.env.DB_PATH}.${process.pid}.tmp`;
  fs.mkdirSync(tmp);
  try {
    await assert.rejects(createUser('pending', 'unused-password'), { code: 'EISDIR' });
    await assert.rejects(updatePassword('bob', 'initial-password', 'changed-password'), { code: 'EISDIR' });
    await assert.rejects(updateProfile('bob', { nickname: 'changed', maxAutoWorkers: 0 }), { code: 'EISDIR' });
  } finally {
    fs.rmdirSync(tmp);
  }
  assert.equal(await getProfile('pending'), null);
  assert.equal(tokenVersionOf('bob'), 0);
  assert.equal((await verifyPassword('bob', 'initial-password')).tv, 0);
  assert.deepEqual(await getProfile('bob'), previous);
  await updateProfile('bob', { accent: 'blue' });
  const SQL = await require('sql.js')();
  const persisted = new SQL.Database(fs.readFileSync(process.env.DB_PATH));
  try {
    assert.deepEqual(persisted.exec("SELECT username FROM users WHERE username = 'pending'"), []);
    assert.deepEqual(persisted.exec("SELECT nickname, max_auto_workers, token_version FROM users WHERE username = 'bob'")[0].values, [[null, 2, 0]]);
  } finally {
    persisted.close();
  }
});

test('restoring an account database also restores its session membership', async () => {
  await getDb();
  const backup = fs.readFileSync(process.env.DB_PATH);
  const account = await createUser('later', 'test-password', 'user');
  const session = generateToken(account);
  fs.writeFileSync(process.env.DB_PATH, backup);
  delete require.cache[require.resolve('../auth')];
  const restored = require('../auth');
  await restored.getDb();
  assert.equal(restored.tokenVersionOf(account.username), null);
  assert.equal(restored.verifyToken(session), null);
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
