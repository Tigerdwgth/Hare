// packages/server/tests/notify.test.js
// 手机 / 飞书通知（docs/notifications.md）的真实链路：真 relay + 真开发机 WS 协议 + 真 HTTP 设置接口 + 真 sql.js 库、
// 真 web-push 库加密签名。推送服务与飞书服务器各用一个本机服务端扮演：
//  · 推送服务（HTTPS，自签证书）按 RFC 8291 用设备私钥**真解密**消息体、按 RFC 8292 用公钥**真验** VAPID 签名；
//  · 飞书（同样 HTTPS）按官方文档的算法重算签名比对，回官方格式的 { code, msg }。
// 两者都经 outbound-guard 的公开配置放行（helpers/local-https.mts：追加 localhost:<端口>、允许回环、信任这张证书）。
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const https = require('node:https');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ece = require('http_ece');
const WebSocket = require('ws');
const { makeCert, allowLocal } = require('./helpers/local-https.mts');
const { startRelay, waitFor, sleep, S } = require('./helpers/test-relay');

let h;
let push;          // 本机推送服务
let store;
let delivery;
let cert;          // 本机推送服务 / 飞书服务端共用的自签证书
let restoreOutbound;
const ORIGIN = 'https://hare.example.ts.net';

/** 一台「设备」：浏览器 PushManager.subscribe 生成的那对密钥（P-256 + 16 字节 auth）。 */
function makeDevice(name) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16).toString('base64url');
  return {
    ecdh, auth,
    subscription: { endpoint: `https://localhost:${push.port}/push/${name}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth } },
  };
}

/** 推送服务收到的请求：验 VAPID（JWT ES256 + k=公钥），用设备私钥解密，返回 { claims, payload, headers }。 */
function openPush(req, device) {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(req.headers.authorization || '');
  assert.ok(m, `Authorization 应是 vapid t=…, k=…：${req.headers.authorization}`);
  const [jwtHeader, jwtClaims, sig] = m[1].split('.');
  const pub = Buffer.from(m[2], 'base64url');
  const key = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(crypto.verify('sha256', Buffer.from(`${jwtHeader}.${jwtClaims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), 'VAPID 签名验不过');
  assert.strictEqual(m[2], store.vapidKeys().publicKey, 'k= 是服务端 VAPID 公钥');
  const claims = JSON.parse(Buffer.from(jwtClaims, 'base64url'));
  assert.strictEqual(req.headers['content-encoding'], 'aes128gcm');
  const plain = ece.decrypt(req.body, { version: 'aes128gcm', privateKey: device.ecdh, authSecret: device.auth });
  return { claims, payload: JSON.parse(plain.toString('utf8')), headers: req.headers };
}

before(async () => {
  // 推送服务：自签证书，经 outbound-guard 的配置信任它（relay 发推送用的是 outbound-guard 给的 Agent，不是 https.globalAgent）
  const pair = makeCert(['localhost']);
  cert = pair.cert;
  push = { requests: [], status: new Map(), headers: new Map() };
  push.server = https.createServer(pair, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      req.body = Buffer.concat(chunks);
      push.requests.push(req);
      res.writeHead(push.status.get(req.url) || 201, push.headers.get(req.url) || {}).end();
    });
  });
  await new Promise(r => push.server.listen(0, '127.0.0.1', r));
  push.port = push.server.address().port;
  push.pair = pair;
  restoreOutbound = allowLocal({ push: [push.port] }, cert);

  h = await startRelay({ users: [['alice', 'pw-alice'], ['bob', 'pw-bob']], machines: ['m1'] });
  store = require('../notify-store');
  delivery = require('../notify-delivery');
  await store.init();
});

after(async () => {
  restoreOutbound();
  await h.stop();
  push.server.close();
});

test('switching accounts transfers a push subscription persistently and logout removes it', async () => {
  const { subscription } = makeDevice('shared-browser');
  const body = { subscription, base: 'https://relay.example.com/' };
  for (const username of ['alice', 'bob']) {
    const res = await h.request('POST', '/api/notify/devices', { token: h.jwts[username], body });
    assert.equal(res.status, 200);
  }
  await store.init();
  assert.equal(store.get('alice').push.length, 0);
  assert.deepEqual(store.get('bob').push.map(d => d.endpoint), [subscription.endpoint]);
  const res = await h.request('DELETE', '/api/notify/devices', { token: h.jwts.bob, body: { endpoint: subscription.endpoint } });
  assert.equal(res.status, 200);
  await store.init();
  assert.deepEqual(store.get('bob').push, []);
});

test('legacy notification settings retain exclusive devices and release ambiguously owned endpoints on disk', async () => {
  const SQL = await require('sql.js')();
  const db = new SQL.Database();
  const file = path.join(h.dataDir, 'legacy-notify.db');
  db.run('CREATE TABLE notify_settings (username TEXT PRIMARY KEY, data TEXT NOT NULL)');
  const device = (label) => ({
    ...makeDevice(label).subscription, endpoint: `https://fcm.googleapis.com/fcm/send/${label}`,
    base: 'https://relay.example.com/', ua: '', createdAt: 1,
  });
  const exclusive = device('single'), shared = device('shared');
  const kinds = { permission: true, done: false, ask: true };
  for (const [username, push] of [['alice', [exclusive, shared]], ['bob', [shared]]]) {
    db.run('INSERT INTO notify_settings VALUES (?, ?)', [username, JSON.stringify({ kinds, feishu: null, push })]);
  }
  fs.writeFileSync(file, db.export());
  db.close();
  execFileSync(process.execPath, ['-e', "require('./notify-store').init()"], {
    cwd: path.join(__dirname, '..'), env: { ...process.env, DB_PATH: file },
  });
  const saved = new SQL.Database(fs.readFileSync(file));
  assert.deepEqual(saved.exec('SELECT username, endpoint FROM notify_devices')[0].values, [['alice', exclusive.endpoint]]);
  assert.deepEqual(saved.exec('SELECT data FROM notify_settings')[0].values.map(([prefs]) => JSON.parse(prefs)), [
    { kinds, feishu: null }, { kinds, feishu: null },
  ]);
  saved.close();
});

test('a fresh sign-in transfers a still-enrolled browser device even without reopening notification settings', async () => {
  const { subscription } = makeDevice('signed-in-browser');
  await h.request('POST', '/api/notify/devices', { token: h.jwts.alice, body: { subscription, base: 'https://relay.example.com/m' } });
  const res = await h.request('POST', '/api/login', { body: { username: 'bob', password: 'pw-bob', subscription } });
  assert.equal(res.status, 200);
  assert.deepEqual(store.publicView('alice').devices, []);
  assert.equal(store.publicView('bob').devices[0].endpoint, subscription.endpoint);
  store.removeDevice('bob', subscription.endpoint);
});

test('notification test reports a database error when recipient language cannot be read', async () => {
  const db = await require('../auth').getDb();
  db.run('ALTER TABLE users RENAME COLUMN language TO saved_language');
  try {
    const res = await h.request('POST', '/api/notify/test', { token: h.jwts.alice, body: { channel: 'push' } });
    assert.equal(res.status, 500);
    assert.equal(res.body.code, 'server_internal');
  } finally {
    db.run('ALTER TABLE users RENAME COLUMN saved_language TO language');
  }
});

test('设置接口：只改自己的；飞书地址 / 订阅不合法回 400；webhook 密钥不出服务器', async () => {
  const tok = h.jwts.alice;
  let r = await h.request('GET', '/api/notify', { token: tok });
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(r.body.kinds, { permission: true, done: true, ask: true });
  assert.strictEqual(r.body.vapidPublicKey, store.vapidKeys().publicKey);
  assert.strictEqual((await h.request('GET', '/api/notify')).status, 401);

  r = await h.request('PUT', '/api/notify/kinds', { token: tok, body: { kinds: { done: 'no' } } });
  assert.strictEqual(r.status, 400);
  r = await h.request('PUT', '/api/notify/feishu', { token: tok, body: { webhook: 'https://evil.example/hook/abcdefgh', origin: ORIGIN } });
  assert.strictEqual(r.status, 400);
  r = await h.request('PUT', '/api/notify/feishu', { token: tok, body: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/0123abcd-ef', secret: 's3', origin: `${ORIGIN}/m` } });
  assert.strictEqual(r.status, 400, 'origin 只能是 scheme://host');
  r = await h.request('PUT', '/api/notify/feishu', { token: tok, body: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/0123abcd-ef', secret: 'sec-not-leaked-3', origin: ORIGIN } });
  // 这个地址是假的：断言失败也要立刻删掉，否则后面的用例会真往飞书发请求
  try {
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.feishu, { webhookTail: 'bcd-ef', signed: true, origin: ORIGIN });
    assert.ok(!JSON.stringify(r.body).includes('sec-not-leaked-3'), '密钥不出服务器（密钥写得长一些：两个字符的 s3 会偶尔出现在随机的 VAPID 公钥里）');
    assert.strictEqual((await h.request('GET', '/api/notify', { token: h.jwts.bob })).body.feishu, null, 'bob 看不到 alice 的');
  } finally {
    r = await h.request('DELETE', '/api/notify/feishu', { token: tok });
  }
  assert.strictEqual(r.body.feishu, null);

  r = await h.request('POST', '/api/notify/devices', { token: tok, body: { subscription: { endpoint: 'http://x/y', keys: { p256dh: 'a', auth: 'b' } }, base: `${ORIGIN}/m` } });
  assert.strictEqual(r.status, 400);
  r = await h.request('POST', '/api/notify/devices', { token: tok, body: { subscription: makeDevice('bad').subscription, base: 'http://192.0.2.13:3000/m' } });
  assert.strictEqual(r.status, 400, '推送只在 https 页面拿得到');

});

test('测试推送：真加密、真 VAPID 签名，点开地址是订阅时的入口；设置落盘重启后还在', async () => {
  const dev = makeDevice('alice-phone');
  let r = await h.request('POST', '/api/notify/devices', { token: h.jwts.alice, body: { subscription: dev.subscription, base: `${ORIGIN}/m`, ua: 'iPhone' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.devices.length, 1);
  push.requests.length = 0;
  r = await h.request('POST', '/api/notify/test', { token: h.jwts.alice, body: { channel: 'push', endpoint: dev.subscription.endpoint } });
  assert.strictEqual(r.status, 200, JSON.stringify(r.body));
  assert.deepStrictEqual(r.body.results.map(x => x.ok), [true]);
  const got = openPush(push.requests[0], dev);
  assert.strictEqual(got.payload.title, 'Hare 通知测试');
  assert.strictEqual(got.payload.url, `${ORIGIN}/m`);
  assert.strictEqual(got.claims.aud, `https://localhost:${push.port}`);
  assert.strictEqual(got.claims.sub, ORIGIN);
  assert.ok(got.claims.exp * 1000 > Date.now());
  assert.strictEqual(got.headers.urgency, 'high');

  // 重新从库里载入：订阅与 VAPID 密钥都还在（换了密钥所有订阅都会失效）
  const before = store.vapidKeys().publicKey;
  await store.init();
  assert.strictEqual(store.vapidKeys().publicKey, before);
  assert.strictEqual(store.get('alice').push.length, 1);
  assert.strictEqual((await h.request('POST', '/api/notify/test', { token: h.jwts.bob, body: { channel: 'push' } })).status, 404);
});

test('会话做完了 / 等你确认 / 提问：推给主人；首次见到不推；冷却期内不重复；推送服务回 410 删掉这台设备', async () => {
  const alice = store.get('alice').push[0];
  const dev = { endpoint: alice.endpoint };
  h.owners.setOwner('m1', 'work', 'alice');
  h.owners.setOwner('m1', 'other', 'bob');
  push.requests.length = 0;
  const m1 = await h.machine('m1', [S('work', { isRunning: true, phase: 'running', cwd: '/w/proj' }), S('other', { isRunning: true, phase: 'running' })]);
  await sleep(50);
  assert.strictEqual(push.requests.length, 0, '首次见到的会话不推');

  // 列表从在跑变成不在跑 → 做完了
  await m1.sessions([S('work', { isRunning: false, phase: 'idle', cwd: '/w/proj' }), S('other', { isRunning: false, phase: 'idle' })]);
  await waitFor(() => push.requests.length === 1, '做完了推送');
  const reqDone = push.requests[0];
  assert.strictEqual(reqDone.url, new URL(dev.endpoint).pathname);
  assert.strictEqual(reqDone.headers.topic, delivery.topicOf('m1', 'work'));

  // hook：UserPromptSubmit → PermissionRequest → 等你确认
  m1.send(JSON.stringify({ type: 'hook_event', hookEvent: 'UserPromptSubmit', hookState: 'running', sessionId: 'uuid-1', tmuxSession: 'work' }));
  m1.send(JSON.stringify({ type: 'hook_event', hookEvent: 'PermissionRequest', hookState: 'done', sessionId: 'uuid-1', tmuxSession: 'work' }));
  await waitFor(() => push.requests.length === 2, '等你确认推送');
  // 同一会话第二次「等你确认」在冷却期内：不推
  m1.send(JSON.stringify({ type: 'hook_event', hookEvent: 'UserPromptSubmit', hookState: 'running', sessionId: 'uuid-1', tmuxSession: 'work' }));
  m1.send(JSON.stringify({ type: 'hook_event', hookEvent: 'PermissionRequest', hookState: 'done', sessionId: 'uuid-1', tmuxSession: 'work' }));
  await sleep(80);
  assert.strictEqual(push.requests.length, 2);

  // agent 提问 → 在问你
  m1.send(JSON.stringify({ type: 'hook_event', hookEvent: 'PreToolUse', notificationType: 'ask_user', hookState: 'done', sessionId: 'uuid-1', tmuxSession: 'work' }));
  await waitFor(() => push.requests.length === 3, '提问推送');

  // 关掉「做完了」：再做完不推
  assert.strictEqual((await h.request('PUT', '/api/notify/kinds', { token: h.jwts.alice, body: { kinds: { done: false } } })).status, 200);
  await m1.sessions([S('work', { isRunning: true, phase: 'running', cwd: '/w/proj' }), S('other', { isRunning: false, phase: 'idle' })]);
  await m1.sessions([S('work', { isRunning: false, phase: 'idle', cwd: '/w/proj' }), S('other', { isRunning: false, phase: 'idle' })]);
  await sleep(80);
  assert.strictEqual(push.requests.length, 3);
  assert.strictEqual((await h.request('PUT', '/api/notify/kinds', { token: h.jwts.alice, body: { kinds: { done: true } } })).status, 200);

  // 设备被卸载：推送服务回 410 → 订阅删掉（用一个新会话避开冷却）
  push.status.set(new URL(dev.endpoint).pathname, 410);
  h.owners.setOwner('m1', 'work2', 'alice');
  await m1.sessions([S('work2', { isRunning: true, phase: 'running' })]);
  await m1.sessions([S('work2', { isRunning: false, phase: 'idle' })]);
  await waitFor(() => store.get('alice').push.length === 0, '410 后删掉订阅');
  assert.strictEqual(push.requests.length, 4);
});

test('解密后的通知内容：只有会话名 + 状态 + 机器，点开是这个会话的深链接', async () => {
  const dev = makeDevice('alice-2');
  await h.request('POST', '/api/notify/devices', { token: h.jwts.alice, body: { subscription: dev.subscription, base: `${ORIGIN}/m` } });
  h.owners.setOwner('m1', 'cc-1712345678', 'alice');
  push.requests.length = 0;
  const m1 = h.sockets.find(ws => ws.machineId === 'm1');
  await m1.sessions([S('cc-1712345678', { isRunning: true, phase: 'running', cwd: '/home/a/hare-proj' })]);
  await m1.sessions([S('cc-1712345678', { isRunning: false, phase: 'idle', cwd: '/home/a/hare-proj' })]);
  await waitFor(() => push.requests.length === 1, '推送');
  const { payload } = openPush(push.requests[0], dev);
  assert.deepStrictEqual(payload, {
    title: 'hare-proj 已完成', body: 'm1 · 点开查看', kind: 'done', tag: 'm1::cc-1712345678',
    url: `${ORIGIN}/m?open=${encodeURIComponent('m1::cc-1712345678')}`,
  });
});

test('会话标题不进任何通知：推送、飞书卡片、App 清单里都只有原来的名字', async () => {
  // agent 生成的标题概括的是用户的提问。两层都查：函数自己不读这几个字段；真链路上带着标题的会话走完三种状态也不漏
  const SECRET = '给客户报价涨三成';
  const sid = 'new-claude-1766490001234';
  const row = { title: SECRET, titleSource: 'auto', agentTitle: SECRET, conversationTitle: SECRET, cwd: '/home/a/hare-proj' };
  for (const kind of ['permission', 'done', 'ask']) for (const locale of ['zh-CN', 'en']) {
    const event = { ...row, kind, machineId: 'm1', sessionId: sid };
    assert.match(delivery.describe(event, locale).title, /^hare-proj /);
    assert.doesNotMatch(JSON.stringify([delivery.describe(event, locale), delivery.feishuCard({ origin: ORIGIN }, event, locale)]), new RegExp(SECRET));
  }

  const cards = [];
  const feishu = https.createServer(push.pair, (req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => { cards.push(raw); res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"code":0}'); });
  });
  await new Promise(r => feishu.listen(0, '127.0.0.1', r));
  const restore = allowLocal({ push: [push.port], feishu: [feishu.address().port] }, cert);
  const app = new WebSocket(`ws://127.0.0.1:${h.port}/api/notify/ws`, { headers: { authorization: `Bearer ${h.jwts.bob}` } });
  h.sockets.push(app);
  const snapshots = [];
  app.on('message', d => snapshots.push(d.toString()));
  try {
    const dev = makeDevice('bob-titles');
    await h.request('POST', '/api/notify/devices', { token: h.jwts.bob, body: { subscription: dev.subscription, base: `${ORIGIN}/m` } });
    const saved = await h.request('PUT', '/api/notify/feishu', { token: h.jwts.bob,
      body: { webhook: `https://localhost:${feishu.address().port}/open-apis/bot/v2/hook/titles-0001`, origin: ORIGIN } });
    assert.strictEqual(saved.status, 200, JSON.stringify(saved.body));
    h.owners.setOwner('m1', sid, 'bob');
    push.requests.length = 0;
    const m1 = h.sockets.find(ws => ws.machineId === 'm1');
    const report = (phase) => m1.sessions([S(sid, { ...row, isRunning: phase === 'running', phase })]);
    const reached = async (n, status) => {
      await waitFor(() => push.requests.length === n && cards.length === n, `第 ${n} 条推送和卡片`);
      await waitFor(() => snapshots.at(-1)?.includes(`hare-proj ${status}`), `App 清单：${status}`);
    };
    await report('running');
    await report('idle');
    await reached(1, '已完成');
    await report('running');
    await report('waiting');
    await reached(2, '等你确认');
    await report('running');
    m1.send(JSON.stringify({ type: 'hook_event', hookEvent: 'PreToolUse', notificationType: 'ask_user', hookState: 'done', sessionId: sid, tmuxSession: sid }));
    await reached(3, '等你回答');
    const sent = [...push.requests.map(r => JSON.stringify(openPush(r, dev).payload)), ...cards, ...snapshots];
    assert.ok(h.relay.machines.get('m1').sessions[0].title === SECRET, '列表里确实带着标题');
    for (const text of sent) assert.doesNotMatch(text, new RegExp(SECRET));
  } finally {
    app.close();
    restore();
    feishu.close();
  }
});

test('飞书：签名按官方算法、卡片只有会话名与跳转按钮；飞书回错误码时报出来', async () => {
  const got = [];
  let reply = { code: 0, msg: 'success', data: {} };
  const srv = https.createServer(push.pair, (req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => { got.push({ headers: req.headers, body: JSON.parse(raw) }); res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply)); });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const restore = allowLocal({ push: [push.port], feishu: [srv.address().port] }, cert);
  try {
    const cfg = { webhook: `https://localhost:${srv.address().port}/open-apis/bot/v2/hook/x`, secret: 'sec-1', origin: ORIGIN };
    const now = () => 1_700_000_000_123;
    await delivery.sendFeishu(cfg, { kind: 'permission', machineId: 'gpu-node-05.x.ts.net', sessionId: 'fix-bug', cwd: '/w' }, { now });
    const { body } = got[0];
    assert.strictEqual(body.timestamp, '1700000000');
    const expect = crypto.createHmac('sha256', `1700000000\nsec-1`).update(Buffer.alloc(0)).digest('base64');
    assert.strictEqual(body.sign, expect);
    assert.strictEqual(body.msg_type, 'interactive');
    assert.strictEqual(body.card.header.title.content, 'fix-bug 等你确认');
    assert.strictEqual(body.card.header.template, 'red');
    const [md, phone, desk] = body.card.body.elements;
    assert.strictEqual(md.content, 'gpu-node-05 · 点开查看');
    assert.strictEqual(phone.behaviors[0].default_url, `${ORIGIN}/m?open=${encodeURIComponent('gpu-node-05.x.ts.net::fix-bug')}`);
    assert.strictEqual(desk.behaviors[0].default_url, `${ORIGIN}/?open=${encodeURIComponent('gpu-node-05.x.ts.net::fix-bug')}`);

    reply = { code: 19021, msg: 'sign match fail or timestamp is not within one hour from current time' };
    await assert.rejects(delivery.sendFeishu(cfg, { kind: 'test' }), /飞书返回 19021/);
    // 没配密钥：不带 timestamp / sign
    reply = { code: 0, msg: 'success' };
    await delivery.sendFeishu({ ...cfg, secret: '' }, { kind: 'done', machineId: 'm1', sessionId: 's', cwd: '' });
    assert.ok(!('sign' in got[2].body) && !('timestamp' in got[2].body));
  } finally {
    restore();
    srv.close();
  }
});

// ── 目的地址的守门（outbound-guard.mts，docs/notifications.md 第 6 节）──────────────

test('设置接口：推送订阅不是已知推送服务、飞书 webhook 不是官方域名 → 400 + code（中英词条按 code 渲染）', async () => {
  const tok = h.jwts.alice;
  const sub = (endpoint) => ({ subscription: { endpoint, keys: makeDevice('x').subscription.keys }, base: `${ORIGIN}/m` });
  for (const endpoint of [
    'https://10.0.0.5/push/x', 'https://169.254.169.254/latest/meta-data/', 'https://localhost/push', 'https://2130706433/push',
    'https://fcm.googleapis.com.evil.example/fcm/send/x', 'https://evilpush.apple.com/x', 'https://fcm.googleapis.com:8443/fcm/send/x',
    'https://user@fcm.googleapis.com/fcm/send/x', 'http://fcm.googleapis.com/fcm/send/x',
  ]) {
    const r = await h.request('POST', '/api/notify/devices', { token: tok, body: sub(endpoint) });
    assert.strictEqual(r.status, 400, endpoint);
    assert.strictEqual(r.body.code, 'push_endpoint_not_allowed', endpoint);
    assert.strictEqual(typeof r.body.params.host, 'string');
  }
  assert.strictEqual(store.get('alice').push.some(d => !d.endpoint.startsWith(`https://localhost:${push.port}/`)), false, '一条都没存进去');
  for (const webhook of [
    'https://open.feishu.cn.evil.example/open-apis/bot/v2/hook/abcdefgh', 'https://10.0.0.5/open-apis/bot/v2/hook/abcdefgh',
    'http://open.feishu.cn/open-apis/bot/v2/hook/abcdefgh', 'https://open.feishu.cn/open-apis/bot/v2/hook/abcdefgh?x=1',
  ]) {
    const r = await h.request('PUT', '/api/notify/feishu', { token: tok, body: { webhook, origin: ORIGIN } });
    assert.strictEqual(r.status, 400, webhook);
    assert.strictEqual(r.body.code, 'feishu_webhook_not_allowed', webhook);
  }
  // Lark（国际版）的官方地址照样收
  let r = await h.request('PUT', '/api/notify/feishu', { token: tok, body: { webhook: 'https://open.larksuite.com/open-apis/bot/v2/hook/0123abcd-ef', origin: ORIGIN } });
  try {
    assert.strictEqual(r.status, 200);
  } finally {
    r = await h.request('DELETE', '/api/notify/feishu', { token: tok });
  }
});

test('存量数据：库里已有的不合规订阅 / webhook 在载入时滤掉并记一行日志，relay 照常起来', async () => {
  const good = makeDevice('legacy-good').subscription;
  store.mutate('bob', (s) => {
    s.push = [
      { endpoint: 'https://192.168.1.20/push/legacy', keys: good.keys, base: `${ORIGIN}/m`, ua: '', createdAt: 1 },
      { endpoint: good.endpoint, keys: good.keys, base: `${ORIGIN}/m`, ua: '', createdAt: 2 },
    ];
    s.feishu = { webhook: 'https://hooks.example.net/open-apis/bot/v2/hook/abcdefgh', secret: '', origin: ORIGIN };
  });
  const warned = [];
  const orig = console.warn;
  console.warn = (...a) => { warned.push(a.join(' ')); };
  try {
    await store.init();
  } finally {
    console.warn = orig;
  }
  assert.deepStrictEqual(store.get('bob').push.map(d => d.endpoint), [good.endpoint]);
  assert.strictEqual(store.get('bob').feishu, null);
  assert.ok(warned.some(l => /bob：1 个推送订阅不是已知的推送服务（192\.168\.1\.20）/.test(l)), warned.join('\n'));
  assert.ok(warned.some(l => /bob：飞书 webhook 不是官方地址（hooks\.example\.net）/.test(l)), warned.join('\n'));
  store.mutate('bob', (s) => { s.push = []; });
});

test('发送前再查一次 DNS：白名单里的主机名解析到元数据 / 内网地址就不发', async () => {
  const outbound = require('../outbound-guard.mts');
  const looked = [];
  const before = outbound.configureOutbound({
    lookup: async (host) => { looked.push(host); return [{ address: '169.254.169.254', family: 4 }]; },
  });
  try {
    store.mutate('bob', (s) => {
      s.push = [{ endpoint: 'https://fcm.googleapis.com/fcm/send/rebound', keys: makeDevice('r').subscription.keys, base: `${ORIGIN}/m`, ua: '', createdAt: 1 }];
      s.feishu = { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/rebound1', secret: '', origin: ORIGIN };
    });
    const results = await delivery.deliver('bob', { kind: 'test' });
    assert.deepStrictEqual(looked.sort(), ['fcm.googleapis.com', 'open.feishu.cn']);
    assert.strictEqual(results.length, 2);
    for (const r of results) {
      assert.strictEqual(r.ok, false);
      assert.match(r.error, /解析到 169\.254\.169\.254 是保留 \/ 链路本地 \/ 元数据 \/ 映射地址，不发/);
    }
    assert.strictEqual(store.get('bob').push.length, 1, '不是 404 / 410，订阅不删');
  } finally {
    outbound.configureOutbound(before);
    store.mutate('bob', (s) => { s.push = []; s.feishu = null; });
  }
});

test('推送服务回跳转：不跟随，按失败报出来，跳转目标收不到请求', async () => {
  let hit = 0;
  const target = http.createServer((req, res) => { hit += 1; res.end(); });
  await new Promise(r => target.listen(0, '127.0.0.1', r));
  const dev = makeDevice('redirected');
  const pathname = new URL(dev.subscription.endpoint).pathname;
  push.status.set(pathname, 307);
  push.headers.set(pathname, { Location: `http://127.0.0.1:${target.address().port}/steal` });
  try {
    assert.strictEqual((await h.request('POST', '/api/notify/devices', { token: h.jwts.bob, body: { subscription: dev.subscription, base: `${ORIGIN}/m` } })).status, 200);
    const results = await delivery.deliver('bob', { kind: 'test' }, { channel: 'push' });
    assert.deepStrictEqual(results.map(r => [r.ok, r.error]), [[false, '推送服务返回 307']]);
    await sleep(100);
    assert.strictEqual(hit, 0);
  } finally {
    push.status.delete(pathname);
    push.headers.delete(pathname);
    store.mutate('bob', (s) => { s.push = []; });
    target.close();
  }
});
