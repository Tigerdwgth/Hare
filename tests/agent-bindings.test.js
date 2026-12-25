// tests/agent-bindings.test.js
// 对话绑定台账（lib/agent-bindings.js）的规则：只在变化时写盘、0600 原子写、迟到事件不覆盖、SessionEnd 标结束、
// 一个对话只留在最新的会话里、改名 / 停止 / 删历史 / 同一 server 里被 kill 的会话怎么处理。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createBindingLedger, loadBindings, isValidConversationId, ZMX_GONE_CONFIRM_MS } = require('../lib/agent-bindings');

const dirs = [];
let loadBeforeUpgrade;
before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-ledger-before-upgrade-'));
  dirs.push(dir);
  const preMergeMain = '6ba8dd45202fec836594bcaf82f341218f2729cb';
  const archive = execFileSync('git', ['archive', preMergeMain, '--', 'lib'], {
    cwd: path.join(__dirname, '..'), maxBuffer: 64 * 1024 * 1024,
  });
  execFileSync('tar', ['-x', '-C', dir], { input: archive });
  loadBeforeUpgrade = require(path.join(dir, 'lib/agent-bindings.js')).loadBindings;
});
after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'va-bind-'));
  dirs.push(dir);
  return path.join(dir, 'agent-bindings.json');
}

const evt = (extra) => ({
  hookEvent: 'UserPromptSubmit', sessionId: 'c-1', tmuxPane: 'zmx:work', tmuxSession: 'work', agent: 'claude', cwd: '/proj', timestamp: 1000, ...extra,
});

test('第一次见到绑定就落盘（0600），同一批心跳立即推进时间并合并落盘', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  assert.equal(ledger.recordHookEvent(evt()), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  assert.equal(ledger.recordHookEvent(evt({ hookEvent: 'Stop', timestamp: 2000 })), false);
  assert.equal(ledger.recordHookEvent(evt({ hookEvent: 'PreToolUse', timestamp: 3000 })), false);
  assert.equal(ledger.recordHookEvent(evt({ hookEvent: 'SessionEnd', timestamp: 2500 })), false);

  assert.equal(ledger.get('work').seenAt, 3000);
  assert.equal(loadBindings(file).sessions.work.seenAt, 1000, 'only identity changes require an immediate write');
  ledger.flushSeenAt();
  const entry = loadBindings(file).sessions.work;
  assert.deepEqual({ agent: entry.agent, conversationId: entry.conversationId, cwd: entry.cwd, seenAt: entry.seenAt },
    { agent: 'claude', conversationId: 'c-1', cwd: '/proj', seenAt: 3000 });
  const inode = fs.statSync(file).ino;
  ledger.flushSeenAt();
  assert.equal(fs.statSync(file).ino, inode, 'an empty batch does not rewrite the ledger');
});

test('a failed heartbeat flush propagates the storage error and keeps the batch dirty', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  ledger.recordHookEvent(evt());
  ledger.recordHookEvent(evt({ hookEvent: 'PreToolUse', timestamp: 2000 }));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(tmp);
  assert.throws(() => ledger.flushSeenAt(), { code: 'EISDIR' });
  assert.equal(loadBindings(file).sessions.work.seenAt, 1000);
  fs.rmdirSync(tmp);
  ledger.flushSeenAt();
  assert.equal(loadBindings(file).sessions.work.seenAt, 2000);
});

test('换了对话就改写；比当前绑定更早触发的迟到事件不能把它改回去', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  ledger.recordHookEvent(evt());
  assert.equal(ledger.recordHookEvent(evt({ sessionId: 'c-2', timestamp: 5000 })), true);
  assert.equal(ledger.recordHookEvent(evt({ sessionId: 'c-1', hookEvent: 'Stop', timestamp: 4000 })), false);
  assert.equal(loadBindings(file).sessions.work.conversationId, 'c-2');
});

test('a tool hook cannot replace the session directory, and a new conversation cannot inherit it', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  ledger.recordHookEvent(evt({ hookEvent: 'SessionStart' }));
  ledger.recordHookEvent(evt({ hookEvent: 'PostToolUse', cwd: '/other', timestamp: 2000 }));
  assert.equal(ledger.get('work').cwd, '/proj');
  ledger.recordHookEvent(evt({ sessionId: 'c-2', cwd: undefined, timestamp: 3000 }));
  assert.equal(loadBindings(file).sessions.work.cwd, '');
});

test('Claude 的自定义配置目录从对话记录路径认出来，默认目录不记，看不出来的事件不改它', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  const transcript = (root, id = 'c-1') => path.join(root, 'projects', '-proj', `${id}.jsonl`);
  const saved = () => loadBindings(file).sessions.work.configDir;
  ledger.recordHookEvent(evt({ transcriptPath: transcript(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')) }));
  assert.equal('configDir' in ledger.get('work'), false);
  assert.equal(ledger.recordHookEvent(evt({ transcriptPath: transcript('/x'), timestamp: 2000 })), true);
  assert.equal(saved(), '/x');
  for (const transcriptPath of [undefined, '/y/.claude/p.jsonl', transcript('/y', 'other'), 'projects/-proj/c-1.jsonl']) {
    assert.equal(ledger.recordHookEvent(evt({ transcriptPath, timestamp: 3000 })), false, String(transcriptPath));
  }
  assert.equal(saved(), '/x');
  ledger.recordHookEvent(evt({ sessionId: 'c-2', timestamp: 4000 }));
  assert.equal(saved(), undefined, 'a new conversation does not inherit it');
  ledger.recordHookEvent(evt({ agent: 'codex', sessionId: 'c-3', transcriptPath: transcript('/x', 'c-3'), timestamp: 5000 }));
  assert.equal(saved(), undefined);
});

test('标题的判断依据跟着会话走：换对话、换 agent、退出后重开、改名都带着，变了才写盘', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  const titles = { conversationId: 'c-1', knownName: 'foo', choice: 'hare' };
  ledger.recordHookEvent(evt());
  ledger.setTitleState(ledger.get('work'), titles);
  assert.deepEqual(loadBindings(file).sessions.work.titles, titles);
  const inode = fs.statSync(file).ino;
  ledger.setTitleState(ledger.get('work'), { ...titles });
  assert.equal(fs.statSync(file).ino, inode);
  ledger.recordHookEvent(evt({ sessionId: 'c-2', timestamp: 2000 }));
  ledger.recordHookEvent(evt({ sessionId: 'c-2', hookEvent: 'SessionEnd', timestamp: 3000 }));
  ledger.recordHookEvent(evt({ sessionId: 'c-3', agent: 'codex', timestamp: 4000 }));
  ledger.rename('work', 'api');
  assert.deepEqual(loadBindings(file).sessions.api.titles, titles);
  ledger.recordHookEvent(evt({ tmuxSession: 'other', tmuxPane: 'zmx:other', sessionId: 'c-3', agent: 'codex', timestamp: 5000 }));
  assert.equal(loadBindings(file).sessions.other.titles, undefined, '对话搬到别的会话，那边重新认名字');
  assert.deepEqual(loadBindings(file).sessions.api.titles, titles, '原来的会话还在，它记的不丢');
  ledger.recordHookEvent(evt({ tmuxSession: 'api', tmuxPane: 'zmx:work', sessionId: 'c-3', agent: 'codex', timestamp: 6000 }));
  assert.deepEqual(loadBindings(file).sessions.api.titles, titles);
});

test('reconciliation keeps skipped zmx bindings until this daemon observes their sockets', () => {
  const file = tmpFile();
  const boot = { bootId: 'current' };
  let clock = ZMX_GONE_CONFIRM_MS * 2;
  const binding = (name, extra) => ({
    tmuxPane: 'zmx:' + name, agent: 'claude', conversationId: 'conv-' + name, seenAt: 1, ...extra,
  });
  fs.writeFileSync(file, JSON.stringify({ version: 2, sessions: {}, zmxSessions: {
    skipped: binding('skipped'),
    old: binding('old', { zmxGoneBoot: 'previous', zmxGoneAt: 1 }),
    closing: binding('closing', { zmxGoneBoot: boot.bootId, zmxGoneAt: clock }),
  } }));
  const ledger = createBindingLedger({ file, now: () => clock });
  ledger.reconcileZmx(new Set(), boot);
  // A hook can have stayed in the daemon's on-disk inbox since before the reboot.
  ledger.recordHookEvent(evt({ tmuxSession: 'skipped', tmuxPane: 'zmx:skipped', sessionId: 'conv-skipped' }));
  clock += ZMX_GONE_CONFIRM_MS;
  ledger.reconcileZmx(new Set(), boot);
  let entries = loadBindings(file).sessions;
  assert.deepEqual(Object.keys(entries).sort(), ['old', 'skipped']);
  assert.equal(entries.old.zmxGoneBoot, undefined);
  assert.equal(entries.skipped.zmxGoneAt, undefined);
  assert.equal(ledger.hasUnconfirmedZmxGone(), false);
  ledger.reconcileZmx(new Set(['skipped']), boot);
  ledger.reconcileZmx(new Set(), boot);
  assert.equal(ledger.hasUnconfirmedZmxGone(), true);
  clock += ZMX_GONE_CONFIRM_MS;
  ledger.reconcileZmx(new Set(), boot);
  entries = loadBindings(file).sessions;
  assert.deepEqual(Object.keys(entries), ['old']);
});

test('不认识的 agent、不合法的对话 ID、不在 zmx 里的事件都不记', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  assert.equal(ledger.recordHookEvent(evt({ agent: '' })), false);
  assert.equal(ledger.recordHookEvent(evt({ agent: 'gemini' })), false);
  assert.equal(ledger.recordHookEvent(evt({ sessionId: 'x; rm -rf ~' })), false);
  assert.equal(ledger.recordHookEvent(evt({ tmuxSession: '' })), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(isValidConversationId('6413b165-4754-4028-8af3-23e0cd88ce4d'), true);
  assert.equal(isValidConversationId('ses_3f2a9c0d1e7bXYZ'), true);
  assert.equal(isValidConversationId('--resume'), false);
});

test('agy 的对话也登记（显示对话 ID、任务跟随），换成别的 agent 时被新对话覆盖', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  assert.equal(ledger.recordHookEvent(evt({ agent: 'agy', hookEvent: 'SessionStart', sessionId: '9f1c2d3e-0000-4000-8000-000000000001' })), true);
  assert.equal(ledger.forActiveSession('work')?.conversationId, '9f1c2d3e-0000-4000-8000-000000000001');
  assert.equal(loadBindings(file).sessions.work.agent, 'agy');
  assert.equal(ledger.recordHookEvent(evt({ agent: 'codex', sessionId: 'codex-2', timestamp: 2000 })), true);
  assert.deepEqual([ledger.get('work').agent, ledger.get('work').conversationId], ['codex', 'codex-2']);
});

test('SessionEnd：只标记当前绑定的那个对话为结束；之后同一会话起新对话会覆盖掉结束标记', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  ledger.recordHookEvent(evt());
  assert.equal(ledger.recordHookEvent(evt({ hookEvent: 'SessionEnd', sessionId: 'other', timestamp: 2000 })), false);
  assert.equal(ledger.recordHookEvent(evt({ hookEvent: 'SessionEnd', timestamp: 2000 })), true);
  assert.equal(loadBindings(file).sessions.work.endedAt, 2000);
  assert.equal(ledger.forActiveSession('work'), null, '结束了的对话不再报给 Dashboard');

  assert.equal(ledger.recordHookEvent(evt({ sessionId: 'c-3', timestamp: 3000 })), true);
  const entry = loadBindings(file).sessions.work;
  assert.equal(entry.conversationId, 'c-3');
  assert.equal(entry.endedAt, undefined);
});

test('同一个对话被别的会话接过去：旧会话的条目标成结束，恢复时不会两处都接回', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  ledger.recordHookEvent(evt());
  ledger.recordHookEvent(evt({ tmuxSession: 'other', timestamp: 2000 }));
  const { work, other } = loadBindings(file).sessions;
  assert.equal(work.endedAt, work.seenAt);
  assert.equal(other.endedAt, undefined);
  assert.equal(ledger.forActiveSession('work'), null);
});

test('改名迁移、停止会话只删对应的条目', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  ledger.recordHookEvent(evt());
  ledger.recordHookEvent(evt({ tmuxSession: 'cc-b', sessionId: 'c-b', timestamp: 2000 }));

  assert.equal(ledger.rename('work', 'renamed'), true);
  assert.equal(ledger.rename('missing', 'x'), false);
  assert.deepEqual(Object.keys(loadBindings(file).sessions).sort(), ['cc-b', 'renamed']);

  assert.equal(ledger.removeSession('cc-b'), true);
  assert.deepEqual(Object.keys(loadBindings(file).sessions), ['renamed']);
});

test('v2 ledger only restores the migrated zmx dialogue after the upgrade', () => {
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ version: 2, sessions: {
    work: { tmuxPane: '%1', agent: 'claude', conversationId: 'old' },
    other: { tmuxPane: '%2', agent: 'codex', conversationId: 'other-id' },
  },
    zmxSessions: { work: { tmuxPane: 'zmx:work', conversationId: 'c-1', resurrectPane: {}, serverPid: 0 } } }));
  const log = path.join(path.dirname(file), 'daemon.log');
  const before = fs.readFileSync(file);
  assert.equal(loadBindings(file).sessions.work.conversationId, 'c-1');
  assert.deepEqual(fs.readFileSync(file), before);
  assert.equal(fs.existsSync(log), false);
  const ledger = createBindingLedger({ file });
  assert.equal(ledger.recordHookEvent(evt({ tmuxPane: '%1' })), false);
  assert.deepEqual(loadBeforeUpgrade(file), { version: 2, sessions: {}, zmxSessions: { work: { tmuxPane: 'zmx:work', conversationId: 'c-1' } } });
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /tmux.*"work".*"claude".*"old"/);
  assert.match(lines[1], /tmux.*"other".*"codex".*"other-id"/);
  createBindingLedger({ file });
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), lines);
});

test('opening a v3 ledger makes every zmx binding readable on rollback', () => {
  const file = tmpFile();
  const sessions = {
    work: { tmuxPane: 'zmx:work', agent: 'codex', conversationId: 'conv-work', seenAt: 123 },
    other: { tmuxPane: 'zmx:other', agent: 'opencode', conversationId: 'conv-other', endedAt: 456 },
  };
  fs.writeFileSync(file, JSON.stringify({ version: 3, sessions }));
  createBindingLedger({ file });
  assert.deepEqual(loadBeforeUpgrade(file), { version: 2, sessions: {}, zmxSessions: sessions });
});

test('forActiveSession：手动会话按 tmux 名、Dashboard 自建会话按 cc- 前缀找', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  ledger.recordHookEvent(evt({ tmuxSession: 'cc-new-claude-1', sessionId: 'c-x' }));
  const { dashboardTmuxName } = require('../lib/pty-manager');
  assert.equal(ledger.forActiveSession('new-claude-1', dashboardTmuxName).conversationId, 'c-x');
  assert.equal(ledger.forActiveSession('nothing', dashboardTmuxName), null);
});

test('damaged binding files surface the error and retain the original bytes', () => {
  const file = tmpFile();
  for (const contents of ['{', '{"version":1}', '{"version":1,"sessions":[]}']) {
    fs.writeFileSync(file, contents);
    assert.throws(() => createBindingLedger({ file }), /agent-bindings/);
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  }
});

test('v1 bindings migrate once using the recorded backend of each pane', () => {
  const file = tmpFile();
  const legacy = { version: 1, sessions: {
    one: { tmuxPane: '%1', conversationId: 'one' }, two: { tmuxPane: 'zmx:work', conversationId: 'two' },
  } };
  fs.writeFileSync(file, JSON.stringify(legacy));
  const ledger = createBindingLedger({ file });
  assert.equal(ledger.get('one'), null);
  assert.deepEqual(ledger.get('two'), legacy.sessions.two);
  const migrated = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(migrated, { version: 2, sessions: {}, zmxSessions: { two: legacy.sessions.two } });
  const inode = fs.statSync(file).ino;
  createBindingLedger({ file });
  assert.equal(fs.statSync(file).ino, inode);
});

test('an earlier Stop cannot reopen an ended binding after a daemon restart', () => {
  const file = tmpFile();
  const ledger = createBindingLedger({ file });
  ledger.recordHookEvent(evt());
  ledger.recordHookEvent(evt({ hookEvent: 'SessionEnd', timestamp: 3000 }));
  const restarted = createBindingLedger({ file });
  assert.equal(restarted.recordHookEvent(evt({ hookEvent: 'Stop', timestamp: 2000 })), false);
  assert.equal(loadBindings(file).sessions.work.seenAt, 3000);
});

test('startup resolves an older ledger with a pending history deletion once', () => {
  const file = tmpFile();
  const history = path.join(path.dirname(file), 'rollout.jsonl');
  const held = history + '.held';
  fs.writeFileSync(history, '{}\n');
  fs.linkSync(history, held);
  const stat = fs.lstatSync(history, { bigint: true });
  const prepared = JSON.stringify({ version: 2, sessions: {}, zmxSessions: {}, pendingHistoryDeletion: {
    filePath: history, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`,
    sessions: {}, zmxSessions: { work: { tmuxPane: 'zmx:work', conversationId: 'c-1' } },
  } });
  fs.writeFileSync(file, prepared);
  assert.equal(loadBeforeUpgrade(file).zmxSessions.work.conversationId, 'c-1');
  assert.equal(loadBindings(file).sessions.work.conversationId, 'c-1');
  assert.equal(createBindingLedger({ file }).get('work').conversationId, 'c-1');
  assert.equal('pendingHistoryDeletion' in JSON.parse(fs.readFileSync(file)), false);
  fs.unlinkSync(history);
  fs.writeFileSync(file, prepared);
  assert.equal(createBindingLedger({ file }).get('work'), null);
  fs.writeFileSync(file, prepared);
  fs.writeFileSync(history, '{}\n');
  assert.equal(createBindingLedger({ file }).get('work'), null);
  assert.equal(fs.readFileSync(history, 'utf8'), '{}\n');
});
