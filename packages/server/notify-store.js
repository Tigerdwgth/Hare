// packages/server/notify-store.js
// 手机 / 飞书通知的设置（docs/notifications.md）：每个用户一份 ——
//   kinds    推哪几种：permission（等你确认）、done（做完了）、ask（agent 在问你）
//   feishu   飞书群自定义机器人 { webhook, secret, origin }；origin = 保存时页面的地址，卡片按钮据此打开 Dashboard
//   push     各设备的 Web Push 订阅 { endpoint, keys: { p256dh, auth }, base, ua, createdAt }；
//            base = 订阅时页面的入口（https://…/m 或 https://…/），点通知打开它
// 与置顶（session-pins.js）同一个读写模型：同步内存缓存做读，写入时同步改缓存并落盘到 users.db；
// 未 init 时（单元测试）只用缓存，不落盘。
//
// VAPID 密钥对（Web Push 的服务端身份）也存在这里：第一次 init 时生成并落盘，之后一直用同一对 ——
// 换了它，所有设备已有的订阅都会被推送服务拒绝。

const { createHash } = require('node:crypto');
const webpush = require('web-push');
// 推送订阅地址与飞书 webhook 的白名单（relay 之后会向它们发 POST，见 outbound-guard.mts 开头）
const outbound = require('./outbound-guard.mts');

const KINDS = ['permission', 'done', 'ask'];
const MAX_DEVICES = 10;
// 飞书 webhook 的路径形状；主机名由 outbound-guard 的白名单管（open.feishu.cn / open.larksuite.com + HARE_FEISHU_EXTRA_HOSTS）
const FEISHU_HOOK_PATH = /^\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{8,64}$/;
const MAX_SECRET = 128;
const MAX_UA = 200;
const B64URL = /^[A-Za-z0-9_-]+={0,2}$/;

let _db = null;
let _saveDb = null;
let _vapid = null;
const byUser = new Map();   // username → settings

function defaults() {
  return { kinds: { permission: true, done: true, ask: true }, feishu: null, push: [] };
}

function writeSettings(changes) {
  _db.run('BEGIN');
  try {
    for (const username of changes.keys()) _db.run('DELETE FROM notify_devices WHERE username = ?', [username]);
    for (const [username, settings] of changes) {
      if (!settings) {
        _db.run('DELETE FROM notify_settings WHERE username = ?', [username]);
        continue;
      }
      const { push, ...prefs } = settings;
      _db.run('INSERT OR REPLACE INTO notify_settings (username, data) VALUES (?, ?)', [username, JSON.stringify(prefs)]);
      for (const { endpoint, ...device } of push) {
        _db.run('INSERT INTO notify_devices (endpoint, username, data) VALUES (?, ?, ?)', [endpoint, username, JSON.stringify(device)]);
      }
    }
    _db.run('COMMIT');
  } catch (error) {
    _db.run('ROLLBACK');
    throw error;
  }
}

function publish(changes) {
  if (_db) {
    writeSettings(changes);
    try {
      _saveDb(_db);
    } catch (error) {
      writeSettings(new Map([...changes.keys()].map(u => [u, byUser.get(u)])));
      throw error;
    }
  }
  for (const [username, settings] of changes) byUser.set(username, settings);
}

async function init() {
  const { getDb, saveDb } = require('./auth');
  _saveDb = saveDb;
  _db = await getDb();
  byUser.clear();
  if (!_db.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notify_devices'").length) {
    // A legacy endpoint attached to multiple accounts has no confirmed owner. Enabling push claims it again.
    _db.run(`BEGIN;
      CREATE TABLE notify_devices (endpoint TEXT PRIMARY KEY NOT NULL, username TEXT NOT NULL, data TEXT NOT NULL);
      INSERT INTO notify_devices
        SELECT json_extract(d.value, '$.endpoint'), s.username, json_remove(d.value, '$.endpoint')
        FROM notify_settings s, json_each(s.data, '$.push') d
        GROUP BY json_extract(d.value, '$.endpoint') HAVING count(DISTINCT s.username) = 1
        ORDER BY json_extract(d.value, '$.createdAt');
      UPDATE notify_settings SET data = json_remove(data, '$.push');
      COMMIT`);
    _saveDb(_db);
  }
  for (const [username, data] of (_db.exec('SELECT username, data FROM notify_settings')[0]?.values || [])) {
    byUser.set(username, { ...defaults(), ...JSON.parse(data) });
  }
  for (const [username, endpoint, data] of (_db.exec('SELECT username, endpoint, data FROM notify_devices ORDER BY rowid')[0]?.values || [])) {
    byUser.get(username).push.push({ endpoint, ...JSON.parse(data) });
  }
  for (const [username, settings] of byUser) byUser.set(username, dropDisallowed(username, settings));
  const row = _db.exec("SELECT value FROM server_keys WHERE name = 'vapid'")[0]?.values?.[0];
  if (row) {
    _vapid = JSON.parse(row[0]);
  } else {
    _vapid = webpush.generateVAPIDKeys();
    _db.run("INSERT INTO server_keys (name, value) VALUES ('vapid', ?)", [JSON.stringify(_vapid)]);
    _saveDb(_db);
  }
  return byUser.size;
}

/**
 * 白名单收紧之前存下的订阅 / webhook：载入时从内存里滤掉并记一行日志（库里原样留着，下次这个用户改设置时才写回），
 * 不让 relay 因此起不来。发送前 outbound-guard 还会再查一次。
 */
function dropDisallowed(username, settings) {
  const push = settings.push.filter(d => outbound.checkUrl(d.endpoint, 'push').ok);
  if (push.length !== settings.push.length) {
    const hosts = settings.push.filter(d => !push.includes(d)).map(d => outbound.checkUrl(d.endpoint, 'push').host || '?');
    console.warn(`[notify] ${username}：${hosts.length} 个推送订阅不是已知的推送服务（${[...new Set(hosts)].join('、')}），不再给它们发`);
  }
  let feishu = settings.feishu;
  if (feishu && !feishuWebhookOk(feishu.webhook)) {
    console.warn(`[notify] ${username}：飞书 webhook 不是官方地址（${outbound.checkUrl(feishu.webhook, 'feishu').host || '?'}），不再给它发`);
    feishu = null;
  }
  return { ...settings, push, feishu };
}

function feishuWebhookOk(webhook) {
  const v = outbound.checkUrl(webhook, 'feishu');
  return v.ok && FEISHU_HOOK_PATH.test(v.url.pathname) && !v.url.search && !v.url.hash;
}

/** 单元测试：不落盘，给一对新密钥。 */
function _resetForTest() {
  _db = null;
  byUser.clear();
  _vapid = webpush.generateVAPIDKeys();
}

function vapidKeys() {
  return _vapid;
}

/**
 * 这套数据的编号，手机 App 用它认出几个网址其实是同一个服务器。取自 VAPID 公钥：它在 users.db 里，随集群同步、
 * 随备份恢复，生成后不再变。只是编号，不能用来证明身份。没 init 时（单元测试）为 null。
 */
function serverId() {
  return _vapid && createHash('sha256').update(_vapid.publicKey).digest('base64url').slice(0, 16);
}

function get(username) {
  return byUser.get(username) || defaults();
}

function mutate(username, fn) {
  const cur = structuredClone(get(username));
  fn(cur);
  publish(new Map([[username, cur]]));
  return cur;
}

/** 设置里给浏览器看的样子：飞书 webhook 只露尾巴，密钥不出服务器。 */
function publicView(username) {
  const s = get(username);
  return {
    vapidPublicKey: _vapid?.publicKey || null,
    kinds: { ...s.kinds },
    feishu: s.feishu ? { webhookTail: s.feishu.webhook.slice(-6), signed: !!s.feishu.secret, origin: s.feishu.origin } : null,
    devices: s.push.map(d => ({ endpoint: d.endpoint, base: d.base, ua: d.ua, createdAt: d.createdAt })),
  };
}

/** @returns {string|null} 错误信息 */
function setKinds(username, kinds) {
  if (!kinds || typeof kinds !== 'object') return 'kinds 必须是对象';
  const next = {};
  for (const k of KINDS) {
    if (k in kinds && typeof kinds[k] !== 'boolean') return `kinds.${k} 必须是 true / false`;
    next[k] = k in kinds ? kinds[k] : get(username).kinds[k];
  }
  mutate(username, s => { s.kinds = next; });
  return null;
}

function checkOrigin(origin) {
  if (typeof origin !== 'string') return null;
  try {
    const u = new URL(origin);
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === origin ? origin : null;
  } catch { return null; }
}

/**
 * @returns {string|{code: string, error: string, params: object}|null} 错误：字符串（旧的、还没带 code 的），或带 code 的对象
 */
function setFeishu(username, { webhook, secret, origin }) {
  if (typeof webhook !== 'string' || !feishuWebhookOk(webhook.trim())) {
    const host = typeof webhook === 'string' ? outbound.checkUrl(webhook.trim(), 'feishu').host : '';
    return {
      code: 'feishu_webhook_not_allowed', params: { host },
      error: 'webhook 须是飞书 / Lark 群机器人地址（https://open.feishu.cn/open-apis/bot/v2/hook/… 或 https://open.larksuite.com/…）',
    };
  }
  if (secret != null && (typeof secret !== 'string' || secret.length > MAX_SECRET)) return `签名密钥须是不超过 ${MAX_SECRET} 字的字符串`;
  const o = checkOrigin(origin);
  if (!o) return 'origin 须是页面地址（如 https://host）';
  mutate(username, s => { s.feishu = { webhook: webhook.trim(), secret: secret ? secret.trim() : '', origin: o }; });
  return null;
}

function clearFeishu(username) {
  mutate(username, s => { s.feishu = null; });
}

/**
 * @returns {string|{code: string, error: string, params: object}|null} 错误：字符串（旧的、还没带 code 的），或带 code 的对象
 */
function addDevice(username, { subscription, base, ua }, now = Date.now()) {
  const sub = subscription;
  if (!sub || typeof sub.endpoint !== 'string') return 'subscription.endpoint 无效';
  const v = outbound.checkUrl(sub.endpoint, 'push');
  if (!v.ok) {
    return {
      code: 'push_endpoint_not_allowed', params: { host: v.host },
      error: `推送订阅地址被拒（${v.host || sub.endpoint.slice(0, 80)}）：${outbound.REASON_TEXT[v.reason]}。只收已知推送服务的 https 地址`,
    };
  }
  if (!sub.keys || !B64URL.test(sub.keys.p256dh || '') || !B64URL.test(sub.keys.auth || '')) return 'subscription.keys 无效';
  let b;
  try { b = new URL(base); } catch { return 'base 须是页面地址'; }
  // 推送订阅只在安全上下文里拿得到，base 一定是 https（localhost 开发除外）
  if (b.protocol !== 'https:' && b.hostname !== 'localhost') return 'base 须是 https 地址';
  bindDevice(username, {
    endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
    base: `${b.origin}${b.pathname}`, ua: typeof ua === 'string' ? ua.slice(0, MAX_UA) : '', createdAt: now,
  });
  return null;
}

function bindDevice(username, device) {
  const changes = new Map();
  for (const [owner, settings] of byUser) {
    if (owner !== username && settings.push.some(d => d.endpoint === device.endpoint)) {
      changes.set(owner, { ...settings, push: settings.push.filter(d => d.endpoint !== device.endpoint) });
    }
  }
  const current = get(username);
  const push = current.push.filter(d => d.endpoint !== device.endpoint);
  push.push(device);
  changes.set(username, { ...current, push: push.slice(-MAX_DEVICES) });
  publish(changes);
}

/** Transfer an existing enrollment when this browser presents its matching subscription keys. */
function transferEnrolledDevice(username, subscription) {
  if (!subscription?.keys) return;
  for (const [owner, settings] of byUser) {
    const device = settings.push.find(d => d.endpoint === subscription.endpoint);
    if (!device) continue;
    if (owner !== username && device.keys.auth === subscription.keys.auth && device.keys.p256dh === subscription.keys.p256dh) {
      bindDevice(username, device);
    }
    return;
  }
}

/** @returns {boolean} 有没有删掉 */
function removeDevice(username, endpoint) {
  if (!get(username).push.some(d => d.endpoint === endpoint)) return false;
  mutate(username, s => { s.push = s.push.filter(d => d.endpoint !== endpoint); });
  return true;
}

module.exports = {
  KINDS, FEISHU_HOOK_PATH, init, _resetForTest, vapidKeys, serverId, get, publicView, mutate,
  setKinds, setFeishu, clearFeishu, addDevice, removeDevice, transferEnrolledDevice,
};
