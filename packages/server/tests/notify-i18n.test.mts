// packages/server/tests/notify-i18n.test.mts
// 通知正文按收件人的界面语言发（docs/i18n.md 第 10 节）。真调用被测模块（notify-delivery.js 与
// packages/server/i18n/notify.mts），不 mock 被测对象：
//   · describe(event, locale) 对每一种通知类型（等你确认 / 做完了 / 在问你 / 测试）在两种语言下各拼出正确的标题与正文；
//   · deliver(username, event) 从 users.language 读收件人的语言（没设过的用中文），发给飞书的卡片按这个语言拼。
import { test, before, after } from 'node:test';
import assert from 'node:assert';
import https from 'node:https';
import { makeCert, allowLocal } from './helpers/local-https.mts';
import taskRelay from './helpers/task-relay.js';
// 服务端模块在 startTaskRelay() 设好 DB_PATH 之后才真正碰库（notify-store 在 init() 里才 require auth），
// 可以静态 import；这里 import 的是 CommonJS 模块的 module.exports。
import delivery from '../notify-delivery.js';
import store from '../notify-store.js';

const { startTaskRelay } = taskRelay;

const ORIGIN = 'https://hare.example.ts.net';
const CJK = /[\u4e00-\u9fff]/;

let h: Awaited<ReturnType<typeof startTaskRelay>>;

before(async () => {
  h = await startTaskRelay({ users: [['alice', 'pw-alice'], ['bob', 'pw-bob'], ['carol', 'pw-carol']], machines: ['m1'] });
  await store.init();
  // alice 设成英文，bob 显式中文，carol 不设（回落中文）
  await h.request('PATCH', '/api/profile', { token: h.jwts.alice, body: { language: 'en' } });
  await h.request('PATCH', '/api/profile', { token: h.jwts.bob, body: { language: 'zh-CN' } });
});

after(async () => {
  await h.stop();
});

test('describe uses the session status vocabulary for English and Chinese notifications', () => {
  const done = { kind: 'done', machineId: 'workbox', sessionId: 'work', cwd: '/w' };
  const zh = delivery.describe(done, 'zh-CN');
  assert.deepStrictEqual(zh, { title: 'work 已完成', body: 'workbox · 点开查看' });
  const en = delivery.describe(done, 'en');
  assert.deepStrictEqual(en, { title: 'work · Done', body: 'workbox · Tap to view' });
  assert.ok(!CJK.test(en.title) && !CJK.test(en.body));

  const ask = { kind: 'ask', machineId: 'laptop-a', sessionId: 'work', cwd: '/w' };
  assert.deepStrictEqual(delivery.describe(ask, 'zh-CN'), { title: 'work 等你回答', body: 'laptop-a · 点开回答' });
  const askEn = delivery.describe(ask, 'en');
  assert.deepStrictEqual(askEn, { title: 'work · Waiting for your answer', body: 'laptop-a · Tap to reply' });

  const permission = { kind: 'permission', machineId: 'm1', sessionId: 's', cwd: '' };
  assert.deepStrictEqual(delivery.describe(permission, 'zh-CN'), { title: 's 等你确认', body: 'm1 · 点开查看' });
  assert.deepStrictEqual(delivery.describe(permission, 'en'), { title: 's · Needs approval', body: 'm1 · Tap to view' });

  const testEvt = { kind: 'test' };
  assert.deepStrictEqual(delivery.describe(testEvt, 'zh-CN'), { title: 'Hare 通知测试', body: '收到这条说明通知通了' });
  assert.deepStrictEqual(delivery.describe(testEvt, 'en'), { title: 'Hare notification test', body: 'You got this because notifications are working' });
});

test('每种通知类型两种语言都有文案，且英文里没有汉字', () => {
  for (const kind of ['permission', 'done', 'ask', 'test']) {
    const event = { kind, machineId: 'm1', sessionId: 'work', cwd: '/w/proj' };
    for (const locale of ['zh-CN', 'en'] as const) {
      const { title, body } = delivery.describe(event, locale);
      assert.ok(title, `${kind} 在 ${locale} 缺标题`);
      assert.ok(body, `${kind} 在 ${locale} 缺正文`);
      if (locale === 'en') assert.ok(!CJK.test(title) && !CJK.test(body), `${kind} 的英文词条里混进了汉字`);
    }
  }
});

test('deliver 按收件人语言发：英文用户收英文、中文用户与没设语言的收中文', async () => {
  const got: any[] = [];
  // 飞书服务器由本机 HTTPS 服务端扮演，经 outbound-guard 的公开配置放行（helpers/local-https.mts）
  const pair = makeCert(['localhost']);
  const srv = https.createServer(pair, (req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      got.push(JSON.parse(raw));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 0, msg: 'success' }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as any).port;
  const restore = allowLocal({ feishu: [port] }, pair.cert);
  try {
    // 飞书 webhook 直接写进设置（setFeishu 还校验路径形状，这里只关心发出去的卡片，走 mutate）
    const setFeishu = (username: string, tail: string) => store.mutate(username, (s: any) => {
      s.feishu = { webhook: `https://localhost:${port}/open-apis/bot/v2/hook/${tail}`, secret: '', origin: ORIGIN };
    });
    setFeishu('alice', 'alice');
    setFeishu('bob', 'bob');
    setFeishu('carol', 'carol');

    const event = { kind: 'done', machineId: 'm1', sessionId: 'work', cwd: '/w/proj' };
    await delivery.deliver('alice', event, { channel: 'feishu' });
    await delivery.deliver('bob', event, { channel: 'feishu' });
    await delivery.deliver('carol', event, { channel: 'feishu' });

    assert.strictEqual(got.length, 3);
    assert.strictEqual(got[0].card.header.title.content, 'work · Done');
    assert.strictEqual(got[1].card.header.title.content, 'work 已完成');
    assert.strictEqual(got[2].card.header.title.content, 'work 已完成');
    // 英文卡片按钮也跟着换
    const [, phone, desk] = got[0].card.body.elements;
    assert.strictEqual(phone.text.content, 'Open on phone');
    assert.strictEqual(desk.text.content, 'Open on computer');
  } finally {
    restore();
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});
