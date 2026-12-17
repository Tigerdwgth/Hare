import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeKey } from '../lib/pair.mts';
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
