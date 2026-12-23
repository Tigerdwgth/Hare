import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import { normalizeKey, peerId } from '../lib/pair.mts';
import { socksProxy } from '../lib/relay-http.mts';

test('Tailcat 配对 Key 区分大小写，邀请码与 relay 一样忽略大小写', () => {
  const key = 'hare_AbcDefGhjKmnPQRstu2-_3';
  assert.equal(normalizeKey(' ' + key + '\n'), key);
  assert.equal(normalizeKey('VAI_abcdefghjkmnpqrstuvw'), 'vai_ABCDEFGHJKMNPQRSTUVW');
  assert.throws(() => normalizeKey('123456'));
  assert.throws(() => normalizeKey('hare_'));
});

test('访问配对后的本地入口不会绕到 SOCKS 代理', () => {
  assert.equal(socksProxy({ centralServer: { tailcatAddress: 'tc', socks5Proxy: 'socks5://localhost:1234' } }), null);
});

test('文件收发参数错误时在配对前退出', async () => {
  const { runPair } = await import('../lib/pair.mts');
  await assert.rejects(runPair(['send']), /hare pair send/);
  await assert.rejects(runPair(['recv', 'a', 'b']), /hare pair recv/);
  assert.throws(() => normalizeKey('harefile_AbcDefGhjKmnPQRstu2-_3'));
});

test('配对共享只接受本机凭据派发，默认拒绝 Codex，断开通知发送方', async (t) => {
  const { WebSocket } = await import('ws');
  const { RelayEntry } = await import('../lib/relay-entry.mts');
  const { pairHub, sharePath } = await import('../lib/pair-hub.mts');
  const hub = pairHub();
  const entry = new RelayEntry({ target: () => null, upgrade: hub.upgrade });
  t.after(() => { hub.close(); entry.close(); });
  const url = (await entry.listen({ host: '127.0.0.1', port: 0 }))!.replace('http:', 'ws:').slice(0, -1) + sharePath;
  for (const headers of [{ Origin: 'http://localhost' }, { Authorization: 'Bearer wrong' }]) {
    const socket = new WebSocket(url, { headers });
    await assert.rejects(once(socket, 'open'));
  }
  const peer = new WebSocket(url);
  await once(peer, 'open');
  peer.send(JSON.stringify({ name: 'client', type: 'list' }));
  const hello = JSON.parse(String((await once(peer, 'message'))[0]));
  assert.ok(hello.id);
  assert.equal(hello.peers, undefined);
  async function request(type: string) {
    const caller = new WebSocket(url, { headers: { Authorization: 'Bearer ' + hub.token } });
    await once(caller, 'open');
    caller.send(JSON.stringify({ type: 'request', id: hello.id, offer: { type } }));
    return JSON.parse(String((await once(caller, 'message'))[0]));
  }
  assert.match((await request('task')).error, /只开启了收件/);
  const pending = request('files');
  await once(peer, 'message');
  assert.match((await request('files')).error, /另一个请求/);
  peer.close();
  assert.match((await pending).error, /已断开/);
});

test('共享名称唯一时直接投递，同名时必须指定 ID，离线后不回退到其他机器', () => {
  const first = { id: '1234567890', name: 'laptop-a', tasks: true };
  const second = { ...first, id: 'abcde01234' };
  assert.equal(peerId('laptop-a', [first]), first.id);
  assert.throws(() => peerId('laptop-a', [first, second]), /同名/);
  assert.equal(peerId(second.id, [first, second]), second.id);
  assert.throws(() => peerId('laptop-b', [first]), /离线/);

  // `ssh alice@Laptop-A.hare` 经 ProxyCommand 的 %h 传进来的是小写
  const upper = { ...first, name: 'Laptop-A' };
  assert.equal(peerId('laptop-a', [upper]), first.id);
  const other = { ...second, name: 'LAPTOP-A' };
  assert.equal(peerId('Laptop-A', [upper, other]), first.id);
  assert.equal(peerId('LAPTOP-A', [upper, other]), second.id);
  assert.throws(() => peerId('laptop-a', [upper, other]), /同名/);
});
