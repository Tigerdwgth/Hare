// packages/server/tests/machine-load.test.js
// 机器负载（docs/machine-load-and-migration.md 4.2 节）与停止会话时的清理：真 relay + 测试扮演的开发机 / 真浏览器连接（helpers/test-relay.js）。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startRelay, waitFor, S } = require('./helpers/test-relay.js');

let h;

before(async () => {
  h = await startRelay({
    users: [['admin', 'admin-pass', 'admin'], ['alice', 'alice-pass'], ['bob', 'bob-pass']],
    machines: ['mX', 'mMix', 'mOld'],
  });
  h.owners.setOwner('mX', 'x1', 'alice');
  h.owners.setOwner('mMix', 'ma', 'alice');
  h.owners.setOwner('mMix', 'mb', 'bob');
  h.owners.setOwner('mOld', 'o1', 'alice');
});

after(async () => { await h.stop(); });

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
    assert.deepEqual(list.capabilities, ['messaging/1', 'msg-push/1', 'spawn/2', 'stats/1']);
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
