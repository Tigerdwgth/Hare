const assert = require('node:assert');
const { describe, test } = require('node:test');
const { WsClient, resolveIsRunning, HOOK_SILENCE_LIMIT_MS } = require('../lib/ws-client');

function createClient(ptyManager) {
  const client = new WsClient({
    url: 'ws://example.test/ws',
    machineToken: 'test-token',
    machineId: 'test-machine',
    ptyManager,
  });
  client._ws = { readyState: 0, send: () => {} };
  return client;
}

test('handles pty_input message', () => {
  const written = [];
  const client = createClient({
    create: () => {},
    write: (id, data) => { written.push({ id, data }); },
    resize: () => {},
    destroy: () => {},
  });

  client._handleMessage(JSON.stringify({
    type: 'pty_input',
    sessionId: 'sess1',
    data: Buffer.from('ls\n').toString('base64'),
  }));

  assert.deepStrictEqual(written, [{ id: 'sess1', data: 'ls\n' }]);
});

// ── 红绿灯：完全由 hook 驱动，无 PTY 兜底（三态）──────────────

test('resolveIsRunning: hook running → true（红灯，运行中）', () => {
  assert.strictEqual(resolveIsRunning('running'), true);
});

test('resolveIsRunning: hook done → false（绿灯，已完成）', () => {
  assert.strictEqual(resolveIsRunning('done'), false);
});

test('resolveIsRunning: 无 hook 状态 → false（绿灯，空闲）', () => {
  // 没装 hook / 还没上报 / sessionId 匹配不上：默认绿灯（空闲）。只有 running 才红。
  assert.strictEqual(resolveIsRunning(undefined), false);
  assert.strictEqual(resolveIsRunning(null), false);
  assert.strictEqual(resolveIsRunning('done'), false);
  // 任意非法状态也视为空闲（绿）
  assert.strictEqual(resolveIsRunning('bogus'), false);
});

test('updateHookState 更新内存 Map 并在状态变化时触发红绿灯重发', () => {
  const client = createClient({});
  // 只验证 updateHookState 链路：状态变化 → 调一次 _sendRunningStates（按内存列表重算，不全量重扫）
  let sendCount = 0;
  client._sendRunningStates = () => { sendCount++; };

  client.updateHookState('sessA', 'running');
  assert.strictEqual(sendCount, 1, '首次 running 应触发重发');
  // 再次相同状态不重发
  client.updateHookState('sessA', 'running');
  assert.strictEqual(sendCount, 1, '相同状态不应重复重发');
  // 状态变化（running → done）应再触发
  client.updateHookState('sessA', 'done');
  assert.strictEqual(sendCount, 2, '状态变化应再次重发');

  // 非法状态被忽略
  client.updateHookState('sessA', 'bogus');
  assert.strictEqual(sendCount, 2);
  client.updateHookState('', 'running');
  assert.strictEqual(sendCount, 2);
});

test('cc- 开头的 zmx 会话：hook 登记的名字要能匹配列表里去掉前缀的 sessionId', () => {
  const client = createClient({});
  client._sendActiveSessions = () => {};
  client.updateHookState('uuid-not-in-list', 'running', 'cc-new-claude-1');
  assert.strictEqual(client._computeIsRunning('new-claude-1'), true);
  assert.strictEqual(client._computeIsRunning('cc-new-claude-1'), true);
});

test('迟到的旧事件不能盖掉新状态（异步 hook 落盘顺序不固定）', () => {
  const client = createClient({});
  client._sendActiveSessions = () => {};
  client.updateHookState('s', 'done', 'tm', 2000);
  client.updateHookState('s', 'running', 'tm', 1000);
  assert.strictEqual(client._computeIsRunning('s', 2000), false);
  client.updateHookState('s', 'running', 'tm', 3000);
  assert.strictEqual(client._computeIsRunning('s', 3000), true);
});

describe('zmx session activity', () => {
  const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');
  const iso = createIsolatedZmx('hzws-');
  iso?.useInProcess();
  require('node:test').after(() => iso?.kill());
  const { zmx } = require('../lib/terminal/index.mts');
  const running = (client, name, ts, id = 's') => client.updateHookState(id, 'running', name, ts);
  const expired = () => Date.now() + HOOK_SILENCE_LIMIT_MS + 1;

  test('a live screen keeps a running session active, then silence expires it until the next hook', { skip: !iso }, async () => {
    const name = 'activity';
    iso.start(name, ['/bin/sh', '-i']);
    const client = createClient({});
    running(client, name, Date.now() - 10 * HOOK_SILENCE_LIMIT_MS);
    await client._expireSilentHooks(zmx.list());
    assert.equal(client._computeIsRunning('s'), true);
    const expiredAt = expired();
    await client._expireSilentHooks(zmx.list(), expiredAt);
    assert.equal(client._computeIsRunning('s', expiredAt), false);
    iso.type(name, 'echo repaint');
    await client._expireSilentHooks(zmx.list(), expiredAt + 200);
    assert.equal(client._computeIsRunning('s', expiredAt + 200), false);
    running(client, name, expiredAt + 300);
    assert.equal(client._computeIsRunning('s', expiredAt + 300), true);
  });

  test('没有屏幕基线的老会话：第一眼不当成早就停了；之后屏幕一直不变，满了时限才熄灭', { skip: !iso }, async () => {
    iso.start('thinking', ['sleep', '600']);
    // 会话是一小时前建的，最后一次 hook 也早过了时限（一个跑了很久的工具）
    const entries = zmx.list().map(e => ({ ...e, createdMs: Date.now() - 3_600_000 }));
    const client = createClient({});
    running(client, 'thinking', Date.now() - 10 * HOOK_SILENCE_LIMIT_MS);
    await client._expireSilentHooks(entries);
    assert.equal(client._computeIsRunning('s'), true, '第一次取样');
    await client._expireSilentHooks(entries, Date.now() + HOOK_SILENCE_LIMIT_MS - 2000);
    assert.equal(client._computeIsRunning('s'), true, '还没满时限');
    await client._expireSilentHooks(entries, expired());
    assert.equal(client._computeIsRunning('s'), false);
  });

  test('会话不在清单里、取不到屏幕：按最后一次 hook 的时刻算', async () => {
    const client = createClient({});
    const ts = Date.now();
    running(client, 'gone', ts);
    await client._expireSilentHooks([], ts + HOOK_SILENCE_LIMIT_MS);
    assert.equal(client._computeIsRunning('s'), true);
    await client._expireSilentHooks([], ts + HOOK_SILENCE_LIMIT_MS + 1);
    assert.equal(client._computeIsRunning('s'), false);
  });

  test('等屏幕的时候来了新 hook、会话改了名、或者断线：这一轮的结论作废', { skip: !iso }, async () => {
    iso.start('quiet', ['sleep', '600']);
    zmx.listSessions();   // 全量扫描取过屏幕：基线是创建时刻
    const later = expired();
    const during = async (act) => {
      const client = createClient({});
      running(client, 'quiet', Date.now() - 10 * HOOK_SILENCE_LIMIT_MS);
      const pending = client._expireSilentHooks(zmx.list(), later);
      act(client);
      await pending;
      return client;
    };
    assert.equal((await during(() => {}))._computeIsRunning('s'), false, '对照：没有别的事发生就熄灭');
    assert.equal((await during(c => running(c, 'quiet', Date.now())))._computeIsRunning('s'), true, '新一轮刚开始');
    const renamed = await during(c => c._renameHookState('quiet', 'renamed'));
    assert.equal(renamed._computeIsRunning('s'), true, '改名：清单里还是旧名，下一轮再看');
    assert.equal(renamed._computeIsRunning('renamed'), true);
    assert.equal((await during(c => c._stopStatusPoller()))._computeIsRunning('s'), true, '断线');
  });

  test('某个会话的 zmx history 卡住：状态轮询期间定时器照常跑，别的会话照样按时熄灭', { skip: !iso }, async (t) => {
    const fs = require('node:fs');
    const path = require('node:path');
    const slow = path.join(iso.dir, '..', `${path.basename(iso.dir)}-slow.sh`);
    fs.writeFileSync(slow, `#!/bin/sh\n[ "$1 $3" = "history stuck" ] && sleep 1\nexec '${iso.real}' "$@"\n`, { mode: 0o755 });
    t.after(() => { delete process.env.HARE_LOCAL_MIGRATION_ZMX; fs.unlinkSync(slow); });
    iso.start('stuck', ['sleep', '600']);
    iso.start('frozen', ['sleep', '600']);
    const client = createClient({});
    client._send = () => {};
    await client._pollStatusOnce();    // 会话集合变了：全量扫描一轮，取到屏幕基线
    zmx._seen.get('frozen').at = Date.now() - 2 * HOOK_SILENCE_LIMIT_MS;
    const old = Date.now() - 2 * HOOK_SILENCE_LIMIT_MS;
    running(client, 'stuck', old, 'a');
    running(client, 'frozen', old, 'b');
    process.env.HARE_LOCAL_MIGRATION_ZMX = slow;
    let last = performance.now();
    let longest = 0;
    const ticker = setInterval(() => { const at = performance.now(); longest = Math.max(longest, at - last); last = at; }, 10);
    const started = performance.now();
    await client._pollStatusOnce();
    const took = performance.now() - started;
    await new Promise((r) => { setTimeout(r, 30); });   // 让定时器补记最后一段
    clearInterval(ticker);
    assert.ok(took >= 1000, '确实等到了那个慢的 history');
    assert.ok(longest < 500, `事件循环停了 ${Math.round(longest)}ms`);
    assert.equal(client._computeIsRunning('b'), false);
  });
});

test('_computeIsRunning：完全由 hook 驱动，无 hook 状态默认 false（绿灯，不读 PTY）', () => {
  const client = createClient({});
  client._sendActiveSessions = () => {};
  client.updateHookState('sessB', 'running');
  assert.strictEqual(client._computeIsRunning('sessB'), true);
  client.updateHookState('sessB', 'done');
  assert.strictEqual(client._computeIsRunning('sessB'), false);
  // 没有 hook 状态的会话 → false（绿灯，空闲），每个会话都有灯，不再回退 PTY
  assert.strictEqual(client._computeIsRunning('sessNoHook'), false);
});

// ── 新会话即时可见（修复「新建会话必须刷新页面才显示」）──────────────

test('pty_open 新建会话（isNew）后立即重发 active_sessions（Dashboard 启动按钮秒显）', () => {
  let sendCount = 0;
  const client = createClient({
    create: () => ({ isNew: true }),
    write: () => {}, resize: () => {}, destroy: () => {},
  });
  client._send = () => {};
  client._sendActiveSessions = () => { sendCount++; };

  client._handleMessage(JSON.stringify({
    type: 'pty_open', sessionId: 'sess-new', cols: 80, rows: 24,
  }));

  assert.strictEqual(sendCount, 1, '新建会话应立即触发一次 active_sessions 重发');
});

test('pty_open attach 已有会话（!isNew）不额外重发 active_sessions', () => {
  let sendCount = 0;
  const client = createClient({
    create: () => ({ isNew: false }),
    write: () => {}, resize: () => {}, destroy: () => {},
  });
  client._send = () => {};
  client._sendActiveSessions = () => { sendCount++; };

  client._handleMessage(JSON.stringify({
    type: 'pty_open', sessionId: 'sess-existing', cols: 80, rows: 24,
  }));

  assert.strictEqual(sendCount, 0, 'attach 已有会话不应额外触发 active_sessions 重发');
});

test('状态轮询检测到 zmx 会话集合变化时触发全量重扫（覆盖终端裸跑 claude）', async () => {
  let sendCount = 0;
  const client = createClient({});
  client._send = () => {};
  client._sendActiveSessions = () => { sendCount++; };
  client._lastEnrichedBase = [];
  client._lastSessionSignature = 'cc-a|cc-b';
  const names = (signature) => { client._zmxSnapshot = async () => ({ signature, alive: null }); };

  // 集合未变 → 不重扫
  names('cc-a|cc-b');
  await client._pollStatusOnce();
  assert.strictEqual(sendCount, 0, '会话集合未变不应重扫');

  // 出现新会话 → 重扫一次并更新签名
  names('cc-a|cc-b|cc-new');
  await client._pollStatusOnce();
  assert.strictEqual(sendCount, 1, '新会话导致集合变化应触发一次全量重扫');
  assert.strictEqual(client._lastSessionSignature, 'cc-a|cc-b|cc-new', '签名应更新为最新集合');

  // 会话退出 → 也重扫
  names('cc-a');
  await client._pollStatusOnce();
  assert.strictEqual(sendCount, 2, '会话退出导致集合变化也应触发重扫');

  // 再次稳定 → 不再重扫（退回纯内存红绿灯逻辑，base 为空则直接跳过）
  await client._pollStatusOnce();
  assert.strictEqual(sendCount, 2, '集合稳定后不应继续重扫');
});

test('状态轮询的 zmx list 是异步的：慢的时候事件循环照转，上一轮没回来不起新的，停轮询后回来的结果丢掉；出错只记日志', async () => {
  const client = createClient({});
  client._send = () => {};
  let sends = 0;
  client._sendActiveSessions = () => { sends++; };
  client._lastEnrichedBase = [];
  let calls = 0;
  let release;
  // 慢的 zmx list：不手动放行就一直不回来
  client._zmxSnapshot = () => { calls++; return new Promise((resolve) => { release = () => resolve({ signature: `cc-${calls}`, alive: null }); }); };

  const first = client._pollStatusOnce();
  // 事件循环没被卡住：定时器、I/O 回调照常在 list 回来之前跑完
  await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setImmediate(r));
  for (let i = 0; i < 5; i++) assert.strictEqual(client._pollStatusOnce(), first, '上一轮没回来：返回同一轮，不再起');
  assert.strictEqual(calls, 1, '只起了一次 zmx list');
  assert.strictEqual(sends, 0);
  release();
  await first;
  assert.strictEqual(sends, 1, '签名变了，全量重扫一次');
  assert.strictEqual(client._lastSessionSignature, 'cc-1');

  // 回来之后才起下一轮
  const second = client._pollStatusOnce();
  assert.notStrictEqual(second, first);
  assert.strictEqual(calls, 2);
  // 断线（停轮询）后才回来：不发
  client._stopStatusPoller();
  release();
  await second;
  assert.strictEqual(sends, 1);
  assert.strictEqual(client._lastSessionSignature, 'cc-1');

  // zmx list 失败：记日志，返回的 Promise 不失败，下一轮照常起
  const errors = [];
  const origError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    client._zmxSnapshot = async () => { throw new Error('Cannot list zmx sessions: timeout'); };
    await client._pollStatusOnce();
  } finally {
    console.error = origError;
  }
  assert.match(errors.join('\n'), /Cannot poll active sessions: Cannot list zmx sessions: timeout/);
  assert.strictEqual(client._statusPollInFlight, null);
});
