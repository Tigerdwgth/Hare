// packages/mobile-contract/bridge-v1.test.mts
// bridge-v1.json 自己前后一致：每条样例都符合它写明的字段。Swift 与 Kotlin 的测试读同一份文件，样例错了两端会一起错。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import contract from './bridge-v1.json' with { type: 'json' };
import { mismatch, type Shape } from './shape.mts';

test('页面发给 app 的每条消息：请求与应答样例符合字段表，编号不重复', () => {
  const ids = new Set<string>();
  for (const [type, message] of Object.entries(contract.pageToApp)) {
    const { request, reply } = message.example;
    assert.deepEqual({ v: request.v, type: request.type }, { v: contract.version, type });
    assert.equal(mismatch(message.payload as Shape, request.payload, `${type}.payload`), null);
    assert.deepEqual({ v: reply.v, id: reply.id, ok: reply.ok }, { v: contract.version, id: request.id, ok: true });
    assert.equal(mismatch(message.result as Shape, reply.result, `${type}.result`), null);
    ids.add(request.id);
  }
  assert.equal(ids.size, Object.keys(contract.pageToApp).length);
});

test('app 发给页面的事件样例符合字段表', () => {
  for (const [type, message] of Object.entries(contract.appToPage)) {
    assert.deepEqual({ v: message.example.v, type: message.example.type }, { v: contract.version, type });
    assert.equal(mismatch(message.payload as Shape, message.example.payload, `${type}.payload`), null);
  }
});

test('失败应答：不认识的消息回 unsupported', () => {
  const { request, reply } = contract.failure;
  assert.equal(Object.hasOwn(contract.pageToApp, request.type), false);
  assert.equal(reply.id, request.id);
  assert.equal(reply.ok, false);
  assert.ok(contract.errorCodes.includes(reply.error.code));
});

test('核对函数认得出不符合的值', () => {
  const ticket = contract.shapes.ticket;
  assert.match(mismatch(ticket, { token: 'x' }, 't') ?? '', /username 缺失/);
  assert.match(mismatch(ticket, { token: 1, username: 'alice' }, 't') ?? '', /token 应为 string/);
  assert.match(mismatch(ticket, { token: 'x', username: 'alice', role: 'admin' }, 't') ?? '', /role 没有写在字段表里/);
  assert.match(mismatch('light|dark', 'blue', 't') ?? '', /不是 light\|dark/);
  assert.match(mismatch('shareItem[]', [{ kind: 'text' }], 't') ?? '', /缺失/);
});
