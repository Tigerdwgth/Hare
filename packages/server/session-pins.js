// packages/server/session-pins.js
// 会话置顶：username + machineId + sessionId → 置顶时间。
//
// 置顶是**每个 dashboard 用户自己的偏好**，而且天然跨开发机（置顶组里的会话来自不同机器），
// 所以它既不能存在开发机上（那是所有用户共用的一份数据，见 session-owners.js 的同款取舍），
// 也不能存在浏览器的 localStorage 里（桌面版置顶了，手机版要能看到同一份）。
// 只能记在 relay 这边，与 users / session_owners 同库。
//
// 读写模型与归属台账一致：同步内存缓存做读（会话列表每 2.5 秒按浏览器投影一次），
// 写入时同步更新缓存并落盘。未 init 时（单元测试）只用缓存，不落盘。
//
// 置顶**不是权限**：能不能看到一个会话只由 session-owners 判定，这里只回答
// 「这个人有没有把它置顶」。看不到的会话即使留着置顶记录也不会出现在任何列表里。

let _db = null;
let _saveDb = null;

// username → Map<key(machineId, sessionId), pinnedAt>
const pinsByUser = new Map();
// 「不上浮」只影响此用户的「需要你」，与置顶、已读、通知独立。会话 → 用户 → 设置时间。
const hiddenBySession = new Map();
// 已经确认停止但文件夹清理还没有落盘。放在 SQLite 里，project-folders.json 写不动时也能记住。
const stops = new Map();

/** 只在内存里用的键。用 \0 分隔：机器名和会话名里都不可能出现它，不会两两拼出同一个键。 */
function key(machineId, sessionId) {
  return `${machineId}\0${sessionId}`;
}

function save() {
  if (_db) _saveDb(_db);
}

/** 从 SQLite 载入置顶记录。启动时调用一次，返回条数。 */
async function init() {
  const { getDb, saveDb } = require('./auth');
  _saveDb = saveDb;
  _db = await getDb();
  _db.run('CREATE TABLE IF NOT EXISTS session_stops (id TEXT PRIMARY KEY, record TEXT NOT NULL)');
  stops.clear();
  hiddenBySession.clear();
  _db.run(`CREATE TABLE IF NOT EXISTS session_attention_hidden (
    machine_id TEXT NOT NULL, session_id TEXT NOT NULL, username TEXT NOT NULL, hidden_at INTEGER NOT NULL,
    PRIMARY KEY (machine_id, session_id, username)
  )`);
  const hidden = _db.exec('SELECT machine_id, session_id, username, hidden_at FROM session_attention_hidden');
  for (const [machineId, sessionId, username, at] of hidden[0]?.values || []) {
    const k = key(machineId, sessionId);
    if (!hiddenBySession.has(k)) hiddenBySession.set(k, new Map());
    hiddenBySession.get(k).set(username, at);
  }
  const rowsToFinish = _db.exec('SELECT id, record FROM session_stops');
  for (const [id, record] of rowsToFinish[0]?.values || []) stops.set(id, JSON.parse(record));
  pinsByUser.clear();
  const rows = _db.exec('SELECT username, machine_id, session_id, pinned_at FROM session_pins');
  let count = 0;
  for (const [username, machineId, sessionId, pinnedAt] of (rows[0]?.values || [])) {
    if (!pinsByUser.has(username)) pinsByUser.set(username, new Map());
    pinsByUser.get(username).set(key(machineId, sessionId), pinnedAt);
    count++;
  }
  return count;
}

function hiddenFromNeedsYou(username, machineId, sessionId) {
  return hiddenBySession.get(key(machineId, sessionId))?.has(username) || false;
}

function setNeedsYouHidden(username, machineId, sessionId, hidden) {
  if (typeof hidden !== 'boolean' || !username || !machineId || !sessionId) return false;
  const k = key(machineId, sessionId);
  const users = hiddenBySession.get(k) || new Map();
  if (users.has(username) === hidden) return false;
  const at = Date.now();
  if (_db) {
    const args = [machineId, sessionId, username];
    if (hidden) _db.run('INSERT OR REPLACE INTO session_attention_hidden VALUES (?, ?, ?, ?)', [...args, at]);
    else _db.run('DELETE FROM session_attention_hidden WHERE machine_id = ? AND session_id = ? AND username = ?', args);
    save();
  }
  if (hidden) users.set(username, at);
  else users.delete(username);
  if (users.size) hiddenBySession.set(k, users);
  else hiddenBySession.delete(k);
  return true;
}

function hiddenSnapshot(machineId, sessionId) {
  return Array.from(hiddenBySession.get(key(machineId, sessionId)) || []);
}

// 停止清理可能在下次启动时重放。只移除确认停止时的设置，保留同名新会话的偏好。
function clearHidden(machineId, sessionId, snapshot) {
  const users = hiddenBySession.get(key(machineId, sessionId));
  if (!users) return;
  for (const [username, at] of snapshot) {
    if (users.get(username) === at) setNeedsYouHidden(username, machineId, sessionId, false);
  }
}

/** 置顶时间（毫秒）；没置顶返回 null。 */
function pinnedAt(username, machineId, sessionId) {
  return pinsByUser.get(username)?.get(key(machineId, sessionId)) ?? null;
}

function pinnedSessions(username) {
  const refs = [];
  for (const k of pinsByUser.get(username)?.keys() ?? []) {
    const [machineId, sessionId] = k.split('\0');
    refs.push({ machineId, sessionId });
  }
  return refs;
}

/**
 * 置顶。已经置顶的不动（保留原来的置顶时间 —— 置顶组按它排序，重复点一下不该让会话换位置）。
 * @returns {boolean} 是否真的发生了变化
 */
function pin(username, machineId, sessionId, now = Date.now()) {
  if (!username || !machineId || !sessionId) return false;
  if (!pinsByUser.has(username)) pinsByUser.set(username, new Map());
  const mine = pinsByUser.get(username);
  const k = key(machineId, sessionId);
  if (mine.has(k)) return false;
  mine.set(k, now);
  if (_db) {
    _db.run(
      'INSERT OR REPLACE INTO session_pins (username, machine_id, session_id, pinned_at) VALUES (?, ?, ?, ?)',
      [username, machineId, sessionId, now]
    );
    save();
  }
  return true;
}

/** 取消置顶。@returns {boolean} 是否真的发生了变化 */
function unpin(username, machineId, sessionId) {
  const mine = pinsByUser.get(username);
  if (!mine?.delete(key(machineId, sessionId))) return false;
  if (!mine.size) pinsByUser.delete(username);
  if (_db) {
    _db.run('DELETE FROM session_pins WHERE username = ? AND machine_id = ? AND session_id = ?', [username, machineId, sessionId]);
    save();
  }
  return true;
}

/**
 * 会话改名（真改 zmx 名 → sessionId 变化）：所有人对它的置顶一起迁到新 id，置顶时间不变。
 * 不迁的话，改个名字会话就从每个人的置顶组里掉出去。
 * @returns {string[]} 受影响的用户名
 */
function renameSession(machineId, oldId, newId) {
  if (!oldId || !newId || oldId === newId) return [];
  const before = key(machineId, oldId);
  const after = key(machineId, newId);
  if (hiddenBySession.has(before) || hiddenBySession.has(after)) {
    if (_db) {
      _db.run('DELETE FROM session_attention_hidden WHERE machine_id = ? AND session_id = ?', [machineId, newId]);
      _db.run('UPDATE session_attention_hidden SET session_id = ? WHERE machine_id = ? AND session_id = ?', [newId, machineId, oldId]);
      save();
    }
    hiddenBySession.delete(after);
    if (hiddenBySession.has(before)) hiddenBySession.set(after, hiddenBySession.get(before));
    hiddenBySession.delete(before);
  }
  const affected = [];
  for (const [username, mine] of pinsByUser) {
    // 以旧名的状态替换新名：旧名没置顶时，新名上残留的置顶（以前一个同名会话留下的）同样要清掉
    const at = mine.get(key(machineId, oldId));
    if (at == null && !mine.has(key(machineId, newId))) continue;
    mine.delete(key(machineId, oldId));
    if (at == null) mine.delete(key(machineId, newId));
    else mine.set(key(machineId, newId), at);
    affected.push(username);
  }
  if (affected.length && _db) {
    // 新名字上的残留记录先清掉，否则 UPDATE 撞主键
    _db.run('DELETE FROM session_pins WHERE machine_id = ? AND session_id = ?', [machineId, newId]);
    _db.run('UPDATE session_pins SET session_id = ? WHERE machine_id = ? AND session_id = ?', [newId, machineId, oldId]);
    save();
  }
  return affected;
}

/**
 * 会话被停掉 / 删除：清掉所有人对它的置顶。
 * 不清的话，以后这台机器上再建一个同名 zmx 会话，会一出现就挂在置顶组里。
 * @returns {string[]} 受影响的用户名
 */
function sessionPins(machineId, sessionId) {
  const k = key(machineId, sessionId);
  return [...pinsByUser].filter(([, mine]) => mine.has(k))
    .map(([username, mine]) => ({ username, at: mine.get(k) }));
}

function removeSession(machineId, sessionId, expected = sessionPins(machineId, sessionId)) {
  const affected = expected.filter(p => pinnedAt(p.username, machineId, sessionId) === p.at);
  if (_db && affected.length) {
    for (const p of affected) _db.run('DELETE FROM session_pins WHERE username = ? AND machine_id = ? AND session_id = ?', [p.username, machineId, sessionId]);
    try { save(); } catch (error) {
      for (const p of affected) _db.run('INSERT OR REPLACE INTO session_pins (username, machine_id, session_id, pinned_at) VALUES (?, ?, ?, ?)', [p.username, machineId, sessionId, p.at]);
      throw error;
    }
  }
  for (const { username } of affected) {
    const mine = pinsByUser.get(username);
    mine.delete(key(machineId, sessionId));
    if (!mine.size) pinsByUser.delete(username);
  }
  return affected.map(p => p.username);
}

function saveStop(id, record) {
  function apply(value) {
    if (value) _db.run('INSERT OR REPLACE INTO session_stops (id, record) VALUES (?, ?)', [id, JSON.stringify(value)]);
    else _db.run('DELETE FROM session_stops WHERE id = ?', [id]);
  }
  if (_db) {
    apply(record);
    try { save(); } catch (error) { apply(stops.get(id)); throw error; }
  }
  if (record) stops.set(id, record);
  else stops.delete(id);
}

function pendingStops(machineId) {
  return [...stops.values()].filter(stop => stop.machineId === machineId);
}

/** 测试用：清空内存缓存并解绑 db（不动库里的数据）。 */
function _resetForTest() {
  pinsByUser.clear();
  stops.clear();
  hiddenBySession.clear();
  _db = null;
  _saveDb = null;
}

module.exports = { init, hiddenFromNeedsYou, setNeedsYouHidden, hiddenSnapshot, clearHidden, pinnedAt, pinnedSessions, pin, unpin, renameSession, removeSession, sessionPins, saveStop, pendingStops, _resetForTest };
