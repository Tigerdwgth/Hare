// packages/server/tests/task-store.test.js
// 任务台账（task-store.js）：真文件上的创建、变更、重放、截断末行、保留期、压实、限额、接活标记。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createTaskStore, summary, full, MAX_EVENTS, RETENTION_MS } = require('../task-store.js');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-task-store-')));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

let fileSeq = 0;
function open(opts = {}) {
  const file = opts.file || path.join(TMP, `t${++fileSeq}.jsonl`);
  const clock = opts.clock || { t: 1_000_000 };
  const store = createTaskStore({ file, now: () => clock.t, ...opts.extra });
  store.load();
  return { store, file, clock };
}

const draft = (owner = 'alice', extra = {}) => ({
  owner, title: '跑通训练', body: '正文', priority: 'P1', createdBy: { user: owner }, reviewer: 'human', requirements: {}, ...extra,
});

test('创建 / 变更 / 重放：任务号单调，version、statusSince、doneAt 按规则变化；重放后逐字一致', () => {
  const { store, file, clock } = open();
  const t1 = store.create(draft(), { actor: 'alice', kind: 'created' });
  const t2 = store.create(draft('bob'), { actor: 'bob', kind: 'created' });
  assert.equal(t1.id, 'T-1');
  assert.equal(t2.id, 'T-2');
  assert.equal(t1.version, 1);
  clock.t += 1000;
  store.update(t1, { status: 'in_progress', assignee: { machineId: 'm', sessionId: 's', agent: 'claude' }, claimedAt: clock.t },
    [{ actor: 'alice@m/s', kind: 'claimed' }]);
  assert.equal(t1.version, 2);
  assert.equal(t1.statusSince, clock.t);
  clock.t += 1000;
  store.update(t1, { status: 'done', result: '好了' }, [{ actor: 'alice@m/s', kind: 'done' }]);
  assert.equal(t1.doneAt, clock.t);
  clock.t += 1000;
  store.update(t1, { status: 'todo' }, [{ actor: 'alice', kind: 'reopened' }]);
  assert.equal(t1.doneAt, null, '离开终态清掉 doneAt');
  store.close();

  const { store: again } = open({ file, clock });
  assert.deepEqual(full(again.get('T-1')), full(t1));
  assert.deepEqual(summary(again.get('T-2')), summary(t2));
  assert.equal(summary(t1).events, undefined);
  assert.deepEqual(summary(t1).lastEvent, t1.events[t1.events.length - 1]);
  assert.equal(again.create(draft(), { actor: 'alice', kind: 'created' }).id, 'T-3');
});

test('末行写了一半：启动正常，丢弃那次变更，其余任务完整', () => {
  const { store, file } = open();
  store.create(draft(), { actor: 'alice', kind: 'created' });
  const t = store.create(draft(), { actor: 'alice', kind: 'created' });
  store.update(t, { title: '改过的标题' }, [{ actor: 'alice', kind: 'note', text: 'x'.repeat(30) }]);
  store.close();
  fs.truncateSync(file, fs.statSync(file).size - 10);
  const { store: again } = open({ file });
  assert.equal(again.size(), 2);
  assert.equal(again.get('T-2').title, '跑通训练', '截断的那次变更整条丢弃');
  assert.equal(again.get('T-2').version, 1);
});

test('note 限流：同一 actor 10 秒内的 note 合并成一条（重放后也是一条）；事件超过 200 条丢最旧的', () => {
  const { store, file, clock } = open();
  const t = store.create(draft(), { actor: 'alice', kind: 'created' });
  store.update(t, {}, [{ actor: 'a@m/s', kind: 'note', text: '一' }]);
  clock.t += 3000;
  store.update(t, {}, [{ actor: 'a@m/s', kind: 'note', text: '二' }]);
  clock.t += 3000;
  store.update(t, {}, [{ actor: 'b@m/s', kind: 'note', text: '别人' }]);
  assert.deepEqual(t.events.slice(1).map((e) => e.text), ['一\n二', '别人']);
  clock.t += 20_000;
  store.update(t, {}, [{ actor: 'b@m/s', kind: 'note', text: '过了 10 秒' }]);
  assert.equal(t.events.length, 4);
  for (let i = 0; i < MAX_EVENTS + 20; i++) { clock.t += 11_000; store.update(t, {}, [{ actor: 'x', kind: 'report', text: `#${i}` }]); }
  assert.equal(t.events.length, MAX_EVENTS);
  assert.equal(t.events[t.events.length - 1].text, `#${MAX_EVENTS + 19}`);
  store.close();
  const { store: again } = open({ file, clock });
  assert.deepEqual(again.get(t.id).events, t.events);
});

test('保留期：done / canceled 30 天后在启动时删除并压实；进行中的不过期；删掉的任务号不复用', () => {
  const clock = { t: 5_000_000 };
  const { store, file } = open({ clock });
  const old = store.create(draft(), { actor: 'alice', kind: 'created' });
  const live = store.create(draft(), { actor: 'alice', kind: 'created' });
  store.update(old, { status: 'done' }, []);
  store.update(live, { status: 'in_progress' }, []);
  store.close();
  clock.t += RETENTION_MS + 1;
  const { store: again } = open({ file, clock });
  assert.equal(again.get(old.id), null);
  assert.ok(again.get(live.id));
  assert.ok(again.lineCount() <= 2, '已压实成快照（meta + 1 个任务）');
  const next = again.create(draft(), { actor: 'alice', kind: 'created' });
  assert.equal(next.id, 'T-3');
  again.close();
  const { store: third } = open({ file, clock });
  assert.equal(third.create(draft(), { actor: 'alice', kind: 'created' }).id, 'T-4', '压实后 meta 保住了任务号');
});

test('同一作者的相邻备注合并超长时，两条原文写盘并能完整重放', () => {
  const { store, file } = open();
  const task = store.create(draft(), { actor: 'alice', kind: 'created' });
  const notes = ['一'.repeat(8000), '完整的第二条'];
  for (const text of notes) store.update(task, {}, [{ actor: 'alice', kind: 'note', text }]);
  store.close();
  const { store: loaded } = open({ file });
  assert.deepEqual(loaded.get(task.id).events.slice(1).map(e => e.text), notes);
  loaded.close();
});

test('运行中 purgeExpired：写 del 行并返回被删的 { id, owner }', () => {
  const { store, file, clock } = open();
  const t = store.create(draft('bob'), { actor: 'bob', kind: 'created' });
  store.update(t, { status: 'canceled' }, []);
  assert.deepEqual(store.purgeExpired(), []);
  clock.t += RETENTION_MS + 1;
  assert.deepEqual(store.purgeExpired(), [{ id: t.id, owner: 'bob' }]);
  store.close();
  assert.equal(open({ file, clock }).store.size(), 0);
});

test('older task records acquire graph fields once and retain their last report on replay', () => {
  const storeFile = path.join(TMP, 'before-orchestration.jsonl');
  const task = { id: 'T-42', owner: 'alice', status: 'todo', title: 'Review', version: 2,
    events: [{ at: 1, kind: 'created' }, { at: 2, kind: 'report', text: 'ready for review' }] };
  fs.writeFileSync(storeFile, JSON.stringify({ op: 'new', task }) + '\n');
  const store = createTaskStore({ file: storeFile });
  assert.equal(store.load().compacted, true);
  const current = store.get(task.id);
  assert.deepEqual([current.parentId, current.blockedBy, current.progress], [null, [], { done: 0, total: 0 }]);
  assert.equal(summary(current).latestReport, 'ready for review');
  store.close();
  const again = createTaskStore({ file: storeFile });
  assert.equal(again.load().compacted, false);
  assert.deepEqual(again.get(task.id), current);
  again.close();
});

test('an open task retains expired prerequisites, parents and siblings until the graph can expire together', () => {
  const { store, file, clock } = open();
  const parent = store.create(draft(), { kind: 'created' });
  const check = store.create(draft('alice', { parentId: parent.id }), { kind: 'created' });
  const publish = store.create(draft('alice', { parentId: parent.id, blockedBy: [check.id] }), { kind: 'created' });
  store.update(check, { status: 'done' });
  clock.t += RETENTION_MS + 1;
  assert.deepEqual(store.purgeExpired(), []);
  store.close();
  const replayed = open({ file, clock }).store;
  assert.deepEqual(replayed.get(parent.id).progress, { done: 1, total: 2 });
  for (const id of [publish.id, parent.id]) replayed.update(replayed.get(id), { status: 'done' });
  clock.t += RETENTION_MS + 1;
  assert.deepEqual(replayed.purgeExpired().map(t => t.id), [parent.id, check.id, publish.id]);
  replayed.close();
});

test('压实阈值：行数超过上限且过半是废行时运行中自动压实，内容不变', () => {
  const { store, file } = open({ extra: { compactLines: 50 } });
  const t = store.create(draft(), { actor: 'alice', kind: 'created' });
  for (let i = 0; i < 60; i++) store.update(t, { body: `第 ${i} 版` }, []);
  assert.ok(store.lineCount() < 50, `应已压实，现在 ${store.lineCount()} 行`);
  store.close();
  assert.equal(open({ file }).store.get(t.id).body, '第 59 版');
});

test('限额：openCount 只数未结束的；建任务每会话每小时 30 个', () => {
  const { store, clock } = open();
  const a = store.create(draft(), { actor: 'alice', kind: 'created' });
  store.create(draft(), { actor: 'alice', kind: 'created' });
  store.update(a, { status: 'done' }, []);
  assert.equal(store.openCount('alice'), 1);
  assert.equal(store.openLimit, 500);
  for (let i = 0; i < 30; i++) assert.equal(store.takeCreateQuota('m\0s'), true);
  assert.equal(store.takeCreateQuota('m\0s'), false);
  assert.equal(store.takeCreateQuota('m\0other'), true, '按会话分开计');
  clock.t += 3600_000;
  assert.equal(store.takeCreateQuota('m\0s'), true, '一小时后恢复');
});

test('接活标记：开关落盘、重放；重复设置返回 false', () => {
  const { store, file } = open();
  assert.equal(store.setWorker('m', 's', true), true);
  assert.equal(store.setWorker('m', 's', true), false);
  store.setWorker('m', 's2', true);
  store.setWorker('m', 's2', false);
  store.close();
  const { store: again } = open({ file });
  assert.deepEqual(again.workers(), [{ machineId: 'm', sessionId: 's' }]);
  assert.equal(again.isWorker('m', 's'), true);
});

test('不给文件只用内存（未 init 的 relay）', () => {
  const store = createTaskStore();
  assert.deepEqual(store.load(), { tasks: 0, workers: 0, skipped: 0, truncatedBytes: 0, purged: 0, compacted: false });
  assert.equal(store.create(draft(), { actor: 'alice', kind: 'created' }).id, 'T-1');
});
