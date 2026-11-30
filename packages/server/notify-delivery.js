// packages/server/notify-delivery.js
// 把一条会话通知（session-notifier.js 判出来的「等你确认 / 做完了 / 在问你」）发到这个用户配的通道：
//   · Web Push：每台订阅过的设备一条（web-push 库加密 + VAPID 签名，推送服务由浏览器决定：
//     iPhone 是 *.push.apple.com，Chrome 是 fcm.googleapis.com，Firefox 是 push.services.mozilla.com）；
//     推送服务回 404 / 410 = 这个订阅已经没了（卸载 / 撤销权限），从设置里删掉。
//   · 飞书群自定义机器人：一张卡片，两个按钮（手机打开 /m、电脑打开 /）。机器人的卡片只支持跳转链接，不支持回调。
// 通知只说「哪个会话、什么状态」，不带任何对话或问题内容（与菜单栏状态灯同一条规矩）。
// 两条通道的目的地址都是用户提交的：发之前一律经 outbound-guard（白名单 + 拒绝内网地址 + 按检查过的地址连接 + 不跟随跳转）。

const crypto = require('node:crypto');
const webpush = require('web-push');
const store = require('./notify-store');
const { runningSessionTitle, shortMachineId } = require('./session-phase');
const notify = require('./i18n/notify.mts');
const outbound = require('./outbound-guard.mts');

const FEISHU_TEMPLATE = { permission: 'red', done: 'green', ask: 'red', test: 'blue' };
const PUSH_TTL_S = 3600;          // 一小时没送到（手机关机）就不送了：过时的「做完了」没有意义
const PUSH_TIMEOUT_MS = 10_000;
const FEISHU_TIMEOUT_MS = 8_000;
const GONE = new Set([404, 410]);

/** 深链接，与 frontend/src/deep-link.js buildOpenUrl 同一格式（?open=machineId::sessionId）。 */
function openUrl(base, machineId, sessionId) {
  const url = new URL(base);
  if (machineId) url.searchParams.set('open', `${machineId}::${sessionId}`);
  return url.toString();
}

/** 同一会话的新通知顶掉推送服务里还没送达的旧通知（Topic 头最多 32 个 base64url 字符）。 */
function topicOf(machineId, sessionId) {
  return crypto.createHash('sha256').update(`${machineId}::${sessionId}`).digest('base64url').slice(0, 32);
}

/** 标题 / 正文的键：按通知种类挑。 */
const TITLE_KEY = { permission: 'title.permission', done: 'title.done', ask: 'title.ask' };
const BODY_KEY = { permission: 'body.view', done: 'body.view', ask: 'body.ask' };
// 状态的中文叫法（历史导出，别的模块没再用；留着兼容旧的 import）。
const KIND_LABEL = { permission: '等你确认', done: '做完了', ask: '在问你' };

/**
 * 收件人的界面语言（users.language）。只在通知里存 'zh-CN' / 'en' 或 null（没设过），
 * 其余值一律回落中文 —— 通知正文没有别的语言可选。读不到（relay 没起库）也按中文。
 */
async function userLocale(username) {
  try {
    const { getProfile } = require('./auth');
    const profile = await getProfile(username);
    return profile?.language === 'en' ? 'en' : 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

/**
 * @param event { kind, machineId, sessionId, cwd }；kind = 'test' 时是设置页里点的「发一条试试」
 * @param locale 收件人的语言（'zh-CN' / 'en'）
 */
function describe(event, locale = 'zh-CN') {
  if (event.kind === 'test') return { title: notify.t(locale, 'test.title'), body: notify.t(locale, 'test.body') };
  const name = runningSessionTitle({ sessionId: event.sessionId, cwd: event.cwd });
  const machine = shortMachineId(event.machineId);
  return { title: notify.t(locale, TITLE_KEY[event.kind], { name }), body: notify.t(locale, BODY_KEY[event.kind], { machine }) };
}

async function sendPush(device, event, locale) {
  const { title, body } = describe(event, locale);
  const { agent } = await outbound.prepare(device.endpoint, 'push');
  const vapid = store.vapidKeys();
  const payload = {
    title, body, kind: event.kind,
    tag: event.machineId ? `${event.machineId}::${event.sessionId}` : 'hare-test',
    url: openUrl(device.base, event.machineId, event.sessionId),
  };
  await webpush.sendNotification({ endpoint: device.endpoint, keys: device.keys }, JSON.stringify(payload), {
    vapidDetails: { subject: new URL(device.base).origin, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
    TTL: PUSH_TTL_S,
    urgency: 'high',
    ...(event.machineId ? { topic: topicOf(event.machineId, event.sessionId) } : {}),
    timeout: PUSH_TIMEOUT_MS,
    agent,
  });
}

/** 飞书签名校验：key = `${timestamp}\n${secret}`，对空串做 HmacSHA256，再 Base64（timestamp 单位秒）。 */
function feishuSign(secret, timestamp) {
  return crypto.createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
}

function feishuCard(cfg, event, locale = 'zh-CN') {
  const { title, body } = describe(event, locale);
  const button = (text, base, type) => ({
    tag: 'button', type, text: { tag: 'plain_text', content: text },
    behaviors: [{ type: 'open_url', default_url: openUrl(base, event.machineId, event.sessionId) }],
  });
  return {
    schema: '2.0',
    header: { title: { tag: 'plain_text', content: title }, template: FEISHU_TEMPLATE[event.kind] },
    body: {
      elements: [
        { tag: 'markdown', content: body },
        button(notify.t(locale, 'button.mobile'), `${cfg.origin}/m`, 'primary'),
        button(notify.t(locale, 'button.desktop'), `${cfg.origin}/`, 'default'),
      ],
    },
  };
}

async function sendFeishu(cfg, event, { now = Date.now, locale = 'zh-CN' } = {}) {
  const msg = { msg_type: 'interactive', card: feishuCard(cfg, event, locale) };
  if (cfg.secret) {
    const timestamp = String(Math.floor(now() / 1000));
    Object.assign(msg, { timestamp, sign: feishuSign(cfg.secret, timestamp) });
  }
  const res = await outbound.post(cfg.webhook, 'feishu', {
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(msg), timeoutMs: FEISHU_TIMEOUT_MS,
  });
  let data = null;
  try { data = JSON.parse(res.text); } catch { /* 下面按 HTTP 状态报 */ }
  if (res.status < 200 || res.status >= 300 || !data || data.code !== 0) {
    throw new Error(data ? `飞书返回 ${data.code}：${data.msg}` : `飞书返回 HTTP ${res.status}`);
  }
}

/**
 * 发给一个用户。channel 限定只发某个通道（设置页的测试按钮）；不给 = 按设置发全部通道。
 * @returns {Promise<{channel: 'push'|'feishu', endpoint?: string, ok: boolean, error?: string}[]>}
 */
async function deliver(username, event, { channel, endpoint, now } = {}) {
  const locale = await userLocale(username);
  const s = store.get(username);
  if (event.kind !== 'test' && !s.kinds[event.kind]) return [];
  const jobs = [];
  if (!channel || channel === 'push') {
    for (const d of s.push) {
      if (endpoint && d.endpoint !== endpoint) continue;
      jobs.push(sendPush(d, event, locale).then(() => ({ channel: 'push', endpoint: d.endpoint, ok: true }), (e) => {
        if (GONE.has(e.statusCode)) store.removeDevice(username, d.endpoint);
        return { channel: 'push', endpoint: d.endpoint, ok: false, error: e.statusCode ? `推送服务返回 ${e.statusCode}` : e.message, gone: GONE.has(e.statusCode) };
      }));
    }
  }
  if ((!channel || channel === 'feishu') && s.feishu) {
    jobs.push(sendFeishu(s.feishu, event, { now, locale }).then(() => ({ channel: 'feishu', ok: true }), e => ({ channel: 'feishu', ok: false, error: e.message })));
  }
  const results = await Promise.all(jobs);
  for (const r of results) {
    if (!r.ok) console.warn(`[notify] ${username} ${r.channel} 发送失败${r.endpoint ? `（${new URL(r.endpoint).host}）` : ''}：${r.error}`);
  }
  return results;
}

module.exports = { KIND_LABEL, deliver, describe, openUrl, feishuSign, feishuCard, sendFeishu, topicOf };
