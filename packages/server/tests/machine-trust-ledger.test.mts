// packages/server/tests/machine-trust-ledger.test.mts
// 机器台账的 trust_shared_account 列（「信任共用账号」开关，docs/session-messaging.md 4.2 节）：
// 存量库迁移、落盘后重启还在、换 token 保留。真 sql.js、真 users.db 临时文件。
//
// 起点故意是一个**老库**：machine_tokens 只有最初的六列（没有 default_owner，更没有 trust_shared_account），
// 里面已经登记了一台机器 —— 线上库就是这么长大的；空库走 CREATE TABLE 一次成型，测不到 ALTER TABLE 那条路。
// 「重启」= 清掉 auth / machine-tokens 的模块缓存再 init，走的是从磁盘 SELECT 而不是内存。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import initSqlJs from 'sql.js';

const require = createRequire(import.meta.url);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-trust-ledger-'));
const DB_PATH = path.join(TMP, 'users.db');

/** 模拟 dashboard 重启：丢掉模块缓存，重新从 users.db 载入台账。 */
async function restart(): Promise<any> {
  for (const m of ['../auth.js', '../machine-tokens.js']) delete require.cache[require.resolve(m)];
  const ledger = require('../machine-tokens.js');
  await ledger.init();
  return ledger;
}

/** 直接读磁盘上的库（不经服务端模块）。 */
async function onDisk(sql: string): Promise<any[][]> {
  const SQL = await initSqlJs();
  const db = new SQL.Database(fs.readFileSync(DB_PATH));
  try {
    const r = db.exec(sql);
    return r.length ? r[0].values : [];
  } finally { db.close(); }
}

before(async () => {
  // auth.js 在模块顶层把 DB_PATH 读成常量，必须在载入它之前设好（服务端模块都在 restart() 里才 require）
  process.env.DB_PATH = DB_PATH;
  process.env.JWT_SECRET = 'trust-ledger-test-secret';
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(`CREATE TABLE machine_tokens (
    machine_id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, label TEXT, created_by TEXT,
    created_at INTEGER NOT NULL, last_seen INTEGER
  )`);
  db.run(`INSERT INTO machine_tokens VALUES ('workbox', 'hash-of-old-token', '老机器', 'admin', 1700000000000, 1700000000001)`);
  fs.writeFileSync(DB_PATH, Buffer.from(db.export()));
  db.close();
});

after(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

test('存量库：补出 trust_shared_account 列，已登记的机器默认不信任，其余字段原样', async () => {
  const ledger = await restart();
  const cols = (await onDisk('PRAGMA table_info(machine_tokens)')).map((r) => r[1]);
  assert.ok(cols.includes('trust_shared_account'));
  assert.ok(cols.includes('default_owner'));
  assert.ok(cols.includes('relay_standby'));
  assert.deepEqual(await onDisk(`SELECT machine_id, label, trust_shared_account FROM machine_tokens`), [['workbox', '老机器', 0]]);
  assert.equal(ledger.getTrustSharedAccount('workbox'), false);
  assert.deepEqual(ledger.listMachines(), [{
    machineId: 'workbox', label: '老机器', createdBy: 'admin', createdAt: 1700000000000, lastSeen: 1700000000001,
    defaultOwner: null, trustSharedAccount: false, relayStandby: false,
  }]);
  assert.equal(ledger.getRelayStandby('workbox'), false);
});

test('迁移可重复执行：再开一次同一个库不会因 ADD COLUMN 重复而炸', async () => {
  const ledger = await restart();
  assert.equal(ledger.ledgerSize(), 1);
});

test('打开后落盘，重启还在；关闭同样落盘', async () => {
  let ledger = await restart();
  assert.equal(ledger.setTrustSharedAccount('workbox', true), true);
  assert.deepEqual(await onDisk(`SELECT trust_shared_account FROM machine_tokens WHERE machine_id = 'workbox'`), [[1]]);
  ledger = await restart();
  assert.equal(ledger.getTrustSharedAccount('workbox'), true);
  assert.equal(ledger.listMachines()[0].trustSharedAccount, true);

  assert.equal(ledger.setTrustSharedAccount('workbox', false), true);
  ledger = await restart();
  assert.equal(ledger.getTrustSharedAccount('workbox'), false);
});

test('未登记的机器（旧全局 token）：设置返回 false，读恒为 false', async () => {
  const ledger = await restart();
  assert.equal(ledger.setTrustSharedAccount('kai-box', true), false);
  assert.equal(ledger.getTrustSharedAccount('kai-box'), false);
  assert.equal(ledger.hasMachine('kai-box'), false, '不会顺手登记出一台机器');
});

test('换 token 保留开关（同一台机器，信任关系没变）；新装的机器默认不信任', async () => {
  let ledger = await restart();
  ledger.setTrustSharedAccount('workbox', true);
  ledger.setDefaultOwner('workbox', 'alice');
  const { machineToken } = ledger.redeemInvite(ledger.createInvite({ machineId: 'workbox' }).code);
  assert.equal(ledger.resolveToken(machineToken), 'workbox');
  assert.equal(ledger.getTrustSharedAccount('workbox'), true);
  assert.equal(ledger.getDefaultOwner('workbox'), 'alice');

  const joined = ledger.redeemInvite(ledger.createInvite().code, { machineId: 'laptop-a' });
  assert.equal(joined.machineId, 'laptop-a');
  assert.equal(ledger.getTrustSharedAccount('laptop-a'), false);

  ledger = await restart();
  assert.equal(ledger.resolveToken(machineToken), 'workbox');
  assert.equal(ledger.getTrustSharedAccount('workbox'), true);
  assert.equal(ledger.getTrustSharedAccount('laptop-a'), false);
});

test('撤销后再装回来：开关不跟着旧台账行复活', async () => {
  let ledger = await restart();
  assert.equal(ledger.getTrustSharedAccount('workbox'), true);
  assert.equal(ledger.revokeMachine('workbox'), true);
  ledger.redeemInvite(ledger.createInvite().code, { machineId: 'workbox' });
  assert.equal(ledger.getTrustSharedAccount('workbox'), false);
  ledger = await restart();
  assert.equal(ledger.getTrustSharedAccount('workbox'), false);
});

test('invite redemption publishes both ledger changes only after the database is saved', async () => {
  const ledger = await restart();
  const previous = ledger.redeemInvite(ledger.createInvite({ machineId: 'workbox' }).code);
  const next = ledger.createInvite({ machineId: 'workbox' });
  const tmpFile = `${DB_PATH}.${process.pid}.tmp`;
  fs.mkdirSync(tmpFile);
  try {
    assert.throws(() => ledger.redeemInvite(next.code), { code: 'EISDIR' });
  } finally {
    fs.rmdirSync(tmpFile);
  }
  assert.equal(ledger.resolveToken(previous.machineToken), 'workbox');
  assert.ok(ledger.listPendingInvites().some((i: { machineId: string }) => i.machineId === 'workbox'));
  // An unrelated write must not flush a failed redemption later.
  ledger.setDefaultOwner('workbox', 'alice');
  const reopened = await restart();
  assert.equal(reopened.resolveToken(previous.machineToken), 'workbox');
  const replacement = reopened.redeemInvite(next.code);
  assert.equal(replacement.machineId, 'workbox');
  const committed = await restart();
  assert.equal(committed.resolveToken(replacement.machineToken), 'workbox');
  assert.equal(committed.redeemInvite(next.code).code, 'code_used');
});

test('invite codes accept mixed case and embedded whitespace', async () => {
  const ledger = await restart();
  const { code } = ledger.createInvite({ machineId: 'laptop-a' });
  const pasted = '  VAI_\n' + code.slice(4).toLowerCase();
  assert.equal(ledger.redeemInvite(pasted).machineId, 'laptop-a');
});

test('a redeemed invite keeps its used status only through its original lifetime', async () => {
  const ledger = await restart();
  const { code, expiresAt } = ledger.createInvite({ machineId: 'gpubox1', ttlMs: 60_000 });
  ledger.redeemInvite(code);
  ledger.pruneInvites({ now: expiresAt - 1 });
  assert.equal(ledger.redeemInvite(code).code, 'code_used');
  ledger.pruneInvites({ now: expiresAt });
  assert.equal(ledger.redeemInvite(code).code, 'invalid_code');
  assert.deepEqual(await onDisk("SELECT machine_id FROM machine_invites WHERE machine_id = 'gpubox1'"), []);
});

// 「可接任」（docs/multi-relay.md 第 8 节）：和信任开关同一套落盘，但换 token 要清掉 ——
// 重新入网的可能已经是另一台物理机器，不能一上来就拿到集群密钥和账号库
test('可接任：落盘重启还在；未登记的机器设不了；换 token 后要重新标', async () => {
  let ledger = await restart();
  assert.equal(ledger.setRelayStandby('ghost', true), false);
  assert.equal(ledger.getRelayStandby('ghost'), false);
  assert.equal(ledger.setRelayStandby('workbox', true), true);
  assert.deepEqual(await onDisk(`SELECT relay_standby FROM machine_tokens WHERE machine_id = 'workbox'`), [[1]]);
  ledger = await restart();
  assert.equal(ledger.getRelayStandby('workbox'), true);
  assert.equal(ledger.listMachines().find((m: { machineId: string }) => m.machineId === 'workbox').relayStandby, true);

  ledger.redeemInvite(ledger.createInvite({ machineId: 'workbox' }).code);
  assert.equal(ledger.getRelayStandby('workbox'), false);
  ledger = await restart();
  assert.equal(ledger.getRelayStandby('workbox'), false);
});
