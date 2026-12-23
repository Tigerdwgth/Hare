// packages/server/tests/agent-tasks-lifecycle.test.js
// 任务看板随会话 / 机器生命周期的行为与浏览器看板（docs/agent-tasks.md 2.7、2.8、3.3、4.2 节）：
// 自动指派（只派给「接活」会话、2 秒防抖、同分按字典序）、自动释放（时钟注入）、跟随 conversationId、改名跟随、
// stop_terminal 确认后释放、machine_stats 的存放与按人投影、看板的可见性与 task_error。
// 真 relay + 测试扮演的开发机 / 真浏览器连接（tests/helpers/task-relay.js）。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
// 服务端模块（会连带 require auth.js）一律在 startTaskRelay 设好 DB_PATH 之后再取，
// 否则 auth.js 按默认路径打开 packages/server/users.db，把测试账号写进源码目录
const { startTaskRelay, waitFor, sleep, S, to } = require('./helpers/task-relay.js');

let h;

before(async () => {
  h = await startTaskRelay({
    users: [['admin', 'admin-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']],
    machines: ['mW', 'mX', 'mY', 'mMix', 'mOld'],
  });
  for (const id of ['w1', 'w2', 'n1', 'boss']) h.owners.setOwner('mW', id, 'alice');
  for (const id of ['x1', 'x2']) h.owners.setOwner('mX', id, 'alice');
  for (const id of ['y1', 'y1-restored', 'y2']) h.owners.setOwner('mY', id, 'alice');
  h.owners.setOwner('mMix', 'ma', 'alice');
  h.owners.setOwner('mMix', 'mb', 'bob');
  h.owners.setOwner('mOld', 'o1', 'alice');
});

after(async () => { await h.stop(); });

test('worker toggles acknowledge changed and unchanged requests', async () => {
  await h.machine('mW', [S('w1')]);
  const alice = await h.browser('alice');
  try {
    for (const on of [true, true, false]) {
      const result = await alice.req('set_task_worker', { machineId: 'mW', sessionId: 'w1', on });
      assert.equal(result.type, 'task_result');
    }
  } finally { h.closeAll(); }
});

test('任务日志不可写时浏览器收到保存错误，失败的任务和编号均未生效', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.join(h.dataDir, 'tasks.jsonl');
  const store = h.relay._tasks.store;
  const browser = await h.browser('alice');
  const before = store.size();
  store.close();
  fs.renameSync(file, file + '.saved');
  fs.mkdirSync(file);
  try {
    const response = await browser.req('create_task', { title: 'write error' });
    assert.equal(response.error.code, 'save_failed');
    assert.equal(store.size(), before);
  } finally {
    fs.rmdirSync(file);
    fs.renameSync(file + '.saved', file);
    h.closeAll();
  }
  const reopened = await h.browser('alice');
  const response = await reopened.req('create_task', { title: 'write restored' });
  assert.equal(response.task.id, 'T-1');
  h.closeAll();
});

/** 换一个带注入时钟 / 短防抖的任务模块（内存台账），用完还原。 */
function freshTasks(opts) {
  const { AgentTasks } = require('../agent-tasks.js');
  const saved = h.relay._tasks;
  const tasks = new AgentTasks(h.relay, opts);
  h.relay._tasks = tasks;
  return {
    tasks,
    restore() { tasks.stop(); h.relay._tasks = saved; },
  };
}

test('自动指派：只派给标了「接活」的 idle 会话，2 秒防抖内派出；同分按字典序；没有候选就留在 todo', async () => {
  const f = freshTasks({ debounceMs: 40 });
  // 同一个项目目录：没归档的发起者只把活派给自己目录里的会话
  const P = (id, extra = {}) => S(id, { cwd: '/w/proj', ...extra });
  const mW = await h.machine('mW', [P('w2'), P('w1'), P('n1'), P('boss', { phase: 'running' })]);
  const alice = await h.browser('alice');
  try {
    // 会话里的 agent 自己标接活；人在页面上给另一个标
    assert.deepEqual((await mW.call('w2', 'agent_task_worker', { on: true })).result, { machineId: 'mW', sessionId: 'w2', on: true });
    alice.send(JSON.stringify({ type: 'set_task_worker', requestId: 'sw', machineId: 'mW', sessionId: 'w1', on: true }));
    await waitFor(() => alice.msgs.find((m) => m.type === 'task_workers' && m.workers.length === 2), 'task_workers 推送');

    const t1 = (await mW.call('boss', 'agent_task_create', { title: '自动一', assignTo: 'auto' })).result.task;
    assert.equal(t1.auto, true);
    assert.equal(t1.assignee, null);
    const d1 = await mW.deliver((m) => m.taskId === t1.id, '自动派出');
    assert.equal(d1.sessionId, 'w1', '两个接活会话同分：按 machineId/sessionId 字典序');
    assert.equal(d1.fromUser, 'alice', '自动指派的派活消息 fromUser = 任务主人');
    assert.equal(f.tasks.store.get(t1.id).events.find((e) => e.kind === 'assigned').actor, 'system');

    const t2 = (await mW.call('boss', 'agent_task_create', { title: '自动二', auto: true })).result.task;
    const d2 = await mW.deliver((m) => m.taskId === t2.id);
    assert.equal(d2.sessionId, 'w2', 'w1 已有派活在途，不再派');
    const t3 = (await mW.call('boss', 'agent_task_create', { title: '自动三', auto: true })).result.task;
    await sleep(150);
    assert.equal(f.tasks.store.get(t3.id).assignee, null, '没有空闲的接活会话：留在 todo');
    assert.ok(!mW.msgs.some((m) => m.type === 'msg_deliver' && m.sessionId === 'n1'), '非接活会话从不被派');

    // w1 做完 → 变回 idle → 第三个派给它
    mW.receipt('msg_delivered', d1.messageId, { sessionId: 'w1', via: 'zmx' });
    await waitFor(() => f.tasks.store.get(t1.id).status === 'in_progress', 'w1 进行中');
    await mW.call('w1', 'agent_task_update', { id: t1.id, status: 'done', result: 'ok' });
    await mW.sessions([P('w2', { phase: 'running' }), P('w1', { phase: 'running' }), P('n1'), P('boss', { phase: 'running' })]);
    await mW.sessions([P('w2', { phase: 'running' }), P('w1'), P('n1'), P('boss', { phase: 'running' })]);
    const d3 = await mW.deliver((m) => m.taskId === t3.id, 'w1 空闲后派第三个');
    assert.equal(d3.sessionId, 'w1');
    assert.ok(!alice.msgs.some((m) => m.type === 'pty_error'));
  } finally { h.closeAll(); f.restore(); }
});

test('派活只留在发起会话的项目文件夹里：别处的接活会话不派，新 worker 开在文件夹的项目目录并归进这个文件夹', async () => {
  const folders = require('../session-folders.mts');
  const f = freshTasks({ debounceMs: 40 });
  const project = folders.createFolder('alice', '项目甲');
  const other = folders.createFolder('alice', '项目乙');
  const mW = await h.machine('mW', [S('boss', { cwd: '/a', phase: 'running' }), S('w1', { cwd: '/a' }), S('w2', { cwd: '/z' })]);
  try {
    folders.assignSession('alice', 'mW', 'boss', project.id);
    folders.assignSession('alice', 'mW', 'w2', project.id);
    for (const id of ['w1', 'w2']) await mW.call(id, 'agent_task_worker', { on: true });
    const t1 = (await mW.call('boss', 'agent_task_create', { title: '项目内', assignTo: 'auto' })).result.task;
    const d1 = await mW.deliver((m) => m.taskId === t1.id, '派给项目文件夹里的接活会话');
    assert.equal(d1.sessionId, 'w2', 'w1 目录相同、字典序在前，但不在这个项目文件夹里');
    const suggest = (await mW.call('boss', 'agent_task_suggest', { id: t1.id })).result;
    assert.ok(!suggest.sessions.some((c) => c.sessionId === 'w1'), '建议也只列项目里的会话');
  } finally { h.closeAll(); }

  // 新开 worker：发起者在 mY（旧 daemon，不能开），项目在 mX 上的目录是文件夹里最近活动的那个会话的目录
  const spawn = ['messaging/1', 'tasks/1', 'stats/1', 'spawn/2'];
  const mY = await h.machine('mY', [S('y2', { cwd: '/y/proj', phase: 'running' })]);
  const mX = await h.machine('mX', [S('x1', { cwd: '/repo/app', mtime: 5 }), S('x2', { cwd: '/elsewhere', mtime: 9 })], { capabilities: spawn });
  try {
    folders.assignSession('alice', 'mY', 'y2', project.id);
    folders.assignSession('alice', 'mX', 'x1', project.id);
    folders.assignSession('alice', 'mX', 'x2', other.id);
    const task = (await mY.call('y2', 'agent_task_create', { title: 'Build docs' })).result.task;
    const pending = mY.call('y2', 'agent_spawn', { taskId: task.id, name: 'Build docs' });
    const launch = await waitFor(() => mX.msgs.find((m) => m.type === 'launch_worker'), 'launch_worker');
    assert.equal(launch.cwd, '/repo/app', '项目目录，不是默认目录，也不是别的项目');
    mX.send(JSON.stringify({ type: 'worker_launched', sessionId: launch.sessionId, launchId: launch.launchId }));
    await mX.sessions([S('x1', { cwd: '/repo/app', mtime: 5 }), S('x2', { cwd: '/elsewhere', mtime: 9 }),
      S(launch.sessionId, { cwd: '/repo/app', workerLaunchId: launch.launchId })]);
    assert.deepEqual((await pending).result.worker, { machineId: 'mX', sessionId: launch.sessionId });
    await waitFor(() => folders.folderOf('alice', 'mX', launch.sessionId) === project.id, '新 worker 归进项目文件夹');

    // 要求的目录不在项目里：不在项目外开
    const outside = (await mY.call('y2', 'agent_task_create', { title: 'Outside', requirements: { cwd: '/elsewhere' } })).result.task;
    const refused = await mY.call('y2', 'agent_spawn', { taskId: outside.id, name: 'Outside' });
    assert.equal(refused.error.code, 'no_target');
    assert.equal(mX.msgs.filter((m) => m.type === 'launch_worker').length, 1);
  } finally { h.closeAll(); f.restore(); }
});

test('停止经名单确认后释放任务并清除接活标记', async () => {
  const f = freshTasks({});
  const mX = await h.machine('mX', [S('x1'), S('x2')]);
  const alice = await h.browser('alice');
  try {
    await mX.call('x1', 'agent_task_worker', { on: true });
    const t = (await mX.call('x2', 'agent_task_create', { title: '被停掉的' })).result.task;
    await mX.call('x1', 'agent_task_claim', { id: t.id });
    assert.equal(f.tasks.store.isWorker('mX', 'x1'), true);
    alice.send(JSON.stringify({ type: 'stop_terminal', machineId: 'mX', sessionId: 'x1' }));
    await waitFor(() => mX.msgs.find((m) => m.type === 'pty_kill' && m.sessionId === 'x1'), 'pty_kill');
    assert.equal(f.tasks.store.get(t.id).status, 'in_progress');
    await mX.sessions([S('x2')]);
    await waitFor(() => f.tasks.store.get(t.id).status === 'todo', '释放');
    const live = f.tasks.store.get(t.id);
    assert.equal(live.assignee, null);
    assert.deepEqual([live.events.at(-1).kind, live.events.at(-1).actor], ['released', 'alice']);
    assert.equal(f.tasks.store.isWorker('mX', 'x1'), false);
  } finally { h.closeAll(); f.restore(); }
});

test('自动派活和主动认领遵守从迁移日志恢复的租约', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = to('mW', 'w1');
  const m = { id: 'held', owner: 'alice', createdBy: 'alice', source, target: to('mX', 'x1'),
    conversationId: 'conv-held', state: 'failed', events: [], createdAt: Date.now(), updatedAt: Date.now(),
    rollback: { targetCleaned: false, sourceRelaunched: false, targetMayRun: true } };
  fs.appendFileSync(path.join(h.dataDir, 'migrations.jsonl'), JSON.stringify({ m }) + '\n');
  await h.restart();
  const machine = await h.machine('mW', [S('w1'), S('w2')]);
  const browser = await h.browser('alice');
  try {
    for (const sessionId of ['w1', 'w2']) await machine.call(sessionId, 'agent_task_worker', { on: true });
    const auto = await browser.req('create_task', { title: '派给可用会话', assign: 'auto' });
    const delivery = await machine.deliver(d => d.taskId === auto.task.id);
    assert.equal(delivery.sessionId, 'w2');
    const todo = await browser.req('create_task', { title: '手动认领' });
    const claim = await machine.call('w1', 'agent_task_claim', { id: todo.task.id });
    assert.equal(claim.error.code, 'migrating');
  } finally {
    h.closeAll();
    fs.truncateSync(path.join(h.dataDir, 'migrations.jsonl'));
    await h.restart();
  }
});

test('停止确认时文件夹保存失败会通知用户，重启后同名会话也能清除旧归属', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const folders = require('../session-folders.mts');
  const pins = require('../session-pins.js');
  folders.init(h.dataDir);
  await pins.init();
  const machine = await h.machine('mX', [S('x1')]);
  const browser = await h.browser('alice');
  const file = path.join(h.dataDir, folders.FILE_NAME);
  const folder = folders.createFolder('alice', 'Work');
  folders.assignSession('alice', 'mX', 'x1', folder.id);
  browser.send(JSON.stringify({ type: 'stop_terminal', machineId: 'mX', sessionId: 'x1' }));
  await waitFor(() => machine.msgs.some(m => m.type === 'pty_kill'), 'pty_kill');
  fs.renameSync(file, file + '.saved');
  fs.mkdirSync(file);
  try {
    await machine.sessions([]);
    await waitFor(() => browser.msgs.some(m => m.action === 'stop_terminal' && m.code === 'folder_save_failed'), '清理失败通知');
  } finally {
    fs.rmdirSync(file);
    fs.renameSync(file + '.saved', file);
    h.closeAll();
  }
  await h.restart();
  folders.init(h.dataDir);
  await pins.init();
  await h.machine('mX', [S('x1')]);
  assert.equal(folders.folderOf('alice', 'mX', 'x1'), null);
  h.closeAll();
});

test('停止清理遇到任务日志故障会反馈；重载磁盘后释放原任务并保留新会话的归类', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const folders = require('../session-folders.mts');
  const pins = require('../session-pins.js');
  folders.init(h.dataDir);
  await pins.init();
  const dev = await h.machine('mX', [S('x1')]);
  const browser = await h.browser('alice');
  const task = (await browser.req('create_task', { title: 'Old session' })).task;
  await dev.call('x1', 'agent_task_claim', { id: task.id });
  const old = folders.createFolder('alice', 'Before');
  folders.assignSession('alice', 'mX', 'x1', old.id);
  browser.send(JSON.stringify({ type: 'stop_terminal', machineId: 'mX', sessionId: 'x1' }));
  await waitFor(() => dev.msgs.some(m => m.type === 'pty_kill'), 'pty_kill');
  const file = path.join(h.dataDir, 'tasks.jsonl');
  h.relay._tasks.store.close();
  fs.renameSync(file, file + '.saved');
  fs.mkdirSync(file);
  try {
    await dev.sessions([]);
    await waitFor(() => browser.msgs.some(m => m.action === 'stop_terminal' && m.code === 'folder_save_failed'), '任务清理写入失败通知');
  } finally {
    fs.rmdirSync(file);
    fs.renameSync(file + '.saved', file);
    h.closeAll();
  }
  const next = folders.createFolder('alice', 'After');
  folders.assignSession('alice', 'mX', 'x1', next.id);
  await h.restart();
  folders.init(h.dataDir);
  await pins.init();
  await h.machine('mX', [S('x1')]);
  assert.equal(h.relay._tasks.store.get(task.id).status, 'todo');
  assert.equal(folders.folderOf('alice', 'mX', 'x1'), next.id);
  h.closeAll();
});

test('自动释放（时钟注入）：会话从在线机器的列表里消失 30 分钟 → auto_released；机器离线 30 分钟不释放', async () => {
  const clock = { t: 1_000_000_000 };
  const f = freshTasks({ now: () => clock.t });
  let mX = await h.machine('mX', [S('x1'), S('x2')]);
  try {
    const gone = (await mX.call('x2', 'agent_task_create', { title: '会话没了' })).result.task;
    await mX.call('x1', 'agent_task_claim', { id: gone.id });
    await mX.sessions([S('x2')]);                         // x1 从列表里消失
    clock.t += 29 * 60_000;
    f.tasks.tick();
    assert.equal(f.tasks.store.get(gone.id).status, 'in_progress', '29 分钟不释放');
    clock.t += 60_000;
    f.tasks.tick();
    const rel = f.tasks.store.get(gone.id);
    assert.equal(rel.status, 'todo');
    assert.equal(rel.assignee, null);
    assert.deepEqual([rel.events.at(-1).kind, rel.events.at(-1).actor], ['auto_released', 'system']);

    // 机器离线：不计时
    await mX.sessions([S('x1'), S('x2')]);
    const off = (await mX.call('x2', 'agent_task_create', { title: '机器断网' })).result.task;
    await mX.call('x1', 'agent_task_claim', { id: off.id });
    mX.terminate();
    await waitFor(() => !h.relay.machines.has('mX'), '断线');
    clock.t += 31 * 60_000;
    f.tasks.tick();
    assert.equal(f.tasks.store.get(off.id).status, 'in_progress', '机器离线时不释放');
    mX = await h.machine('mX', [S('x1'), S('x2')]);
    f.tasks.tick();
    assert.equal(f.tasks.store.get(off.id).status, 'in_progress', '回来后会话还在');
  } finally { h.closeAll(); f.restore(); }
});

test('跟随 conversationId：同一对话出现在新会话（agents restore 换了会话名）→ assignee 指过去；会话改名 → 任务与接活标记跟着改', async () => {
  const f = freshTasks({});
  const mY = await h.machine('mY', [S('y1', { conversationId: 'conv-1' }), S('y2')]);
  try {
    const t = (await mY.call('y2', 'agent_task_create', { title: '跟着对话走' })).result.task;
    await mY.call('y1', 'agent_task_claim', { id: t.id });
    assert.equal(f.tasks.store.get(t.id).assignee.conversationId, 'conv-1', '认领时记下对话 ID');
    await mY.sessions([S('y1-restored', { conversationId: 'conv-1' }), S('y2')]);
    await waitFor(() => f.tasks.store.get(t.id).assignee.sessionId === 'y1-restored', '跟过去');
    assert.equal(f.tasks.store.get(t.id).status, 'in_progress');
    assert.match(f.tasks.store.get(t.id).events.at(-1).text, /对话 conv-1 出现在 mY\/y1-restored/);

    // 改名：daemon 发 session_renamed（归属台账由 relay 迁移）
    await mY.call('y1-restored', 'agent_task_worker', { on: true });
    mY.send(JSON.stringify({ type: 'session_renamed', oldSessionId: 'y1-restored', newSessionId: 'y1-renamed' }));
    await waitFor(() => f.tasks.store.get(t.id).assignee.sessionId === 'y1-renamed', '改名跟随');
    assert.equal(f.tasks.store.isWorker('mY', 'y1-renamed'), true);
    assert.equal(f.tasks.store.isWorker('mY', 'y1-restored'), false);
    h.owners.renameSession('mY', 'y1-renamed', 'y1-restored');
  } finally { h.closeAll(); f.restore(); }
});

test('任务变化：声明 task-summary/1 的页面只收摘要，get_task 仍拿全部事件；旧页面照旧收全量；子任务变化推父任务也一样', async () => {
  const page = await h.browser('alice', { capabilities: ['task-summary/1'] });
  const oldPage = await h.browser('alice');
  try {
    const parent = (await page.req('create_task', { title: '总任务' })).task;
    let task = (await page.req('create_task', { title: '子任务', parentId: parent.id })).task;
    for (let i = 0; i < 5; i++) {
      task = (await page.req('update_task', { taskId: task.id, ifVersion: task.version, note: `${i}`.repeat(4000), status: i % 2 ? 'todo' : 'canceled' })).task;
    }
    await sleep(30);
    page.msgs.length = 0;
    oldPage.msgs.length = 0;
    const sent = (await page.req('update_task', { taskId: task.id, ifVersion: task.version, status: 'todo', note: '好' })).task;
    const pushed = (b, id) => b.msgs.filter((m) => m.type === 'task' && m.task.id === id).at(-1);
    await waitFor(() => pushed(page, parent.id) && pushed(oldPage, parent.id), '两个页面都收到推送');
    for (const id of [task.id, parent.id]) {
      assert.equal(pushed(page, id).task.events, undefined);
      assert.ok(Array.isArray(pushed(oldPage, id).task.events));
      assert.equal(pushed(page, id).task.version, pushed(oldPage, id).task.version);
    }
    assert.deepEqual(pushed(page, task.id).task.lastEvent, sent.events.at(-1));
    assert.ok(JSON.stringify(pushed(page, task.id)).length < 2000);
    assert.deepEqual(pushed(oldPage, task.id).task.events, sent.events);
    const got = await page.req('get_task', { taskId: task.id }, ['task']);
    assert.deepEqual(got.task.events, sent.events);
  } finally { page.terminate(); oldPage.terminate(); }
});

test('machine_stats：存在机器表、按看的人投影忙闲数（只数自己看得见的会话）；machine_list 带 stats / load / capabilities；旧 daemon 为 null；断线即清', async () => {
  const mMix = await h.machine('mMix', [S('ma', { phase: 'running' }), S('mb'), S('free', { phase: 'waiting' })]);
  const mOld = await h.machine('mOld', [S('o1')], { capabilities: [] });
  const alice = await h.browser('alice');
  const bob = await h.browser('bob');
  const admin = await h.browser('admin');
  try {
    const first = alice.msgs.find((m) => m.type === 'machine_list');
    const old = first.machines.find((m) => m.machineId === 'mOld');
    assert.deepEqual(old, { machineId: 'mOld', defaultWorkDir: '', stats: null, capabilities: [], daemon: null, launchOptions: [], load: { agentSessions: 1, running: 0, idle: 1, waiting: 0 } });
    mMix.send(JSON.stringify({
      type: 'machine_stats', at: 123, os: { platform: 'linux', arch: 'x64', release: '6.8' },
      cpu: { cores: 64, load1: 12.4, util: 0.19 }, mem: { totalMB: 515000, availMB: 402000 },
      gpus: [{ index: 3, busId: '00000000:81:00.0', name: 'NVIDIA L20', util: 0, memUsedMB: 512, memTotalMB: 46068 }],
      gpuError: null, disk: [{ path: '/', freeGB: 31 }], agents: { claude: '2.1.329' }, sneaky: 'x',
    }));
    const a = await waitFor(() => alice.msgs.find((m) => m.type === 'machine_stats'), 'alice 收到 machine_stats');
    const b = await waitFor(() => bob.msgs.find((m) => m.type === 'machine_stats'), 'bob 收到 machine_stats');
    const ad = await waitFor(() => admin.msgs.find((m) => m.type === 'machine_stats'), 'admin 收到 machine_stats');
    assert.equal(a.machineId, 'mMix');
    assert.equal(a.stats.cpu.util, 0.19);
    assert.equal(a.stats.sneaky, undefined);
    assert.deepEqual(a.load, { agentSessions: 1, running: 1, idle: 0, waiting: 0 }, 'alice 只数 ma');
    assert.deepEqual(b.load, { agentSessions: 1, running: 0, idle: 1, waiting: 0 }, 'bob 只数 mb');
    assert.deepEqual(ad.load, { agentSessions: 3, running: 1, idle: 1, waiting: 1 }, '管理员全量视图');
    assert.equal(h.relay.machines.get('mMix').stats.gpus[0].name, 'NVIDIA L20');

    const late = await h.browser('bob');
    const list = late.msgs.find((m) => m.type === 'machine_list').machines.find((m) => m.machineId === 'mMix');
    assert.equal(list.stats.mem.availMB, 402000, '新连上的浏览器第一份 machine_list 就有 stats');
    assert.deepEqual(list.capabilities, ['messaging/1', 'tasks/1', 'stats/1']);
    assert.deepEqual(list.load, { agentSessions: 1, running: 0, idle: 1, waiting: 0 });

    // agent 视角：list_sessions 的 machines[].load / agents
    const ls = await mMix.call('ma', 'agent_list_sessions', { filter: {} });
    const info = ls.result.machines.find((m) => m.machineId === 'mMix');
    assert.deepEqual(info.agents, { claude: '2.1.329' });
    assert.equal(info.load.cpu.cores, 64);
    assert.equal(info.load.agentSessions, 1, '共用账号机器上 alice 的 agent 只够得着 ma');

    mMix.terminate();
    await waitFor(() => late.msgs.filter((m) => m.type === 'machine_list').some((m) => !m.machines.some((x) => x.machineId === 'mMix')), '断线后列表里没了');
    assert.equal(h.relay.machines.get('mMix'), undefined);
    void mOld;
  } finally { h.closeAll(); }
});

test('浏览器看板：连上就收到按人过滤的 tasks；管理员看全部（隐藏他人会话后只看自己的）；看不见的任务 / 会话回 task_error(not_found)，从不回 pty_error', async () => {
  const f = freshTasks({});
  const mW = await h.machine('mW', [S('w1'), S('w2'), S('n1'), S('boss')]);
  try {
    const aliceTask = (await h.browser('alice')).req;
    const ra = await aliceTask('create_task', { title: 'alice 的' });
    assert.equal(ra.task.reviewer, 'human', '人建的任务默认需要人审');
    const bob = await h.browser('bob');
    const rb = await bob.req('create_task', { title: 'bob 的', priority: 'P0' });
    assert.equal(rb.task.owner, 'bob');

    const alice = await h.browser('alice');
    const tAlice = alice.msgs.find((m) => m.type === 'tasks');
    assert.deepEqual(tAlice.tasks.map((t) => t.title), ['alice 的']);
    assert.equal(tAlice.tasks[0].events, undefined, '全量是摘要');
    const admin = await h.browser('admin');
    assert.deepEqual(admin.msgs.find((m) => m.type === 'tasks').tasks.map((t) => t.title).sort(), ['alice 的', 'bob 的']);
    const adminOwn = await h.browser('admin', { ownOnly: true });
    assert.deepEqual(adminOwn.msgs.find((m) => m.type === 'tasks').tasks, []);

    // 单条推送只给看得见的人
    alice.msgs.length = 0;
    bob.msgs.length = 0;
    await bob.req('update_task', { taskId: rb.task.id, ifVersion: 1, note: 'bob 的备注' });
    await waitFor(() => bob.msgs.find((m) => m.type === 'task' && m.task.id === rb.task.id), 'bob 收到推送');
    await sleep(30);
    assert.ok(!alice.msgs.some((m) => m.type === 'task' && m.task.id === rb.task.id), 'alice 收不到 bob 的任务');

    // 越权：任务 / 会话
    const e1 = await alice.req('get_task', { taskId: rb.task.id }, ['task_error', 'task']);
    const e2 = await alice.req('get_task', { taskId: 'T-99999' }, ['task_error', 'task']);
    assert.deepEqual({ ...e1, requestId: 0, taskId: 0 }, { ...e2, requestId: 0, taskId: 0 });
    assert.equal(e1.error.code, 'not_found');
    const full = await alice.req('get_task', { taskId: ra.task.id }, ['task', 'task_error']);
    assert.equal(full.type, 'task');
    assert.ok(Array.isArray(full.task.events));
    const sw = await bob.req('set_task_worker', { machineId: 'mW', sessionId: 'w1', on: true }, ['task_error', 'task_workers']);
    assert.equal(sw.type, 'task_error');
    const asg = await bob.req('assign_task', { taskId: rb.task.id, machineId: 'mW', sessionId: 'w1' });
    assert.equal(asg.error.code, 'not_found');
    const own = await alice.req('assign_task', { taskId: ra.task.id, machineId: 'mW', sessionId: 'w1', note: '交给 w1' });
    assert.equal(own.type, 'task_result');
    assert.deepEqual(own.task.events.map((e) => e.kind), ['created', 'assigned', 'dispatched']);
    assert.ok(![alice, bob].some((b) => b.msgs.some((m) => m.type === 'pty_error')));

    // 推荐：会话候选带理由 / blockers；新建会话的机器推荐
    const sg = await alice.req('suggest_task', { taskId: ra.task.id }, ['task_suggestions', 'task_error']);
    assert.equal(sg.type, 'task_suggestions');
    assert.equal(sg.taskId, ra.task.id);
    assert.ok(sg.sessions.every((c) => Array.isArray(c.reasons) && Array.isArray(c.blockers)));
    assert.ok(sg.sessions.find((c) => c.sessionId === 'w1').blockers.includes('已有进行中的任务'));
    assert.ok(sg.machines.some((c) => c.machineId === 'mW'));
    const ms = await alice.req('suggest_machines', { purpose: 'new_session' }, ['machine_suggestions', 'task_error']);
    assert.equal(ms.type, 'machine_suggestions');
    assert.ok(ms.machines.some((c) => c.machineId === 'mW'));
    const bad = await alice.req('suggest_machines', { purpose: 'migrate' }, ['machine_suggestions', 'task_error']);
    assert.equal(bad.error.code, 'bad_request');
    // agent 侧机器推荐只在「我的机器」里挑
    const st = await mW.call('boss', 'agent_suggest_target', { purpose: 'task' });
    assert.ok(st.result.machines.every((c) => c.machineId !== 'mOld'));
    // 字段类型不对的整条丢弃（STRING_FIELDS）
    alice.send(JSON.stringify({ type: 'create_task', requestId: 'typed', title: { evil: 1 } }));
    await sleep(30);
    assert.ok(!alice.msgs.some((m) => m.requestId === 'typed'));
  } finally { h.closeAll(); f.restore(); }
});

test('旧 relay 兼容面：没有 tasks 的 relay 不发 tasks/1；旧 daemon 的会话不能被指派（unsupported_daemon），人仍可手动改状态', async () => {
  const mOld = await h.machine('mOld', [S('o1')], { capabilities: ['messaging/1'] });
  const alice = await h.browser('alice');
  try {
    const r = await alice.req('create_task', { title: '派给旧 daemon', assign: to('mOld', 'o1') });
    assert.equal(r.error.code, 'unsupported_daemon');
    const ok = await alice.req('create_task', { title: '手动拖' });
    const moved = await alice.req('update_task', { taskId: ok.task.id, ifVersion: 1, status: 'in_progress' });
    assert.equal(moved.task.status, 'in_progress');
  } finally { h.closeAll(); }
});

test('未确认的 worker 在任务失效后仍存活：active_sessions 命中 launchId 或 worker_presence(exists=true) 时确认，不陷入 inspect_worker 死循环', async () => {
  const auth = require('../auth');
  const prevLimit = auth.orchestrationSettings('alice').maxAutoWorkers;
  await auth.updateProfile('alice', { maxAutoWorkers: 5 });
  const f = freshTasks({});
  const spawnCaps = ['messaging/1', 'tasks/1', 'stats/1', 'spawn/2'];
  const mX = await h.machine('mX', [S('x1', { cwd: '/repo/app' })], { capabilities: spawnCaps });
  const alice = await h.browser('alice');
  try {
    // 场景 A：任务在 worker_launched 到达前被取消，但会话带着匹配的 workerLaunchId 已经在 active_sessions 里上线
    const t1 = (await alice.req('create_task', { title: 'Cancel race', requirements: { machine: 'mX', cwd: '/repo/app' } })).task;
    const spawnReq = alice.req('spawn_worker', { taskId: t1.id });
    const launch1 = await waitFor(() => mX.msgs.find((m) => m.type === 'launch_worker'), 'launch1');
    const cancelled1 = await alice.req('update_task', { taskId: t1.id, ifVersion: t1.version, status: 'canceled' });
    assert.equal(cancelled1.task.status, 'canceled');

    await mX.sessions([S('x1', { cwd: '/repo/app' }), S(launch1.sessionId, { cwd: '/repo/app', workerLaunchId: launch1.launchId })]);
    const settled = await spawnReq;
    assert.deepEqual(settled.worker, { machineId: 'mX', sessionId: launch1.sessionId });
    assert.equal(h.relay._workerSpawns.marked('mX', launch1.sessionId), true);
    assert.equal(f.tasks.store.isWorker('mX', launch1.sessionId), true);
    // 后续多次 active_sessions 不再发 inspect_worker
    await mX.sessions([S('x1', { cwd: '/repo/app' }), S(launch1.sessionId, { cwd: '/repo/app', phase: 'running', workerLaunchId: launch1.launchId })]);
    await sleep(30);
    assert.equal(mX.msgs.filter((m) => m.type === 'inspect_worker' && m.sessionId === launch1.sessionId).length, 0);

    // 场景 B：active_sessions 暂时没报出新会话，触发 inspect_worker；starting=true 不误确认，exists=true（已落地）确认并终止轮询
    const t2 = (await alice.req('create_task', { title: 'Inspect race', requirements: { machine: 'mX', cwd: '/repo/app' } })).task;
    const spawn2 = alice.req('spawn_worker', { taskId: t2.id });
    const launch2 = await waitFor(() => mX.msgs.find((m) => m.type === 'launch_worker' && m.sessionId !== launch1.sessionId), 'launch2');
    const cancelled2 = await alice.req('update_task', { taskId: t2.id, ifVersion: t2.version, status: 'canceled' });
    assert.equal(cancelled2.task.status, 'canceled');

    await mX.sessions([S('x1', { cwd: '/repo/app' }), S(launch1.sessionId, { cwd: '/repo/app', phase: 'running', workerLaunchId: launch1.launchId })]);
    const inspect1 = await waitFor(() => mX.msgs.find((m) => m.type === 'inspect_worker' && m.sessionId === launch2.sessionId), 'inspect1');
    mX.send(JSON.stringify({ type: 'worker_presence', sessionId: inspect1.sessionId, launchId: inspect1.launchId, exists: true, starting: true }));
    await sleep(30);
    assert.equal(h.relay._workerSpawns.marked('mX', launch2.sessionId), false, 'starting=true 时不能提前确认');

    await mX.sessions([S('x1', { cwd: '/repo/app' }), S(launch1.sessionId, { cwd: '/repo/app', phase: 'running', workerLaunchId: launch1.launchId })]);
    const inspect2 = await waitFor(() => mX.msgs.filter((m) => m.type === 'inspect_worker' && m.sessionId === launch2.sessionId)[1], 'inspect2');
    mX.send(JSON.stringify({ type: 'worker_presence', sessionId: inspect2.sessionId, launchId: inspect2.launchId, exists: true }));
    const settled2 = await spawn2;
    assert.deepEqual(settled2.worker, { machineId: 'mX', sessionId: launch2.sessionId });
    assert.equal(h.relay._workerSpawns.marked('mX', launch2.sessionId), true);

    const inspectCount = mX.msgs.filter((m) => m.type === 'inspect_worker' && m.sessionId === launch2.sessionId).length;
    await mX.sessions([
      S('x1', { cwd: '/repo/app' }),
      S(launch1.sessionId, { cwd: '/repo/app', phase: 'running', workerLaunchId: launch1.launchId }),
      S(launch2.sessionId, { cwd: '/repo/app', workerLaunchId: launch2.launchId }),
    ]);
    await mX.sessions([
      S('x1', { cwd: '/repo/app' }),
      S(launch1.sessionId, { cwd: '/repo/app', phase: 'running', workerLaunchId: launch1.launchId }),
      S(launch2.sessionId, { cwd: '/repo/app', workerLaunchId: launch2.launchId }),
    ]);
    await sleep(30);
    assert.equal(mX.msgs.filter((m) => m.type === 'inspect_worker' && m.sessionId === launch2.sessionId).length, inspectCount);
    assert.equal(f.tasks.store.isWorker('mX', launch2.sessionId), true);
  } finally {
    await auth.updateProfile('alice', { maxAutoWorkers: prevLimit });
    h.closeAll();
    f.restore();
  }
});
