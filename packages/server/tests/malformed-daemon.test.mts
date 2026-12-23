// packages/server/tests/malformed-daemon.test.mts
// 开发机发来形状不对的消息（改过的 daemon）只影响它自己：relay 不退出，别的连接照常。真 relay、真 WebSocket。
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import taskRelay from './helpers/task-relay.js';

const { startTaskRelay, waitFor, S } = taskRelay;

let h: Awaited<ReturnType<typeof startTaskRelay>>;
before(async () => {
  h = await startTaskRelay({ users: [['alice', 'alice-pass']], machines: ['workbox', 'laptop-a'] });
  h.owners.setOwner('workbox', 'main', 'alice');
});
after(() => h.stop());

test('site_root 的回执缺 root / rel：申请预览的页面收到错误，relay 不退出', async () => {
  const machine = await h.machine('workbox', [S('main')], { capabilities: ['site/1'] });
  const browser = await h.browser('alice');
  const reply = browser.req('site_grant', { machineId: 'workbox', path: '/w/index.html' }, ['site_granted']);
  const asked = await waitFor(() => machine.msgs.find(m => m.type === 'site_root'), 'site_root');
  machine.send(JSON.stringify({ type: 'site_root_result', requestId: asked.requestId }));
  const granted = await reply;
  assert.equal(granted.code, 'io');
  assert.ok(granted.error);
  assert.equal(granted.token, undefined);
  machine.close(); browser.close();
});
