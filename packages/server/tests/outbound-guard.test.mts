// packages/server/tests/outbound-guard.test.mts
// relay 代用户发请求的守门（outbound-guard.mts，docs/notifications.md 第 6 节）：
//   - 地址白名单：各家推送服务与飞书 / Lark 的合法地址收、各种绕法不收（端口、用户信息、非 https、尾点、IDN / 全角、IP 的十进制 / 八进制写法、localhost 变体……）；
//   - 解析出来的地址：回环、私有、链路本地、CGNAT、元数据、IPv6 的 ULA / 链路本地 / 映射 / NAT64 / 6to4 / Teredo 一律拒（放行私有地址时元数据仍拒）；
//   - DNS 解析一次、按解析结果连接、SNI / Host 用原主机名：用可注入的解析函数把白名单里的主机名「解析」到本机测试服务端，
//     服务端看到的 SNI 就是原主机名，且只解析了一次（第二次再问会得到别的地址 —— 重绑定换不了目标）；
//   - 不跟随跳转。
// 不依赖外网：解析函数注入，服务端都在 127.0.0.1。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import type { LookupAddress } from 'node:dns';
import * as outbound from '../outbound-guard.mts';
import { makeCert } from './helpers/local-https.mts';

const defaults = outbound.configFromEnv({});
after(() => { outbound.configureOutbound(defaults); });

test('合法的推送订阅地址：FCM、Mozilla、Apple、Windows 的真实形状都收', () => {
  for (const url of [
    'https://fcm.googleapis.com/fcm/send/dGVzdA:APA91bExample_token-123',
    'https://fcm.googleapis.com/wp/dGVzdA:APA91bExample',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABexample',
    'https://web.push.apple.com/QGuQyavXutnMH-example',
    'https://api.push.apple.com/3/device/abc',
    'https://wns2-par02p.notify.windows.com/w/?token=BQYAAABexample%2bAA%3d',
  ]) {
    assert.equal(outbound.checkUrl(url, 'push', defaults).ok, true, url);
  }
  for (const url of ['https://open.feishu.cn/open-apis/bot/v2/hook/0123abcd-ef', 'https://open.larksuite.com/open-apis/bot/v2/hook/0123abcd-ef']) {
    assert.equal(outbound.checkUrl(url, 'feishu', defaults).ok, true, url);
    assert.equal(outbound.checkUrl(url, 'push', defaults).ok, false, '通道之间不串');
  }
});

test('不合法的地址：各种绕法逐条拒，并说出原因', () => {
  const cases: [unknown, outbound.UrlReason][] = [
    [42, 'invalid'],
    ['not a url', 'invalid'],
    [`https://fcm.googleapis.com/${'a'.repeat(2100)}`, 'invalid'],
    ['http://fcm.googleapis.com/fcm/send/x', 'not_https'],
    ['ftp://fcm.googleapis.com/x', 'not_https'],
    ['file:///etc/passwd', 'not_https'],
    ['https://fcm.googleapis.com:8443/fcm/send/x', 'port'],
    ['https://user@fcm.googleapis.com/fcm/send/x', 'userinfo'],
    ['https://user:pw@fcm.googleapis.com/fcm/send/x', 'userinfo'],
    ['https://fcm.googleapis.com./fcm/send/x', 'trailing_dot'],
    ['https://push.apple.com./x', 'trailing_dot'],
    // 规范写法：解析后的 href 必须与原文一致
    ['https://FCM.googleapis.com/fcm/send/x', 'not_canonical'],
    ['https://ｆｃｍ.googleapis.com/fcm/send/x', 'not_canonical'],          // 全角，WHATWG 会映射成 ASCII
    ['https://fcm.googleapis.com.例子.com/x', 'not_canonical'],             // 国际化域名
    ['https://fcm.googleapis.com\\@evil.example/x', 'not_canonical'],      // 两种解析器理解不同的写法
    ['https://fcm.googleapis.com:443/fcm/send/x', 'not_canonical'],        // 默认端口写出来也不收
    ['https://2130706433/x', 'not_canonical'],                             // 十进制 IP
    ['https://0177.0.0.1/x', 'not_canonical'],                             // 八进制 IP
    ['https://0x7f.1/x', 'not_canonical'],
    ['https://[::ffff:127.0.0.1]/x', 'not_canonical'],
    // 主机名不在名单里
    ['https://push.apple.com/x', 'host'],                                  // *.push.apple.com 不含它本身
    ['https://evilpush.apple.com/x', 'host'],
    ['https://push.apple.com.evil.example/x', 'host'],
    ['https://fcm.googleapis.com.evil.example/x', 'host'],
    ['https://xn--fcm-0na.googleapis.com/x', 'host'],
    ['https://notify.windows.com/x', 'host'],
    ['https://127.0.0.1/x', 'host'],
    ['https://[::1]/x', 'host'],
    ['https://169.254.169.254/latest/meta-data/', 'host'],
    ['https://localhost/x', 'host'],
    ['https://localhost.localdomain/x', 'host'],
    ['https://foo.localhost/x', 'host'],
  ];
  for (const [url, reason] of cases) {
    const v = outbound.checkUrl(url, 'push', defaults);
    assert.equal(v.ok, false, String(url));
    assert.equal(!v.ok && v.reason, reason, String(url));
  }
  assert.equal(outbound.checkUrl('https://LOCALHOST/x', 'push', defaults).ok, false);
});

test('追加主机：域名、子域通配、指定端口；写法不对直接报错', () => {
  const cfg = outbound.configFromEnv({ HARE_PUSH_EXTRA_HOSTS: 'push.example.com, *.push.example.net ,relay-push.example.org:8443', HARE_FEISHU_EXTRA_HOSTS: 'hooks.example.com' });
  assert.equal(outbound.checkUrl('https://push.example.com/a', 'push', cfg).ok, true);
  assert.equal(outbound.checkUrl('https://a.push.example.net/a', 'push', cfg).ok, true);
  assert.equal(outbound.checkUrl('https://push.example.net/a', 'push', cfg).ok, false);
  assert.equal(outbound.checkUrl('https://relay-push.example.org:8443/a', 'push', cfg).ok, true);
  const noPort = outbound.checkUrl('https://relay-push.example.org/a', 'push', cfg);
  assert.equal(!noPort.ok && noPort.reason, 'port', '规则带端口时只认这个端口');
  const otherPort = outbound.checkUrl('https://push.example.com:8443/a', 'push', cfg);
  assert.equal(!otherPort.ok && otherPort.reason, 'port');
  assert.equal(outbound.checkUrl('https://hooks.example.com/open-apis/bot/v2/hook/abcdefgh', 'feishu', cfg).ok, true);
  assert.equal(outbound.checkUrl('https://fcm.googleapis.com/fcm/send/x', 'push', cfg).ok, true, '默认清单照样在');
  assert.equal(cfg.allowPrivate, false);
  for (const bad of ['http://x.example.com', 'x.example.com/path', '*.', 'a b.example.com', 'x.example.com:99999x']) {
    assert.throws(() => outbound.parseHostRules(bad), /追加主机写法不对/, bad);
  }
  assert.equal(outbound.configFromEnv({ HARE_OUTBOUND_ALLOW_PRIVATE: '1' }).allowPrivate, true);
});

test('解析出来的地址：特殊网段一律拒；放行私有地址时回环 / 内网可以，元数据与链路本地仍拒', () => {
  const blocked = [
    '127.0.0.1', '127.255.255.254', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '100.64.0.1', '100.127.255.255',
    '169.254.169.254', '169.254.0.1', '0.0.0.0', '255.255.255.255', '224.0.0.1', '240.0.0.1', '192.0.0.192', '100.100.100.200',
    '168.63.129.16', '192.0.2.1', '198.51.100.7', '203.0.113.9', '198.18.0.1',
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', 'ff02::1', 'fd00:ec2::254',
    '::ffff:127.0.0.1', '::ffff:8.8.8.8', '::127.0.0.1', '64:ff9b::808:808', '64:ff9b:1::1', '2002:7f00:1::1', '2001::1', '2001:db8::1', '100::1',
  ];
  for (const ip of blocked) assert.ok(outbound.forbiddenAddress(ip, { allowPrivate: false }), `${ip} 应被拒`);
  for (const ip of ['8.8.8.8', '142.250.72.10', '17.253.144.10', '172.32.0.1', '100.128.0.1', '192.169.0.1', '2607:f8b0:4005:80b::200a', '2a00:1450:4001::1']) {
    assert.equal(outbound.forbiddenAddress(ip, { allowPrivate: false }), null, `${ip} 应放行`);
  }
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '100.64.0.1', '::1', 'fd12:3456::1']) {
    assert.equal(outbound.forbiddenAddress(ip, { allowPrivate: true }), null, `放行私有地址时 ${ip} 可以`);
  }
  for (const ip of ['169.254.169.254', '100.100.100.200', 'fd00:ec2::254', 'fe80::1', '::ffff:10.0.0.1', '0.0.0.0', '168.63.129.16']) {
    assert.ok(outbound.forbiddenAddress(ip, { allowPrivate: true }), `放行私有地址时 ${ip} 仍拒`);
  }
  assert.match(outbound.forbiddenAddress('not-an-ip', { allowPrivate: false }) || '', /不是 IP 地址/);
});

const lookupTo = (...addresses: string[]): outbound.Lookup => async () => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));

test('白名单里的主机名解析到内网：拒（任何一个解析结果不合规都拒，防混合应答）', async () => {
  for (const answer of [['10.0.0.8'], ['169.254.169.254'], ['::1'], ['142.250.72.10', '192.168.0.9'], ['fd00::5', '2607:f8b0:4005:80b::200a']]) {
    const cfg = { ...defaults, lookup: lookupTo(...answer) };
    await assert.rejects(outbound.prepare('https://fcm.googleapis.com/fcm/send/x', 'push', cfg), /fcm\.googleapis\.com 解析到 .*，不发/, answer.join(','));
  }
  await assert.rejects(outbound.prepare('https://fcm.googleapis.com/fcm/send/x', 'push', { ...defaults, lookup: async () => [] }), /没有解析出地址/);
  await assert.rejects(outbound.prepare('https://10.0.0.1/x', 'push', defaults), /主机名不在允许的名单里/);
  const ok = await outbound.prepare('https://fcm.googleapis.com/fcm/send/x', 'push', { ...defaults, lookup: lookupTo('142.250.72.10') });
  assert.deepEqual(ok.addresses, [{ address: '142.250.72.10', family: 4 }]);
});

test('Agent 的 lookup 只回检查过的那组地址；换了主机名就报错', async () => {
  const pinned: LookupAddress[] = [{ address: '142.250.72.10', family: 4 }, { address: '2607:f8b0:4005:80b::200a', family: 6 }];
  const lookup = outbound.pinnedLookup('fcm.googleapis.com', pinned);
  const call = (name: string, all: boolean) => new Promise<unknown>((resolve, reject) => {
    lookup(name, { all }, (err, address, family) => (err ? reject(err) : resolve(all ? address : [address, family])));
  });
  assert.deepEqual(await call('fcm.googleapis.com', true), pinned);
  assert.deepEqual(await call('fcm.googleapis.com', false), ['142.250.72.10', 4]);
  await assert.rejects(call('evil.example', true), (e: NodeJS.ErrnoException) => e.code === 'EHOSTMISMATCH');
});

test('按检查时解析出的地址连接，SNI 与 Host 用原主机名；只解析一次（重绑定换不了目标）；不跟随跳转', async () => {
  const pair = makeCert(['fcm.googleapis.com']);
  const seen: { servername: string | false | null; host?: string; path?: string }[] = [];
  let redirectTo = '';
  const srv = https.createServer(pair, (req, res) => {
    seen.push({ servername: (req.socket as tls.TLSSocket).servername, host: req.headers.host, path: req.url });
    req.resume();
    req.on('end', () => {
      if (req.url === '/redirect') res.writeHead(302, { Location: redirectTo }).end();
      else res.writeHead(201).end('created');
    });
  });
  let stolen = 0;
  const target = http.createServer((req, res) => { stolen += 1; res.end(); });
  await new Promise<void>((r) => { srv.listen(0, '127.0.0.1', r); });
  await new Promise<void>((r) => { target.listen(0, '127.0.0.1', r); });
  const port = (srv.address() as AddressInfo).port;
  redirectTo = `http://127.0.0.1:${(target.address() as AddressInfo).port}/steal`;
  let lookups = 0;
  // 第一次解析到本机测试服务端；之后再问就「换」成元数据地址 —— 如果连接时又解析了一次，就会连去别处或被拒
  const rebinding: outbound.Lookup = async () => { lookups += 1; return [{ address: lookups === 1 ? '127.0.0.1' : '169.254.169.254', family: 4 }]; };
  const before = outbound.configureOutbound({
    hosts: { 'feishu-docs': outbound.configFromEnv({}).hosts['feishu-docs'], push: [...defaults.hosts.push, { host: 'fcm.googleapis.com', suffix: false, port }], feishu: defaults.hosts.feishu },
    allowPrivate: true,
    ca: [...tls.rootCertificates, pair.cert],
    lookup: rebinding,
  });
  try {
    const r = await outbound.post(`https://fcm.googleapis.com:${port}/fcm/send/x`, 'push', { body: '{}', timeoutMs: 5000 });
    assert.deepEqual(r, { status: 201, text: 'created' });
    assert.equal(lookups, 1, '只解析了一次');
    assert.deepEqual(seen[0], { servername: 'fcm.googleapis.com', host: `fcm.googleapis.com:${port}`, path: '/fcm/send/x' });

    lookups = 0;
    const redirected = await outbound.post(`https://fcm.googleapis.com:${port}/redirect`, 'push', { body: '{}', timeoutMs: 5000 });
    assert.equal(redirected.status, 302, '跳转原样返回给调用方，不跟');
    await new Promise((r) => { setTimeout(r, 100); });
    assert.equal(stolen, 0, '跳转目标没收到请求');

    // 证书校验照常：不信任这张证书时连不上
    outbound.configureOutbound({ ca: null });
    lookups = 0;
    await assert.rejects(outbound.post(`https://fcm.googleapis.com:${port}/fcm/send/x`, 'push', { body: '{}', timeoutMs: 5000 }), /self[- ]signed|unable to verify/i);
  } finally {
    outbound.configureOutbound(before);
    srv.close();
    target.close();
  }
});
