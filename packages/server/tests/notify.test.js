// packages/server/tests/notify.test.js
// 手机 / 飞书通知（docs/notifications.md）的真实链路：真 relay + 真开发机 WS 协议 + 真 HTTP 设置接口 + 真 sql.js 库、
// 真 web-push 库加密签名。推送服务与飞书服务器各用一个本机服务端扮演：
//  · 推送服务（HTTPS，自签证书）按 RFC 8291 用设备私钥**真解密**消息体、按 RFC 8292 用公钥**真验** VAPID 签名；
//  · 飞书（HTTP）按官方文档的算法重算签名比对，回官方格式的 { code, msg }。
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');
const https = require('node:https');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ece = require('http_ece');
const { startTaskRelay, waitFor, sleep, S } = require('./helpers/task-relay');

let h;
let push;          // 本机推送服务
let store;
let delivery;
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
  // 推送服务：自签证书，测试进程信任它（web-push 走 https.globalAgent）
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'hare-push-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' });
  const cert = fs.readFileSync(path.join(dir, 'c.pem'));
  https.globalAgent.options.ca = cert;
  push = { requests: [], status: new Map() };
  push.server = https.createServer({ key: fs.readFileSync(path.join(dir, 'k.pem')), cert }, (req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      req.body = Buffer.concat(chunks);
      push.requests.push(req);
      res.writeHead(push.status.get(req.url) || 201).end();
    });
  });
  await new Promise(r => push.server.listen(0, '127.0.0.1', r));
  push.port = push.server.address().port;
  fs.rmSync(dir, { recursive: true, force: true });

  h = await startTaskRelay({ users: [['alice', 'pw-alice'], ['bob', 'pw-bob']], machines: ['m1'] });
  store = require('../notify-store');
  delivery = require('../notify-delivery');
  await store.init();
});

after(async () => {
  await h.stop();
  push.server.close();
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
  r = await h.request('PUT', '/api/notify/feishu', { token: tok, body: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/0123abcd-ef', secret: 's3', origin: ORIGIN } });
  // 这个地址是假的：断言失败也要立刻删掉，否则后面的用例会真往飞书发请求
  try {
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(r.body.feishu, { webhookTail: 'bcd-ef', signed: true, origin: ORIGIN });
    assert.ok(!JSON.stringify(r.body).includes('s3'));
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
  const ask = await m1.call('work', 'agent_ask', { question: '用哪个方案？', options: ['A', 'B'] });
  assert.ok(ask.result?.question?.id, JSON.stringify(ask));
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
    title: 'hare-proj 做完了', body: 'm1 · 点开查看', kind: 'done', tag: 'm1::cc-1712345678',
    url: `${ORIGIN}/m?open=${encodeURIComponent('m1::cc-1712345678')}`,
  });
});

test('飞书：签名按官方算法、卡片只有会话名与跳转按钮；飞书回错误码时报出来', async () => {
  const got = [];
  let reply = { code: 0, msg: 'success', data: {} };
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => { got.push({ headers: req.headers, body: JSON.parse(raw) }); res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply)); });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const cfg = { webhook: `http://127.0.0.1:${srv.address().port}/open-apis/bot/v2/hook/x`, secret: 'sec-1', origin: ORIGIN };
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
  srv.close();
});
