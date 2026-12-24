// packages/server/tests/migrations.test.js
// relay 侧的对话迁移编排（docs/agent-tasks.md 第 5 节，packages/server/migrations.js）：
// 判权（只能迁自己的会话、目标必须是自己的机器、看不见 = 不存在且回 migration_error）、步骤往返与数据面转发、
// 租约、收尾时任务 / 归属跟到新会话、relay 重启后转回滚并在机器重连时执行。
// 真 relay + 测试扮演的开发机（按 daemon 的协议回 migrate_step）+ 真浏览器连接（tests/helpers/task-relay.js）。
// 两台真 daemon + 真 git + 替身 agent 的端到端在根目录 tests/migration-e2e.test.js。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startTaskRelay, waitFor, S } = require('./helpers/task-relay.js');

let h;
const CAPS = ['messaging/1', 'tasks/1', 'stats/1', 'migrate/2'];
const projectFolders = require('../session-folders.mts');
const CONV = '11111111-2222-3333-4444-555555555555';

before(async () => {
  h = await startTaskRelay({
    users: [['admin', 'admin-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']],
    machines: ['mA', 'mB', 'mBob', 'mShared'],
  });
  h.machineTokens.setDefaultOwner('mA', 'alice');
  h.machineTokens.setDefaultOwner('mB', 'alice');
  h.machineTokens.setDefaultOwner('mBob', 'bob');
  h.owners.setOwner('mA', 'bobs', 'bob');
  for (const id of ['a1', 'a2', 'a3', 'a4', 'a5', 'ctl']) h.owners.setOwner('mA', id, 'alice');
  h.owners.setOwner('mB', 'b0', 'alice');
  h.owners.setOwner('mShared', 'sa', 'alice');
  h.owners.setOwner('mShared', 'sb', 'bob');
});

after(async () => { await h.stop(); });

test('folder transfer survives restart between the folder commit and the migration checkpoint', async () => {
  projectFolders.init(h.dataDir);
  const folder = projectFolders.createFolder('alice', 'Project');
  const source = { machineId: 'workbox', sessionId: 'main' };
  const target = { machineId: 'laptop-a', sessionId: 'main' };
  projectFolders.assignSession('alice', source.machineId, source.sessionId, folder.id);
  const record = { id: 'mg-abc1234567', state: 'finishing', owner: 'alice', source, target, foldersTransferred: false, events: [], updatedAt: Date.now() };
  fs.appendFileSync(path.join(h.dataDir, 'migrations.jsonl'), JSON.stringify({ m: record }) + '\n');
  projectFolders.transferSession(source, target, record.id);
  projectFolders.init(h.dataDir);
  await h.restart();
  try {
    const browser = await h.browser('alice');
    await browser.req('migrate_retry', { migrationId: record.id }, ['migration']);
    await waitFor(() => h.relay._migrations.get(record.id).state === 'done', 'finish retried');
    assert.equal(projectFolders.folderOf('alice', target.machineId, target.sessionId), folder.id);
    assert.equal(projectFolders.folderOf('alice', source.machineId, source.sessionId), null);
  } finally { h.closeAll(); }
});

test('recovery preserves a completed v5 folder transfer without a migration checkpoint', async () => {
  projectFolders.init(h.dataDir);
  const folder = projectFolders.createFolder('alice', 'Project');
  const source = { machineId: 'workbox', sessionId: 'draft' };
  const target = { machineId: 'laptop-a', sessionId: 'draft' };
  projectFolders.assignSession('alice', source.machineId, source.sessionId, folder.id);
  const record = { id: 'mg-abc1234568', state: 'finishing', owner: 'alice', source, target, events: [], updatedAt: Date.now() };
  fs.appendFileSync(path.join(h.dataDir, 'migrations.jsonl'), JSON.stringify({ m: record }) + '\n');
  projectFolders.transferSession(source, target, record.id);
  const file = path.join(h.dataDir, projectFolders.FILE_NAME);
  const old = JSON.parse(fs.readFileSync(file, 'utf8'));
  old.version = 5;
  delete old.transferReceipts;
  fs.writeFileSync(file, JSON.stringify(old));
  projectFolders.init(h.dataDir);
  await h.restart();
  try {
    const browser = await h.browser('alice');
    await browser.req('migrate_retry', { migrationId: record.id }, ['migration']);
    await waitFor(() => h.relay._migrations.get(record.id).state === 'done', 'finish retried');
    projectFolders.init(h.dataDir);
    assert.equal(projectFolders.folderOf('alice', target.machineId, target.sessionId), folder.id);
  } finally { h.closeAll(); }
});

test('rolling back a reservation preserves a later independent claim even by the same account', async () => {
  const target = { machineId: 'mB', sessionId: 'replacement' };
  const source = { machineId: 'mA', sessionId: 'former' };
  const record = { id: 'mg-abc1234569', state: 'starting', owner: 'alice', source, target, events: [], updatedAt: Date.now() };
  fs.appendFileSync(path.join(h.dataDir, 'migrations.jsonl'), JSON.stringify({ m: record }) + '\n');
  h.owners.reserveMigrationTarget(target.machineId, target.sessionId, 'alice', record.id);
  h.owners.removeOwner(target.machineId, target.sessionId);
  h.owners.claimOwner(target.machineId, target.sessionId, 'alice');
  h.owners.addShare(target.machineId, target.sessionId, 'bob');
  await h.restart();
  try {
    const machine = await h.machine('mB', [], { capabilities: CAPS });
    daemon(machine, { rollback: () => ({ cleaned: true, left: [] }) });
    await waitFor(() => h.relay._migrations.get(record.id).rollback.targetCleaned, 'rollback confirmation');
    assert.equal(h.owners.getOwner(target.machineId, target.sessionId), 'alice');
    assert.deepEqual(h.owners.getShares(target.machineId, target.sessionId), ['bob']);
  } finally { h.closeAll(); }
});

test('matching migration reservation is released with its shares in one database write', async () => {
  const machineId = 'workbox', sessionId = 'reserved', id = 'mg-abc123456a';
  h.owners.reserveMigrationTarget(machineId, sessionId, 'alice', id);
  h.owners.addShare(machineId, sessionId, 'bob');
  const db = path.join(h.dataDir, 'users.db');
  fs.renameSync(db, db + '.saved');
  fs.mkdirSync(db);
  try {
    assert.throws(() => h.owners.releaseMigrationTarget(machineId, sessionId, id), { code: 'EISDIR' });
    await h.owners.init();
    assert.equal(h.owners.getOwner(machineId, sessionId), 'alice');
    assert.deepEqual(h.owners.getShares(machineId, sessionId), ['bob']);
  } finally {
    fs.rmdirSync(db);
    fs.renameSync(db + '.saved', db);
  }
  h.owners.releaseMigrationTarget(machineId, sessionId, id);
  await h.owners.init();
  assert.equal(h.owners.getOwner(machineId, sessionId), null);
  assert.deepEqual(h.owners.getShares(machineId, sessionId), []);
});

test('replay expires completed migration history by its persisted update time', async () => {
  const file = path.join(h.dataDir, 'migrations.jsonl');
  const old = Date.now() - 40 * 86400_000, recent = Date.now() - 2 * 86400_000;
  const rows = [['old', 'done', old], ['recent', 'done', recent], ['unresolved', 'failed', old], ['plan', 'planned', old]];
  fs.appendFileSync(file, rows.map(([id, state, updatedAt]) => JSON.stringify({ m: { id, state, updatedAt, events: [] } })).join('\n') + '\n');
  await h.restart();
  const migrations = h.relay._migrations;
  assert.equal(migrations.get('old'), null);
  assert.equal(migrations.get('recent').updatedAt, recent);
  assert.equal(migrations.get('unresolved').updatedAt, old);
  assert.equal(migrations.get('plan').state, 'canceled');
  assert.ok(migrations.get('plan').updatedAt > recent);
  assert.ok(!fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).some(row => JSON.parse(row).m.id === 'old'));
});

/** 扮演 daemon 的迁移模块：按步骤名回 migrate_result；源机按 fileId 供块，目标机 receive 时真的经 relay 拉块。 */
function daemon(ws, steps, files = {}) {
  // h.machine 返回前（register 刚到）relay 就可能下发步骤（重连后续跑回滚）：已收到的先补处理
  for (const msg of ws.msgs.filter((m) => m.type === 'migrate_step')) handle(msg);
  ws.on('message', (d) => handle(JSON.parse(d)));
  function handle(msg) {
    if (msg.type === 'migrate_pull') {
      const buf = files[msg.fileId];
      const data = buf.subarray(msg.offset, msg.offset + 4);
      ws.send(JSON.stringify({ type: 'migrate_chunk', migrationId: msg.migrationId, fileId: msg.fileId, offset: msg.offset, data: data.toString('base64'), eof: msg.offset + 4 >= buf.length }));
      return;
    }
    if (msg.type !== 'migrate_step') return;
    Promise.resolve().then(() => steps[msg.step](msg.args, msg)).then(
      (result) => ws.send(JSON.stringify({ type: 'migrate_result', migrationId: msg.migrationId, step: msg.step, ok: true, result })),
      (e) => ws.send(JSON.stringify({ type: 'migrate_result', migrationId: msg.migrationId, step: msg.step, ok: false, error: { message: e.message } })),
    );
  }
}

/** 目标机 receive：按清单逐块经 relay 拉，拼起来交给 got。 */
function receiveVia(ws, got) {
  return (args, msg) => new Promise((resolve) => {
    const out = {};
    let pending = args.manifest.length;
    const onMsg = (d) => {
      const c = JSON.parse(d);
      if (c.type !== 'migrate_chunk' || c.migrationId !== msg.migrationId) return;
      out[c.fileId] = Buffer.concat([out[c.fileId] || Buffer.alloc(0), Buffer.from(c.data, 'base64')]);
      if (!c.eof) ws.send(JSON.stringify({ type: 'migrate_pull', migrationId: msg.migrationId, fileId: c.fileId, offset: c.offset + 4 }));
      else if (--pending === 0) { ws.off('message', onMsg); got(out); resolve({ bytes: 9 }); }
    };
    ws.on('message', onMsg);
    for (const f of args.manifest) ws.send(JSON.stringify({ type: 'migrate_pull', migrationId: msg.migrationId, fileId: f.id, offset: 0 }));
    ws.send(JSON.stringify({ type: 'migrate_progress', migrationId: msg.migrationId, bytes: 0, totalBytes: 9 }));
  });
}

const PREP = { cwd: '/w/a', files: [{ kind: 'conversation', path: `${CONV}.jsonl`, size: 9 }], totalBytes: 9, agentVersion: '2.1.0', launchArgs: [], tmuxName: 'cc-a1',
  repo: { root: '/w', relCwd: 'a', origin: 'git@x:o/r.git', branch: 'main', head: 'h', unpushed: 0, dirty: 0, untracked: 0, skipped: [] }, warnings: [], blockers: [] };
const PROBE = { blockers: [], warnings: [], targetCwd: '/t/a', agentVersion: '2.1.0', git: { mode: 'worktree', targetRepo: '/t', branch: 'hare/migrate/21111111', worktree: '/t.hare' } };

test('confirmation revalidates the current source and target and invalidates an outdated plan', async () => {
  const source = await h.machine('mA', [S('a1', { conversationId: CONV })], { capabilities: CAPS });
  const target = await h.machine('mB', [S('b0')], { capabilities: CAPS });
  const alice = await h.browser('alice');
  daemon(source, { prepare: () => PREP });
  daemon(target, { probe: () => PROBE });
  try {
    const plan = await alice.req('migrate_plan', { machineId: 'mA', sessionId: 'a1', to: 'mB' }, ['migration']);
    const id = plan.migration.id;
    const migrations = h.relay._migrations;
    await waitFor(() => migrations.get(id).state === 'planned', 'planned');
    const browser = [...h.relay.browsers.values()].find(b => b.user.username === 'alice');
    const check = () => migrations._checkPlannedEndpoints(migrations._browserWho(browser), migrations.get(id));
    h.owners.setOwner('mB', 'other', 'bob');
    await target.sessions([S('b0'), S('other')]);
    assert.throws(check, { code: 'denied' });
    await target.sessions([S('b0')]);
    h.owners.setOwner('mA', 'a1', 'bob');
    try { assert.throws(check, { code: 'not_found' }); }
    finally { h.owners.setOwner('mA', 'a1', 'alice'); }
    // The owner still has a terminal but closed the conversation that was approved.
    await source.sessions([S('a1', { agent: 'shell' })]);
    const reply = await alice.req('migrate_confirm', { migrationId: id }, ['migration', 'migration_error']);
    assert.equal(reply.type, 'migration_error');
    assert.equal(migrations.get(id).state, 'blocked');
    assert.equal(migrations.leaseOf(CONV), null);
    assert.ok(!source.msgs.some(m => m.step === 'freeze'));
  } finally { h.closeAll(); }
});

test('判权：bob 看不见 alice 的会话 → migration_error not_found（不是 pty_error）；非自己的机器 / 共用账号机器在候选里灰掉；不能迁调用方自己', async () => {
  const mA = await h.machine('mA', [S('a1', { conversationId: CONV }), S('bobs')], { capabilities: CAPS });
  await h.machine('mB', [S('b0')], { capabilities: CAPS });
  await h.machine('mBob', [S('x')], { capabilities: CAPS });
  await h.machine('mShared', [S('sa'), S('sb')], { capabilities: CAPS });
  const alice = await h.browser('alice');
  const bob = await h.browser('bob');
  try {
    assert.ok(alice.msgs.some((m) => m.type === 'migrations' && Array.isArray(m.migrations)), '握手时推全量迁移列表');
    const denied = await bob.req('migrate_plan', { machineId: 'mA', sessionId: 'a1', to: 'mB' }, ['migration_error', 'pty_error', 'migration']);
    assert.equal(denied.type, 'migration_error');
    assert.equal(denied.error.code, 'not_found');
    const unknown = await alice.req('migrate_confirm', { migrationId: 'mg-nope00' }, ['migration_error', 'migration']);
    assert.equal(unknown.error.code, 'not_found');

    const cands = await alice.req('migrate_candidates', { machineId: 'mA', sessionId: 'a1' }, ['migration_candidates', 'migration_error']);
    assert.equal(cands.type, 'migration_candidates', JSON.stringify(cands));
    const by = Object.fromEntries(cands.machines.map((c) => [c.machineId, c]));
    assert.deepEqual(by.mB.blockers, []);
    assert.ok(by.mBob.blockers.some((b) => b.includes('不是你的机器')));
    assert.ok(by.mShared.blockers.some((b) => b.includes('共用账号')));
    assert.equal(cands.machines[0].machineId, 'mB', '能用的排前面');

    const disabled = await mA.call('a1', 'agent_migrate', { action: 'plan', session: { sessionId: 'bobs' } });
    assert.equal(disabled.error.code, 'migration_agents_disabled');
    const profile = await h.request('GET', '/api/me', { token: h.jwts.alice });
    assert.deepEqual(profile.body.migration, { allowAgents: false });
    assert.equal(profile.body.maxAutoWorkers, 2);
    assert.equal(profile.body.defaultHarness, 'claude');
    const saved = await h.request('PATCH', '/api/profile', {
      token: h.jwts.alice, body: { migration: { allowAgents: true }, defaultHarness: 'codex', maxAutoWorkers: 1 },
    });
    assert.equal(saved.body.migration.allowAgents, true);
    assert.equal(saved.body.defaultHarness, 'codex');
    assert.equal(saved.body.maxAutoWorkers, 1);
    const other = await h.request('GET', '/api/me', { token: h.jwts.bob });
    assert.equal(other.body.migration.allowAgents, false);
    await mA.sessions([S('a1', { conversationId: CONV }), S('ctl'), S('bobs')]);
    const localOnly = await mA.call('ctl', 'agent_migrate', { action: 'plan', session: { sessionId: 'a1' }, to: 'mB' });
    assert.equal(localOnly.error.code, 'denied');
    assert.equal(mA.msgs.some(m => m.type === 'migrate_step'), false);
    const foreign = await mA.call('a1', 'agent_migrate', { action: 'plan', session: { sessionId: 'bobs' } });
    assert.ok(['denied', 'not_found'].includes(foreign.error.code));
    await mA.sessions([S('a1', { conversationId: CONV, phase: 'running' }), S('ctl')]);
    const busy = await mA.call('ctl', 'agent_migrate', { action: 'plan', session: { sessionId: 'a1' } });
    assert.equal(busy.error.code, 'busy');
    const self = await mA.call('a1', 'agent_migrate', { action: 'plan', session: { machineId: 'mA', sessionId: 'a1' }, to: 'mB' });
    assert.equal(self.error.code, 'bad_request');
  } finally {
    h.closeAll();
  }
});

test('confirmation requires current source ownership and current destination access', async () => {
  const mA = await h.machine('mA', [S('a1', { conversationId: CONV }), S('ctl')], { capabilities: CAPS });
  const mB = await h.machine('mB', [S('b0')], { capabilities: CAPS });
  const alice = await h.browser('alice');
  daemon(mA, { prepare: () => PREP });
  daemon(mB, { probe: () => PROBE });
  const migrations = h.relay._migrations;
  const plan = async () => {
    const planned = await alice.req('migrate_plan', { machineId: 'mA', sessionId: 'a1', to: 'mB' }, ['migration']);
    const id = planned.migration.id;
    await waitFor(() => migrations.get(id).state === 'planned', 'planned');
    return id;
  };
  const confirmBrowser = id => alice.req('migrate_confirm', { migrationId: id }, ['migration_error', 'migration']);
  const confirmAgent = id => mA.call('ctl', 'agent_migrate', { action: 'confirm', id });
  const assertInvalidated = id => {
    assert.equal(migrations.get(id).state, 'blocked');
    assert.equal(migrations.leaseOf(CONV), null);
  };
  try {
    const profile = await h.request('PATCH', '/api/profile', { token: h.jwts.alice, body: { migration: { allowAgents: true } } });
    assert.equal(profile.body.migration.allowAgents, true);
    const sourcePlan = await plan();
    h.owners.setOwner('mA', 'a1', 'bob');
    assert.equal((await confirmBrowser(sourcePlan)).error.code, 'not_found');
    assertInvalidated(sourcePlan);
    assert.deepEqual(migrations.get(sourcePlan).plan.blockerCodes, [{ code: 'not_found' }]);
    h.owners.setOwner('mA', 'a1', 'alice');

    for (const confirm of [confirmBrowser, confirmAgent]) {
      const targetPlan = await plan();
      h.owners.setOwner('mB', 'b0', 'bob');
      h.machineTokens.setDefaultOwner('mB', 'bob');
      assert.equal((await confirm(targetPlan)).error.code, 'denied');
      assertInvalidated(targetPlan);
      h.owners.setOwner('mB', 'b0', 'alice');
      h.machineTokens.setDefaultOwner('mB', 'alice');
    }

    const sharedPlan = await plan();
    h.owners.setOwner('mB', 'b0', 'bob');
    await mB.sessions([S('b0'), S('alice-session')]);
    assert.equal((await confirmBrowser(sharedPlan)).error.code, 'denied');
    assertInvalidated(sharedPlan);
    const { blockers, blockerCodes } = migrations.get(sharedPlan).plan;
    assert.deepEqual(blockerCodes, [{ code: 'place_machine_shared' }]);
    assert.match(blockers.join(), /共用账号机器/);
    assert.equal(mA.msgs.some(m => m.type === 'migrate_step' && m.step === 'freeze'), false);
  } finally {
    h.machineTokens.setDefaultOwner('mB', 'alice');
    h.owners.setOwner('mB', 'b0', 'alice');
    h.owners.setOwner('mA', 'a1', 'alice');
    h.closeAll();
  }
});

test('完整一次：规划（源 prepare + 目标 probe）→ 确认 → 冻结 / 打包 / 目标经 relay 拉块 / 落地 / 启动（验证中）/ 收尾；任务与归属跟到新会话；租约随状态；重试源收尾保留目标文件夹', async () => {
  const mA = await h.machine('mA', [S('a1', { conversationId: CONV }), S('ctl')], { capabilities: CAPS });
  const mB = await h.machine('mB', [S('b0')], { capabilities: CAPS });
  const alice = await h.browser('alice');
  projectFolders.init(h.dataDir);
  const folder = projectFolders.createFolder('alice', 'Project');
  projectFolders.assignSession('alice', 'mA', 'a1', folder.id);
  h.owners.setOwner('mB', 'a1', 'bob');
  h.owners.addShare('mB', 'a1-m', 'bob');
  const targetId = 'a1-m3';
  const payload = Buffer.from('对话内容');
  let received = null;
  const seen = [];
  daemon(mA, {
    prepare: () => (seen.push('A:prepare'), PREP),
    freeze: () => (seen.push('A:freeze'), { mode: 'shell' }),
    pack: () => (seen.push('A:pack'), { manifest: [{ id: 'f0', kind: 'conversation', size: payload.length, sha256: 'x' }], totalBytes: payload.length }),
    finish: (args) => (seen.push(`A:finish→${args.targetSessionId}`), { pending: ['archive pending'] }),
  }, { f0: payload });
  daemon(mB, {
    probe: () => (seen.push('B:probe'), PROBE),
    receive: receiveVia(mB, (out) => { received = out; seen.push('B:receive'); }),
    apply: () => (seen.push('B:apply'), { targetCwd: '/t.hare/a', warnings: [], occupiedSessionIds: ['a1-m2'] }),
    start: async (args, msg) => {
      seen.push('B:start');
      assert.equal(args.sessionName, `cc-${targetId}`);
      assert.equal(h.owners.getOwner('mB', targetId), 'alice', 'owner registered before the daemon starts the terminal');
      assert.deepEqual(h.owners.getShares('mB', targetId), []);
      mB.send(JSON.stringify({ type: 'migrate_progress', migrationId: msg.migrationId, phase: 'verifying', tmuxSession: args.sessionName }));
      await waitFor(() => h.relay._migrations.records.get(msg.migrationId).state === 'verifying', '进入验证');
      // 验证期间：租约挡住派活
      const blocked = await mA.call('ctl', 'agent_task_create', { title: 'x', assignTo: { machineId: 'mA', sessionId: 'a1' } });
      seen.push(`lease:${blocked.error?.code}`);
      return { targetCwd: '/t.hare/a', command: `claude --resume ${CONV} …` };
    },
  });
  try {
    const task = (await mA.call('ctl', 'agent_task_create', { title: '跟随', assignTo: { machineId: 'mA', sessionId: 'a1' } })).result.task;
    const coordinator = { machineId: 'mA', sessionId: 'ctl' };
    const queued = (await mA.call('a1', 'agent_task_create', { title: 'Check', assignTo: coordinator })).result.task;
    const deferred = (await mA.call('a1', 'agent_task_create', {
      title: 'Release', assignTo: coordinator, blockedBy: [queued.id],
    })).result.task;
    const sent = await mA.call('a1', 'agent_send', { to: [coordinator], text: 'Ready?' });
    const messageId = sent.result.messages[0].id;
    const waiting = mA.call('a1', 'agent_wait', { messages: [messageId], until: 'reply' });
    const planned = await alice.req('migrate_plan', { machineId: 'mA', sessionId: 'a1' }, ['migration', 'migration_error']);
    assert.equal(planned.migration.target.machineId, 'mB', '不给 to：用推荐第一的机器');
    const id = planned.migration.id;
    const rec = () => h.relay._migrations.records.get(id);
    await waitFor(() => rec().state === 'planned', 'planned');
    assert.equal(h.relay._migrations.blockingMigration('mA', 'a1'), null, '规划阶段不占租约（冻结时才占）');
    assert.equal(rec().plan.resumeCommand.includes(`--resume ${CONV}`), true);
    // 同一对话不能再发起一次
    const dup = await alice.req('migrate_plan', { machineId: 'mA', sessionId: 'a1', to: 'mB' }, ['migration', 'migration_error']);
    assert.equal(dup.error.code, 'conflict');

    await alice.req('migrate_confirm', { migrationId: id }, ['migration', 'migration_error']);
    await waitFor(() => rec().state === 'done', 'done', 5000);
    assert.deepEqual(seen, ['A:prepare', 'B:probe', 'A:freeze', 'A:pack', 'B:receive', 'B:apply', 'B:start', 'lease:migrating', `A:finish→${targetId}`]);
    assert.equal(received.f0.toString(), '对话内容', '数据块经 relay 原样转发');
    const states = rec().events.map((e) => e.kind);
    assert.deepEqual(states, ['planning', 'planned', 'freezing', 'copying', 'starting', 'verifying', 'finishing', 'done']);
    assert.equal(h.owners.getOwner('mB', 'a1'), 'bob', '保留历史归属');
    assert.deepEqual(h.owners.getShares('mB', 'a1-m'), ['bob'], '保留历史共享');
    assert.equal(h.owners.getOwner('mB', targetId), 'alice', '新会话登记同一个主人');
    assert.equal(projectFolders.folderOf('alice', 'mB', targetId), folder.id);
    assert.equal(projectFolders.folderOf('alice', 'mA', 'a1'), null);
    assert.deepEqual(h.relay._tasks.store.get(task.id).assignee.machineId, 'mB', '任务认领者跟到新会话');
    const destination = { machineId: 'mB', sessionId: targetId };
    assert.deepEqual(h.relay._tasks.store.get(queued.id).dispatch.from, destination);
    assert.deepEqual(h.relay._tasks.store.get(deferred.id).pendingAssignment.from, destination);
    await mA.call('ctl', 'agent_send', { replyTo: messageId, text: 'Ready.' });
    assert.equal((await waiting).result.reply.text, 'Ready.', '原连接收到给已迁移会话的回复');
    assert.equal(h.relay._migrations.blockingMigration('mA', 'a1'), null, '完成后租约释放');
    const pushed = [...alice.msgs].reverse().find((m) => m.type === 'migration' && m.migration.id === id).migration;
    assert.deepEqual(Object.keys(pushed).filter((k) => k.startsWith('_')), [], '内部字段不下发');
    assert.ok(!JSON.stringify(rec()).includes('"sha256"'), '传输清单用完就不留在记录里');
    assert.deepEqual(rec().finishPending, ['archive pending']);
    await alice.req('migrate_retry', { migrationId: id }, ['migration']);
    await waitFor(() => rec().state === 'done', 'finish retried');
    assert.equal(projectFolders.folderOf('alice', 'mB', targetId), folder.id, 'retry must not replace the target with the already-consumed source');
    await h.restart();
    projectFolders.init(h.dataDir);
    const sourceAgain = await h.machine('mA', [S('a1')], { capabilities: CAPS });
    daemon(sourceAgain, { finish: () => ({ pending: [] }) });
    const browserAgain = await h.browser('alice');
    await browserAgain.req('migrate_retry', { migrationId: id }, ['migration']);
    await waitFor(() => rec().state === 'done' && rec().finishPending.length === 0, 'finish retried after restart');
    assert.equal(projectFolders.folderOf('alice', 'mB', targetId), folder.id, 'persisted completion survives relay restart');


  } finally {
    h.closeAll();
  }
});

test('会话在子目录里干活：挂着的文档按仓库根换到目标机的位置，直接用已有仓库时也一样', async () => {
  const cases = [
    { sessionId: 'a4', prep: { relCwd: 'a', cwd: '/link/a' }, applied: { targetCwd: '/t.hare/a', git: { mode: 'worktree', targetRepo: '/t', worktree: '/t.hare' } }, root: '/t.hare' },
    { sessionId: 'a5', prep: { relCwd: '', cwd: '/w' }, applied: { targetCwd: '/t', git: { mode: 'reuse', targetRepo: '/t', worktree: null } }, root: '/t' },
    { sessionId: 'a5', prep: { relCwd: 'a', cwd: '/w/a' }, applied: { targetCwd: '/t/a', git: { mode: 'reuse', targetRepo: '/t', worktree: null } }, root: '/t' },
  ];
  for (const [i, { sessionId, prep, applied, root }] of cases.entries()) {
    const conversationId = `4444444${i}-2222-3333-4444-555555555555`;
    const mA = await h.machine('mA', [S(sessionId, { conversationId })], { capabilities: CAPS });
    const mB = await h.machine('mB', [], { capabilities: CAPS });
    const alice = await h.browser('alice');
    daemon(mA, { prepare: () => ({ ...PREP, cwd: prep.cwd, repo: { ...PREP.repo, relCwd: prep.relCwd } }), freeze: () => ({}),
      pack: () => ({ manifest: [], totalBytes: 0 }), finish: () => ({ pending: [] }) });
    daemon(mB, { probe: () => PROBE, receive: () => ({ bytes: 0 }), apply: () => ({ ...applied, warnings: [], occupiedSessionIds: [] }), start: () => ({}) });
    try {
      for (const target of ['/w/docs/plan.md', '/w/a/x.md', '/etc/notes.md']) {
        h.relay.shows.remember({ machineId: 'mA', sessionId }, { kind: 'md', target, title: target }, false, true);
      }
      const { migration: { id } } = await alice.req('migrate_plan', { machineId: 'mA', sessionId, to: 'mB' }, ['migration']);
      const rec = () => h.relay._migrations.records.get(id);
      await waitFor(() => rec().state === 'planned', 'planned');
      await alice.req('migrate_confirm', { migrationId: id }, ['migration']);
      await waitFor(() => rec().state === 'done', 'done', 5000);
      assert.deepEqual(rec().finishPending, []);
      const moved = h.relay.shows.states.get(JSON.stringify(['mB', rec().target.sessionId]));
      assert.deepEqual(moved.entries.map((e) => e.target).sort(), ['/etc/notes.md', `${root}/a/x.md`, `${root}/docs/plan.md`]);
    } finally {
      h.closeAll();
    }
  }
});

test('relay 在传输中重启：重放后转回滚，机器重连时先清目标、再拉起源 → rolled_back；目标在跑又联系不上时不拉起源（两边都不跑）', async () => {
  const mA = await h.machine('mA', [S('a2', { conversationId: '22222222-2222-3333-4444-555555555555' })], { capabilities: CAPS });
  const mB = await h.machine('mB', [S('b0')], { capabilities: CAPS });
  const alice = await h.browser('alice');
  daemon(mA, { prepare: () => PREP, freeze: () => ({ mode: 'shell' }), pack: () => new Promise(() => {}) });
  daemon(mB, { probe: () => PROBE });
  const planned = await alice.req('migrate_plan', { machineId: 'mA', sessionId: 'a2', to: 'mB' }, ['migration']);
  const id = planned.migration.id;
  await waitFor(() => h.relay._migrations.records.get(id).state === 'planned', 'planned');
  await alice.req('migrate_confirm', { migrationId: id }, ['migration']);
  await waitFor(() => h.relay._migrations.records.get(id).state === 'copying', 'copying');

  await h.restart();
  const rec = () => h.relay._migrations.records.get(id);
  assert.equal(rec().state, 'rolling_back');
  assert.equal(rec().error.step, 'copying');
  assert.equal(h.relay._migrations.blockingMigration('mA', 'a2').id, id, '回滚没完成前租约还在');
  const order = [];
  // 源先上线：目标还没清理，但 copying 阶段目标不可能在跑 → 可以先拉起源
  const A2 = await h.machine('mA', [S('a2', { conversationId: '22222222-2222-3333-4444-555555555555' })], { capabilities: CAPS });
  daemon(A2, { relaunch: () => (order.push('A:relaunch'), { relaunched: true }) });
  const B2 = await h.machine('mB', [S('b0')], { capabilities: CAPS });
  daemon(B2, { rollback: () => (order.push('B:rollback'), { cleaned: true, left: [] }) });
  await waitFor(() => rec().state === 'rolled_back', 'rolled_back', 5000);
  assert.ok(order.includes('A:relaunch') && order.includes('B:rollback'));
  assert.equal(h.relay._migrations.blockingMigration('mA', 'a2'), null);
  h.closeAll();

  // 目标可能在跑（启动 / 验证阶段失败）且目标离线：不拉起源，等到期 → failed，retry 后机器在线 → rolled_back
  const m3 = {
    id: 'mg-test000001', owner: 'alice', createdBy: 'alice', conversationId: '33333333-2222-3333-4444-555555555555', agent: 'claude', short: '33333333',
    source: { machineId: 'mA', sessionId: 'a3' }, target: { machineId: 'mB', sessionId: null }, state: 'rolling_back', plan: { blockers: [], warnings: [], files: [] },
    error: { step: 'starting', message: 'x' }, rollback: { sourceRelaunched: false, targetCleaned: false, targetMayRun: true, waitUntil: Date.now() - 1 }, finishPending: [], events: [],
    createdAt: Date.now(), updatedAt: Date.now(),
  };
  h.relay._migrations.records.set(m3.id, m3);
  const A3 = await h.machine('mA', [S('a3')], { capabilities: CAPS });
  let relaunched = false;
  daemon(A3, { relaunch: () => { relaunched = true; return {}; } });
  await h.relay._migrations._continueRollback(m3);
  assert.equal(m3.state, 'failed');
  assert.equal(relaunched, false, '目标可能在跑又联系不上：不拉起源');
  assert.match(m3.rollback.manual, /确认 mB 上没有在跑对话/);
  const B3 = await h.machine('mB', [S('b0')], { capabilities: CAPS });
  daemon(B3, { rollback: () => ({ cleaned: true, left: [] }) });
  const bw = await h.browser('alice');
  await bw.req('migrate_retry', { migrationId: m3.id }, ['migration']);
  await waitFor(() => m3.state === 'rolled_back', 'retry 后 rolled_back');
  assert.equal(relaunched, true);
  h.closeAll();
});

test('relay 重启后的回滚：源先重连、拉起源的步骤还没回来时目标也重连了 —— 目标这次触发不丢，不用等到期限过期', async () => {
  // 两台 daemon 重连的先后由各自的退避抖动决定。源先到时第一轮回滚只能拉起源（copying 阶段目标不可能在跑），
  // 拉起要在窗格里等提示符、送命令，几秒钟；目标正好在这几秒里重连。这次触发以前被「已经在跑一轮」直接丢掉，
  // 回滚停在 rolling_back，直到 10 分钟的期限过期标 failed（2026-11-30 CI 上 tests/migration-e2e.test.js 因此超时）。
  const conv = '44444444-2222-3333-4444-555555555555';
  h.owners.setOwner('mA', 'a4', 'alice');
  const mA = await h.machine('mA', [S('a4', { conversationId: conv })], { capabilities: CAPS });
  const mB = await h.machine('mB', [S('b0')], { capabilities: CAPS });
  const alice = await h.browser('alice');
  daemon(mA, { prepare: () => PREP, freeze: () => ({ mode: 'shell' }), pack: () => new Promise(() => {}) });
  daemon(mB, { probe: () => PROBE });
  const planned = await alice.req('migrate_plan', { machineId: 'mA', sessionId: 'a4', to: 'mB' }, ['migration']);
  const id = planned.migration.id;
  await waitFor(() => h.relay._migrations.records.get(id).state === 'planned', 'planned');
  await alice.req('migrate_confirm', { migrationId: id }, ['migration']);
  await waitFor(() => h.relay._migrations.records.get(id).state === 'copying', 'copying');

  await h.restart();
  const rec = () => h.relay._migrations.records.get(id);
  assert.equal(rec().state, 'rolling_back');
  const order = [];
  let releaseRelaunch = () => {};
  const relaunchHeld = new Promise((resolve) => { releaseRelaunch = resolve; });
  const A2 = await h.machine('mA', [S('a4', { conversationId: conv })], { capabilities: CAPS });
  daemon(A2, { relaunch: async () => { order.push('A:relaunch'); await relaunchHeld; return { relaunched: true }; } });
  await waitFor(() => order.includes('A:relaunch'), '源机收到拉起');
  const B2 = await h.machine('mB', [S('b0')], { capabilities: CAPS });
  daemon(B2, { rollback: () => (order.push('B:rollback'), { cleaned: true, left: [] }) });
  releaseRelaunch();
  await waitFor(() => rec().state === 'rolled_back', 'rolled_back（目标重连那次触发没丢）', 5000);
  assert.deepEqual(order, ['A:relaunch', 'B:rollback']);
  assert.equal(h.relay._migrations.blockingMigration('mA', 'a4'), null);
  h.closeAll();
});
