// packages/server/tests/malformed-daemon.test.mts
// 开发机发来形状不对的消息（改过的 daemon）只影响它自己：relay 不退出，别的连接照常。真 relay、真 WebSocket。
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import taskRelay from './helpers/test-relay.js';

const { startRelay, waitFor, S } = taskRelay;

let h: Awaited<ReturnType<typeof startRelay>>;
before(async () => {
  h = await startRelay({ users: [['alice', 'alice-pass']], machines: ['workbox', 'laptop-a'] });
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

test('读文件的回执里 code 不认识、error 不是文字：预览给出错页，relay 不退出', async () => {
  const machine = await h.machine('workbox', [S('main')], { capabilities: ['site/1'] });
  const browser = await h.browser('alice');
  const reply = browser.req('site_grant', { machineId: 'workbox', path: '/w/index.html' }, ['site_granted']);
  const asked = await waitFor(() => machine.msgs.find(m => m.type === 'site_root'), 'site_root');
  machine.send(JSON.stringify({ type: 'site_root_result', requestId: asked.requestId, root: '/w', rel: 'index.html' }));
  const { token } = await reply;
  for (const [broken, status] of [
    [{ error: { why: 'broken' } }, 500], [{ error: 'broken', code: 'constructor' }, 500], [{ error: { toString: 1 }, code: 'io' }, 502],
  ] as const) {
    machine.msgs.length = 0;
    const page = fetch(`http://127.0.0.1:${h.port}/preview/${token}/index.html`, { signal: AbortSignal.timeout(5000) });
    const opened = await waitFor(() => machine.msgs.find(m => m.type === 'site_open'), 'site_open');
    machine.send(JSON.stringify({ type: 'site_meta', streamId: opened.streamId, ...broken }));
    assert.equal((await page).status, status, JSON.stringify(broken));
  }
  machine.close(); browser.close();
});

test('旧 daemon 连上先发的 session_list（形状还不对）：之后浏览器连上、别的开发机上线都照常', async () => {
  const machine = await h.machine('workbox', [S('main')]);
  machine.send(JSON.stringify({ type: 'session_list', sessions: {} }));
  machine.send(JSON.stringify({ type: 'session_list', sessions: [{ id: 'conversation-uuid' }] }));
  machine.send(JSON.stringify({ type: 'machine_stats', load1: 1 }));
  const browser = await h.browser('alice');
  await h.machine('laptop-a', []);
  const list = await waitFor(() => browser.msgs.find(m => m.type === 'active_sessions' && m.machineId === 'workbox'), '会话列表');
  assert.deepEqual(list.sessions.map((s: { sessionId: string }) => s.sessionId), ['main']);
  assert.deepEqual(h.relay.getAllSessions().map((s: { sessionId: string }) => s.sessionId), ['main']);
});
