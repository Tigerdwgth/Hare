// packages/server/auth.js
const passwords = require('./password-hash.mts');
const { bcryptGate } = require('./login-guard.mts');
const jwt = require('jsonwebtoken');
const initSqlJs = require('sql.js');
const fs = require('node:fs');
const path = require('node:path');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'users.db');
// 签名密钥绝不能有写死的默认值：仓库是公开的，默认串人人都知道，拿它就能签出任意 admin 票。
// 没配 JWT_SECRET 时，首次启动生成一把随机密钥，和 users.db 放在同一目录（0600），之后复用。
// 首次签发/校验时才取：只 require 本模块的进程（单元测试、CLI 子命令）不该在数据目录里落文件。
const JWT_SECRET_PATH = path.join(path.dirname(DB_PATH), 'jwt-secret');
let _jwtSecret = null;

function jwtSecret() {
  if (!_jwtSecret) _jwtSecret = process.env.JWT_SECRET || loadOrCreateJwtSecret(JWT_SECRET_PATH);
  return _jwtSecret;
}

/** 读取数据目录下的密钥文件；不存在则生成。wx 防止两个进程同时首启时互相覆盖。 */
function loadOrCreateJwtSecret(file) {
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(file, require('node:crypto').randomBytes(48).toString('hex'), { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;   // 另一个进程抢先写好了，下面读它的
    }
  }
  return fs.readFileSync(file, 'utf8').trim();
}
// 会话有效期是**滑动**的：前端定期调 POST /api/session/refresh 换新票，
// 30 天内打开过的设备永远不必重新登录。收回登录态靠 users.token_version，不靠缩短有效期。
const SESSION_LIFETIME = '30d';

let _db = null;
// username → token_version 的内存镜像。relay 的 WS 握手是同步调 verifyToken 的，
// 不能在里面异步查库，所以启动载入、改动时同步更新；null = 尚未载入（见 verifyToken）。
let _tokenVersions = null;
// username → role 的同步镜像（同样启动载入、建号时更新）。会话间消息里 agent 的代理身份是「会话主人」，
// relay 要在同步的消息处理里判它是不是管理员（JWT 只在浏览器连接上才有）。
let _roles = null;

async function getDb() {
  if (_db) return _db;
  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH)) {
    const data = fs.readFileSync(DB_PATH);
    _db = new SQL.Database(data);
  } else {
    _db = new SQL.Database();
  }
  _db.run(`CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  // 会话归属台账：machine_id + session_id → owner（dashboard 用户名）。
  // 与 users 同库，避免第二个 SQLite 文件和第二套备份路径。
  _db.run(`CREATE TABLE IF NOT EXISTS session_owners (
    machine_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (machine_id, session_id)
  )`);
  _db.run(`CREATE TABLE IF NOT EXISTS session_shares (
    machine_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    username TEXT NOT NULL,
    PRIMARY KEY (machine_id, session_id, username)
  )`);
  // 开发机本地旧文件夹的归属台账。文件夹现在是 relay 上的项目文件夹（session-folders.mts，自带主人）；
  // 这张表记的是搬家之前存在各开发机上的那批（lib/session-metadata.js，所有用户共用一棵树），导入时靠它定主人。
  _db.run(`CREATE TABLE IF NOT EXISTS folder_owners (
    machine_id TEXT NOT NULL,
    folder_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (machine_id, folder_id)
  )`);
  // 会话置顶：每个用户自己的偏好，跨开发机（见 session-pins.js）。
  _db.run(`CREATE TABLE IF NOT EXISTS session_pins (
    username TEXT NOT NULL,
    machine_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    pinned_at INTEGER NOT NULL,
    PRIMARY KEY (username, machine_id, session_id)
  )`);
  // 开发机的长期 token（装机时由一次性邀请码换取）。
  // 存 token 的 sha256 而不是明文：token 只在换取那一刻显示一次，库被看到也冒充不了机器。
  // machine_id 是主键 —— 一台机器一把 token，换新即覆盖，撤销就是删这一行。
  // 通知类型和飞书机器人按用户存储；notify-store 单独记录推送设备的归属。
  _db.run(`CREATE TABLE IF NOT EXISTS notify_settings (
    username TEXT PRIMARY KEY,
    data TEXT NOT NULL
  )`);
  // 服务端自己的密钥（目前只有 Web Push 的 VAPID 密钥对）：生成一次，换了所有设备的订阅都会失效。
  _db.run(`CREATE TABLE IF NOT EXISTS server_keys (
    name TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`);
  _db.run(`CREATE TABLE IF NOT EXISTS machine_tokens (
    machine_id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL,
    label TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    last_seen INTEGER,
    trust_shared_account INTEGER NOT NULL DEFAULT 0,
    relay_standby INTEGER NOT NULL DEFAULT 0
  )`);
  // 一次性邀请码。同样只存 sha256；machine_id 可空（空 = 装机时由客户端提出自己的名字）。
  _db.run(`CREATE TABLE IF NOT EXISTS machine_invites (
    code_hash TEXT PRIMARY KEY,
    machine_id TEXT,
    label TEXT,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER,
    used_machine_id TEXT
  )`);
  migrateRoleColumn(_db);
  migrateProfileColumns(_db);
  migrateTokenVersionColumn(_db);
  if (!tableColumns(_db, 'session_owners').includes('migration_id')) {
    _db.run('ALTER TABLE session_owners ADD COLUMN migration_id TEXT');
    saveDb(_db);
  }
  migrateMachineDefaultOwnerColumn(_db);
  migrateMachineTrustSharedAccountColumn(_db);
  migrateMachineRelayStandbyColumn(_db);
  _tokenVersions = loadTokenVersions(_db);
  _roles = loadRoles(_db);
  return _db;
}

/** 表的列名列表。ADD COLUMN 重复执行会抛错，所有列迁移都先问这里。 */
function tableColumns(db, table) {
  const info = db.exec(`PRAGMA table_info(${table})`);
  return info.length ? info[0].values.map(r => r[1]) : [];
}

// users.role 迁移：老库没有该列，ADD COLUMN 重复执行会抛错，先查 PRAGMA。
// id=1（首个注册用户）默认提升为 admin —— 隔离上线后需要有人能看到全部会话并转交归属。
function migrateRoleColumn(db) {
  if (tableColumns(db, 'users').includes('role')) return;
  db.run(`ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user'`);
  db.run(`UPDATE users SET role = 'admin' WHERE id = 1`);
  saveDb(db);
}

// users.nickname / users.avatar / users.language / users.accent 迁移：个人信息几列都可空，NULL = 没设过。
// language 是界面语言（'zh-CN' / 'en'，docs/i18n.md），accent 是强调色（预设名或 '#rrggbb'，docs/appearance.md），
// NULL = 账号里没存过，前端按设备上的选择来。
// 显示时的回落（昵称→用户名、头像→站点默认图）交给前端一处决定，库里不塞默认值 ——
// 否则「我就是想叫这个名字」和「我没改过」在数据上分不出来，将来改默认图也改不动存量。
function migrateProfileColumns(db) {
  const cols = tableColumns(db, 'users');
  let changed = false;
  if (!cols.includes('nickname')) { db.run('ALTER TABLE users ADD COLUMN nickname TEXT'); changed = true; }
  if (!cols.includes('avatar'))   { db.run('ALTER TABLE users ADD COLUMN avatar TEXT');   changed = true; }
  if (!cols.includes('language')) { db.run('ALTER TABLE users ADD COLUMN language TEXT'); changed = true; }
  if (!cols.includes('default_machine')) { db.run('ALTER TABLE users ADD COLUMN default_machine TEXT'); changed = true; }
  if (!cols.includes('default_harness')) { db.run("ALTER TABLE users ADD COLUMN default_harness TEXT NOT NULL DEFAULT 'claude'"); changed = true; }
  if (!cols.includes('max_auto_workers')) { db.run('ALTER TABLE users ADD COLUMN max_auto_workers INTEGER NOT NULL DEFAULT 2'); changed = true; }
  if (!cols.includes('migration_allow_agents')) { db.run('ALTER TABLE users ADD COLUMN migration_allow_agents INTEGER NOT NULL DEFAULT 0'); changed = true; }
  if (!cols.includes('accent'))   { db.run('ALTER TABLE users ADD COLUMN accent TEXT');   changed = true; }
  if (changed) saveDb(db);
}

// users.token_version 迁移：JWT 里带 tv，与库里当前值不等即作废（改密码 +1 = 踢掉所有旧设备）。
// 老库补列后全员为 0，而老 token 没有 tv 字段按 0 算 —— 部署当下已登录的设备不会被踢。
function migrateTokenVersionColumn(db) {
  if (tableColumns(db, 'users').includes('token_version')) return;
  db.run('ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0');
  saveDb(db);
}

// machine_tokens.default_owner 迁移：可空，NULL = 这台机器没有默认主人。
// 无主会话（手动建的 zmx，从没经 dashboard 打开过）发起会话间消息时按它认定代理身份（设计第 11 节）。
function migrateMachineDefaultOwnerColumn(db) {
  if (tableColumns(db, 'machine_tokens').includes('default_owner')) return;
  db.run('ALTER TABLE machine_tokens ADD COLUMN default_owner TEXT');
  saveDb(db);
}

// machine_tokens.trust_shared_account 迁移：0 = 不信任（默认，存量机器行为不变），1 = 管理员信任这台机器的共用账号，
// 它上面的 agent 请求不再被「共用账号只能触达本机」限制（docs/session-messaging.md 4.2 节）。
function migrateMachineTrustSharedAccountColumn(db) {
  if (tableColumns(db, 'machine_tokens').includes('trust_shared_account')) return;
  db.run('ALTER TABLE machine_tokens ADD COLUMN trust_shared_account INTEGER NOT NULL DEFAULT 0');
  saveDb(db);
}

// machine_tokens.relay_standby 迁移：0 = 只当入口（默认），1 = 管理员标为「可接任」—— 它的 daemon 在本机跑一个 relay 节点、
// 存一份账号库，所有 relay 都挂了时能当主（docs/multi-relay.md 第 8 节）。
function migrateMachineRelayStandbyColumn(db) {
  if (tableColumns(db, 'machine_tokens').includes('relay_standby')) return;
  db.run('ALTER TABLE machine_tokens ADD COLUMN relay_standby INTEGER NOT NULL DEFAULT 0');
  saveDb(db);
}

function loadRoles(db) {
  const rows = db.exec('SELECT username, role FROM users');
  return new Map(rows.length ? rows[0].values.map(([u, r]) => [u, r || 'user']) : []);
}

/** 用户的角色（同步）；用户不存在或缓存未载入时 null。 */
function getRole(username) {
  return _roles?.get(username) ?? null;
}

function loadTokenVersions(db) {
  const rows = db.exec('SELECT username, token_version FROM users');
  return new Map(rows.length ? rows[0].values : []);
}

function currentTokenVersion(username) {
  return _tokenVersions.get(username) ?? 0;
}

function isAdmin(user) {
  return user?.role === 'admin';
}

/**
 * 全库落盘：先写同目录的临时文件并 fsync，再 rename 覆盖。
 * 直接 writeFileSync(DB_PATH) 会先把原文件截断成 0 字节再写 —— 写到一半进程被杀、
 * 或者磁盘满（ENOSPC），users.db 就只剩半截，重启后账号、归属、置顶、机器台账全丢。
 * rename 在同一文件系统上是原子的：任何时刻磁盘上要么是旧库要么是新库。
 * 新文件沿用旧文件的权限；首次创建时 0600（库里有密码哈希）。
 */
function saveDb(db) {
  const data = Buffer.from(db.export());
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  let mode = 0o600;
  try { mode = fs.statSync(DB_PATH).mode & 0o777; } catch { /* 首次创建 */ }
  const tmp = `${DB_PATH}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', mode);
    try {
      fs.writeFileSync(fd, data);   // 传 fd 时内部会循环写满，不会只写一部分
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, DB_PATH);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 没建出来 */ }
    throw e;
  }
}

// sql.js exports committed changes. Restore the affected row on an export
// or filesystem error before any other caller can observe or save it.
function saveAccountChange(db, undo) {
  try {
    saveDb(db);
  } catch (error) {
    undo();
    throw error;
  }
}

async function createUser(username, password, role = null, { onlyIfEmpty = false } = {}) {
  const db = await getDb();
  // 注册关闭后不再为公开请求计算哈希；最终决定仍由插入语句作出。
  if (onlyIfEmpty && _roles.size) return null;
  const hash = await bcryptGate.run(() => passwords.hash(password));
  const inserted = db.exec(`INSERT INTO users (username, password_hash, created_at, role)
    SELECT ?, ?, ?, COALESCE(?, CASE WHEN EXISTS (SELECT 1 FROM users) THEN 'user' ELSE 'admin' END)
    ${onlyIfEmpty ? 'WHERE NOT EXISTS (SELECT 1 FROM users)' : ''}
    RETURNING id, role`, [username, hash, Date.now(), role]);
  if (!inserted.length) return null;
  const [id, finalRole] = inserted[0].values[0];
  saveAccountChange(db, () => db.run('DELETE FROM users WHERE id = ?', [id]));
  _roles.set(username, finalRole);
  return { id, username, role: finalRole };
}

// 用户不存在时也比对一次（对这把 cost 12 的固定哈希）：否则「不存在」立刻返回、「密码错」要等两三百毫秒，按耗时就能枚举用户名
const ABSENT_USER_HASH = '$2a$12$dmHtZE3AtaLPlo1gdrF.0.Sad7mkJTNtZgsW6911uOocwwqhTPgv2';

/**
 * @param {() => void} [beforeCompare] 拿到 bcrypt 名额、比对之前调用（/api/login 在这里占失败名额，抛错则不比对）
 */
async function verifyPassword(username, password, beforeCompare) {
  const db = await getDb();
  const rows = db.exec('SELECT id, username, password_hash, role, token_version FROM users WHERE username = ?', [username]);
  const row = rows.length && rows[0].values.length ? rows[0].values[0] : null;
  return bcryptGate.run(async () => {
    beforeCompare?.();
    if (!row) {
      await passwords.compare(password, ABSENT_USER_HASH);
      return null;
    }
    const [id, uname, hash, role, tv] = row;
    const ok = await passwords.compare(password, hash);
    return ok && tv === currentTokenVersion(uname) ? { id, username: uname, role, tv } : null;
  });
}

// 登录、续期、改密沿用已验证的版本；新建账户尚无旧凭据。
function generateToken(payload) {
  if (!_tokenVersions) throw new Error('token_version 尚未载入，须先 await getDb()');
  return jwt.sign({ ...payload, tv: payload.tv ?? currentTokenVersion(payload.username) }, jwtSecret(), { expiresIn: SESSION_LIFETIME });
}

// 同步校验（relay 握手要用）：签名 + 有效期 + tv 与当前版本一致。
// 没有 tv 的存量 token 按 0 处理。版本缓存没载入时一律拒绝，宁可全员 401 也不放行已撤销的票。
function verifyToken(token) {
  if (!_tokenVersions) return null;
  let payload;
  try {
    payload = jwt.verify(token, jwtSecret());
  } catch {
    return null;
  }
  return (payload.tv ?? 0) === tokenVersionOf(payload.username) ? payload : null;
}

/**
 * 某个用户当前的 token_version；没有这个用户、或版本缓存还没载入时返回 null（调用方一律按「拒绝」处理）。
 * 预览凭据（site-preview.mts）带着签发时的版本，每次使用都和这里比：改密码之后旧凭据立刻作废。
 */
function tokenVersionOf(username) {
  // 用户是否存在看 _roles（启动载入、建号时同步加）；新建的用户在 _tokenVersions 里还没有条目，版本按 0 算
  if (!_tokenVersions || !_roles?.has(username)) return null;
  return currentTokenVersion(username);
}

/**
 * 由登录票的签名密钥派生出来的、专给某一种用途的密钥（HMAC-SHA256(JWT 密钥, label)）。
 * 用途不同密钥就不同：预览凭据和登录票互相冒充不了；换 JWT_SECRET 时派生出来的跟着一起换。
 * @returns {Buffer}
 */
function deriveSecret(label) {
  return require('node:crypto').createHmac('sha256', jwtSecret()).update(`hare:${label}`).digest();
}

/** Separate HKDF key material for encrypted account credentials. */
function deriveHkdfSecret(label) {
  return Buffer.from(require('node:crypto').hkdfSync('sha256', jwtSecret(), 'hare', label, 32));
}


function authMiddleware(req, res, next) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  const payload = verifyToken(token);
  if (!payload) return res.status(401).json({ error: 'Invalid token' });
  req.user = payload;
  next();
}

async function listUsers() {
  const db = await getDb();
  const rows = db.exec('SELECT id, username, created_at, role FROM users');
  if (!rows.length) return [];
  return rows[0].values.map(([id, username, created_at, role]) => ({
    id, username, created_at, role: role || 'user'
  }));
}

async function updatePassword(username, oldPassword, newPassword) {
  const db = await getDb();
  const rows = db.exec('SELECT password_hash FROM users WHERE username = ?', [username]);
  if (!rows.length || !rows[0].values.length) throw new Error('User not found');

  const [hash] = rows[0].values[0];

  // 验证旧密码
  const valid = await bcryptGate.run(() => passwords.compare(oldPassword, hash));
  if (!valid) throw new Error('Invalid old password');

  // 更新密码，同一条语句里 token_version +1：其他设备手里的票立即作废
  const newHash = await bcryptGate.run(() => passwords.hash(newPassword));
  const updated = db.exec(`UPDATE users SET password_hash = ?, token_version = token_version + 1
    WHERE username = ? AND password_hash = ? RETURNING id, role, token_version`, [newHash, username, hash]);
  if (!updated.length) throw new Error('Invalid old password');
  const [id, role, tv] = updated[0].values[0];
  saveAccountChange(db, () => db.run('UPDATE users SET password_hash = ?, token_version = ? WHERE id = ?', [hash, tv - 1, id]));
  _tokenVersions.set(username, tv);
  return { id, username, role, tv };
}

/** The scheduler and migration state machine read these in the same synchronous turn as a reservation. */
function orchestrationSettings(username) {
  const row = _db?.exec('SELECT default_machine, default_harness, max_auto_workers, migration_allow_agents FROM users WHERE username = ?', [username])[0]?.values[0];
  if (!row) return null;
  return { defaultMachine: row[0], defaultHarness: row[1], maxAutoWorkers: row[2], migration: { allowAgents: Boolean(row[3]) } };
}

/**
 * 读取一个用户的个人信息。nickname / avatar / language / accent 没设过时是 null，回落由前端决定。
 */
async function getProfile(username) {
  const db = await getDb();
  const rows = db.exec(
    'SELECT id, username, nickname, avatar, language, accent, role, created_at FROM users WHERE username = ?',
    [username]
  );
  if (!rows.length || !rows[0].values.length) return null;
  const [id, uname, nickname, avatar, language, accent, role, created_at] = rows[0].values[0];
  return {
    id, username: uname,
    nickname: nickname || null,
    avatar: avatar || null,
    language: language || null,
    accent: accent || null,
    ...orchestrationSettings(username),
    role: role || 'user',
    created_at,
  };
}

/**
 * 更新昵称 / 头像 / 界面语言 / 强调色。patch 里没出现的字段保持原样，出现且为 null 表示清空（回落默认）——
 * 「没传」和「传了空」必须分开，否则只想改昵称的请求会把头像一起抹掉。
 * @param {string} username
 * @param {{nickname?: string|null, avatar?: string|null, language?: string|null, accent?: string|null, defaultMachine?: string|null, defaultHarness?:string, maxAutoWorkers?:number, migration?:{allowAgents:boolean}}} patch
 */
async function updateProfile(username, patch = {}) {
  const db = await getDb();
  const changes = {};
  if ('nickname' in patch) changes.nickname = patch.nickname ?? null;
  if ('avatar' in patch) changes.avatar = patch.avatar ?? null;
  if ('language' in patch) changes.language = patch.language ?? null;
  if ('defaultMachine' in patch) changes.default_machine = patch.defaultMachine;
  if ('defaultHarness' in patch) changes.default_harness = patch.defaultHarness;
  if ('maxAutoWorkers' in patch) changes.max_auto_workers = patch.maxAutoWorkers;
  if ('migration' in patch) changes.migration_allow_agents = Number(patch.migration.allowAgents);
  if ('accent' in patch) changes.accent = patch.accent ?? null;
  const columns = Object.keys(changes);
  if (!columns.length) {
    const profile = await getProfile(username);
    if (!profile) throw new Error('User not found');
    return profile;
  }
  const previous = db.exec(`SELECT ${columns.join(', ')} FROM users WHERE username = ?`, [username]);
  if (!previous.length) throw new Error('User not found');
  const update = `UPDATE users SET ${columns.map(col => col + ' = ?').join(', ')} WHERE username = ?`;
  db.run(update, [...Object.values(changes), username]);
  saveAccountChange(db, () => db.run(update, [...previous[0].values[0], username]));
  return getProfile(username);
}

module.exports = {
  createUser, verifyPassword, generateToken, verifyToken, authMiddleware, tokenVersionOf, deriveSecret, deriveHkdfSecret, jwtSecret,
  listUsers, updatePassword, getDb, saveDb, isAdmin, getRole,
  getProfile, updateProfile, orchestrationSettings,
};
