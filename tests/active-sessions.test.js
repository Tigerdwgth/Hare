// tests/active-sessions.test.js
const assert = require('node:assert');
const { test, after } = require('node:test');
const {
  scanActiveSessions,
  inferActiveSessionTool,
  mergeActiveSessionMetadata,
} = require('../lib/ws-client');

const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');
const { listSessions } = require('../lib/terminal/index.mts');
const iso = createIsolatedZmx('hza-');
if (iso) iso.useInProcess();
after(() => { if (iso) iso.kill(); });
const stop = name => iso.zmx(['kill', name]);
const start = name => iso.start(name, ['sleep', '600']);

test('scanActiveSessions returns array', async () => {
  const result = await scanActiveSessions();
  assert.ok(Array.isArray(result));
});

test('active session has required fields', async () => {
  const result = await scanActiveSessions();
  for (const s of result) {
    assert.ok('sessionId' in s);
    assert.ok('cwd' in s);
    assert.strictEqual(typeof s.mtime, 'number');
  }
});

test('mergeActiveSessionMetadata keeps the terminal cwd and infers codex tool without claude jsonl metadata', () => {
  const sessions = [{
    tmuxName: 'cc-new-codex-1710000000000',
    sessionIdPrefix: 'new-codex-1710000000000',
    cwd: '/workspace/emos',
    startCommand: "bash -l -c 'exec codex'",
    activityMs: 1710000000000,
    createdMs: 1709990000000,
  }];

  const result = mergeActiveSessionMetadata(sessions, new Map());

  assert.deepStrictEqual(result, [{
    sessionId: 'new-codex-1710000000000',
    cwd: '/workspace/emos',
    mtime: 1710000000000,
    tool: 'codex',
    createdAt: 1709990000000,
    backend: 'zmx',
  }]);
});

test('mergeActiveSessionMetadata passes the zmx session name through as the window ID', () => {
  const sessions = [{
    tmuxName: 'eval',
    sessionIdPrefix: 'eval',
    zmxName: 'cc-3f2a9c0d1e7b',
    cwd: '/workspace/eval',
    startCommand: 'codex',
    activityMs: 1710000000000,
    createdMs: 1709990000000,
  }];

  const [listed] = mergeActiveSessionMetadata(sessions, new Map());

  assert.equal(listed.sessionId, 'eval');
  assert.equal(listed.zmxName, 'cc-3f2a9c0d1e7b');
});

test('mergeActiveSessionMetadata prefers claude jsonl metadata when available', () => {
  const sessions = [{
    tmuxName: 'cc-sess-123',
    sessionIdPrefix: 'sess-123',
    cwd: '/workspace/fallback',
    startCommand: "bash -l -c 'exec claude --resume sess-123'",
    activityMs: 1710000000000,
    createdMs: 1709990000000,
  }];
  const claudeMeta = new Map([
    ['sess-123', {
      sessionId: 'sess-123',
      cwd: '/workspace/real-project',
      mtime: 1710000001234,
    }],
  ]);

  const result = mergeActiveSessionMetadata(sessions, claudeMeta);

  assert.deepStrictEqual(result, [{
    sessionId: 'sess-123',
    cwd: '/workspace/real-project',
    mtime: 1710000001234,
    tool: 'claude',
    createdAt: 1709990000000,
    backend: 'zmx',
  }]);
});

test('inferActiveSessionTool recognizes dashboard session ids and start commands', () => {
  assert.equal(inferActiveSessionTool('new-claude-1710000000000', ''), 'claude');
  assert.equal(inferActiveSessionTool('new-codex-1710000000000', ''), 'codex');
  assert.equal(inferActiveSessionTool('opaque-session', "bash -l -c 'exec zsh'"), 'zsh');
  assert.equal(inferActiveSessionTool('notes', '/bin/sh'), 'sh');
  assert.equal(inferActiveSessionTool('notes', 'node service.js'), 'unknown');
  assert.equal(inferActiveSessionTool('notes', ''), 'unknown');
});

test('mergeActiveSessionMetadata 透传手动会话（无 cc- 前缀、无 jsonl 元数据）', () => {
  const sessions = [{
    tmuxName: 'mywork',
    sessionIdPrefix: 'mywork',
    cwd: '/home/kai/proj',
    startCommand: '',
    activityMs: 1710000000000,
  }];
  const result = mergeActiveSessionMetadata(sessions, new Map());
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].sessionId, 'mywork');
  assert.strictEqual(result[0].cwd, '/home/kai/proj');
  assert.strictEqual(result[0].mtime, 1710000000000);
});

// ── 以下为真实 zmx 会话的扫描和元数据 ──
test('listSessions 扫描到手动创建的非 cc- 会话，并以原名作为 sessionId', { skip: iso ? false : 'zmx unavailable' }, async () => {
  const name = `hare-manual-${process.pid}`;
  start(name);
  try {
    const before = Date.now();
    const found = (await listSessions()).find(s => s.tmuxName === name);
    assert.ok(found, '应扫描到手动 zmx 会话');
    // session_created 是秒级：刚建的会话创建时刻落在测试开始前后几秒内
    assert.ok(Math.abs(found.createdMs - before) < 60_000, `createdMs=${found.createdMs}`);
    assert.strictEqual(found.sessionIdPrefix, name, '非 cc- 会话的 sessionId 应为原名');
  } finally { stop(name); }
});

test('listSessions 对 cc- 前缀会话剥离前缀', { skip: iso ? false : 'zmx unavailable' }, async () => {
  const raw = `unit${process.pid}`;
  const name = `cc-${raw}`;
  start(name);
  try {
    const found = (await listSessions()).find(s => s.tmuxName === name);
    assert.ok(found);
    assert.strictEqual(found.sessionIdPrefix, raw, 'cc- 会话应剥离前缀');
  } finally { stop(name); }
});

test('scanActiveSessions 结果包含手动会话且 sessionId 为原名', { skip: iso ? false : 'zmx unavailable' }, async () => {
  const name = `hare-scan-${process.pid}`;
  start(name);
  try {
    const found = (await scanActiveSessions()).find(s => s.sessionId === name);
    assert.ok(found, 'scanActiveSessions 应包含手动会话');
    assert.strictEqual(typeof found.mtime, 'number');
  } finally { stop(name); }
});
