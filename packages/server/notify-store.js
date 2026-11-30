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

const webpush = require('web-push');

const KINDS = ['permission', 'done', 'ask'];
const MAX_DEVICES = 10;
const FEISHU_WEBHOOK = /^https:\/\/open\.(feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{8,64}$/;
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

function save(username) {
  if (!_db) return;
  _db.run('INSERT OR REPLACE INTO notify_settings (username, data) VALUES (?, ?)', [username, JSON.stringify(byUser.get(username))]);
  _saveDb(_db);
}

async function init() {
  const { getDb, saveDb } = require('./auth');
  _saveDb = saveDb;
  _db = await getDb();
  byUser.clear();
  for (const [username, data] of (_db.exec('SELECT username, data FROM notify_settings')[0]?.values || [])) {
    byUser.set(username, { ...defaults(), ...JSON.parse(data) });
  }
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

/** 单元测试：不落盘，给一对新密钥。 */
function _resetForTest() {
  _db = null;
  byUser.clear();
  _vapid = webpush.generateVAPIDKeys();
}

function vapidKeys() {
  return _vapid;
}

function get(username) {
  return byUser.get(username) || defaults();
}

function mutate(username, fn) {
  const cur = structuredClone(get(username));
  fn(cur);
  byUser.set(username, cur);
  save(username);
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

/** @returns {string|null} 错误信息 */
function setFeishu(username, { webhook, secret, origin }) {
  if (typeof webhook !== 'string' || !FEISHU_WEBHOOK.test(webhook.trim())) {
    return 'webhook 须是飞书群机器人地址（https://open.feishu.cn/open-apis/bot/v2/hook/…）';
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

/** @returns {string|null} 错误信息 */
function addDevice(username, { subscription, base, ua }, now = Date.now()) {
  const sub = subscription;
  if (!sub || typeof sub.endpoint !== 'string' || !sub.endpoint.startsWith('https://') || sub.endpoint.length > 2048) {
    return 'subscription.endpoint 无效';
  }
  if (!sub.keys || !B64URL.test(sub.keys.p256dh || '') || !B64URL.test(sub.keys.auth || '')) return 'subscription.keys 无效';
  let b;
  try { b = new URL(base); } catch { return 'base 须是页面地址'; }
  // 推送订阅只在安全上下文里拿得到，base 一定是 https（localhost 开发除外）
  if (b.protocol !== 'https:' && b.hostname !== 'localhost') return 'base 须是 https 地址';
  mutate(username, s => {
    s.push = s.push.filter(d => d.endpoint !== sub.endpoint);
    s.push.push({
      endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      base: `${b.origin}${b.pathname}`, ua: typeof ua === 'string' ? ua.slice(0, MAX_UA) : '', createdAt: now,
    });
    if (s.push.length > MAX_DEVICES) s.push.splice(0, s.push.length - MAX_DEVICES);
  });
  return null;
}

/** @returns {boolean} 有没有删掉 */
function removeDevice(username, endpoint) {
  if (!get(username).push.some(d => d.endpoint === endpoint)) return false;
  mutate(username, s => { s.push = s.push.filter(d => d.endpoint !== endpoint); });
  return true;
}

module.exports = {
  KINDS, FEISHU_WEBHOOK, init, _resetForTest, vapidKeys, get, publicView, mutate,
  setKinds, setFeishu, clearFeishu, addDevice, removeDevice,
};
