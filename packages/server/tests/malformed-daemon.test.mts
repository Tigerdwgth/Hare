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

test('读文件的回执里 code 不认识、error 不是文字、路径和 etag 长得离谱：预览照常或给出错页，relay 不退出', async () => {
  const machine = await h.machine('workbox', [S('main')], { capabilities: ['site/1'] });
  const browser = await h.browser('alice');
  const reply = browser.req('site_grant', { machineId: 'workbox', path: '/w/index.html' }, ['site_granted']);
  const asked = await waitFor(() => machine.msgs.find(m => m.type === 'site_root'), 'site_root');
  machine.send(JSON.stringify({ type: 'site_root_result', requestId: asked.requestId, root: '/w', rel: 'index.html' }));
  const { token } = await reply;
  const answer = async (meta: object) => {
    machine.msgs.length = 0;
    const page = fetch(`http://127.0.0.1:${h.port}/preview/${token}/index.html`, { signal: AbortSignal.timeout(5000) });
    const opened = await waitFor(() => machine.msgs.find(m => m.type === 'site_open'), 'site_open');
    machine.send(JSON.stringify({ type: 'site_meta', streamId: opened.streamId, ...meta }));
    return page;
  };
  for (const [broken, status] of [
    [{ error: { why: 'broken' } }, 500], [{ error: 'broken', code: 'constructor' }, 500], [{ error: { toString: 1 }, code: 'io' }, 502],
    [{ error: '', code: 'not_found' }, 404],
  ] as const) assert.equal((await answer(broken)).status, status, JSON.stringify(broken));
  const long = await (await answer({ error: '长'.repeat(100_000), code: 'io' })).text();
  assert.equal(long.match(/长/g)?.length, 1000, '原因再长也只显示开头');

  // 读到了，但说不清是哪个文件、哪一版：预览照常，只是不盯着它（盯着的要一直占着 relay 的内存）
  const file = { size: 2, mtime: 1_700_000_000_000, etag: '"1"', mime: 'text/plain', served: 'index.html', offset: 0, data: Buffer.from('ok').toString('base64'), eof: true };
  const tracked = async () => (await browser.req('site_changes', { machineId: 'workbox', token }, ['site_changes_result'])).tracked;
  for (const odd of [{ served: 'x'.repeat(100_000) }, { served: undefined }, { served: ['index.html'] }, { etag: `"${'x'.repeat(1000)}"` }, { etag: 7 }]) {
    assert.equal(await (await answer({ ...file, ...odd })).text(), 'ok');
    assert.equal(await tracked(), 0, Object.keys(odd)[0]);
  }
  assert.equal(await (await answer(file)).text(), 'ok');
  const count = tracked();
  const stat = await waitFor(() => machine.msgs.find(m => m.type === 'site_stat'), 'site_stat');
  assert.deepEqual(stat.paths, ['index.html']);
  machine.send(JSON.stringify({ type: 'site_stats', requestId: stat.requestId, etags: { 'index.html': '"1"' } }));
  assert.equal(await count, 1);
  // 问「变了没有」时回来的新一版也一样：不像样的不记，只当文件变了
  for (const etag of [`"${'x'.repeat(1000)}"`, 7, { odd: 1 }]) {
    assert.equal(await (await answer(file)).text(), 'ok');
    machine.msgs.length = 0;
    const changes = browser.req('site_changes', { machineId: 'workbox', token }, ['site_changes_result']);
    const asked = await waitFor(() => machine.msgs.find(m => m.type === 'site_stat'), 'site_stat');
    machine.send(JSON.stringify({ type: 'site_stats', requestId: asked.requestId, etags: { 'index.html': etag } }));
    const { changed, tracked: left } = await changes;
    assert.deepEqual([changed, left], [['index.html'], 0]);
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
