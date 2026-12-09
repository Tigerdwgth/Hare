// packages/server/tests/launch-options-relay.test.js
// 开发机专有的启动选项（lib/launch-options.mts）经真 relay：register 里带的 launchOptions 校验后存进机器表，
// 随 machine_list 发给浏览器；不合法的项不下发，重新 register 时整份替换。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTaskRelay, waitFor } = require('./helpers/task-relay.js');

let h;
before(async () => {
  h = await startTaskRelay({ users: [['alice', 'alice-pass']], machines: ['workbox', 'gpubox1'] });
});
after(async () => { await h.stop(); });

const local = { label: 'claude · local model', command: ['claude', '--settings', '/home/kai/.config/claude-local/settings.json'] };
const listed = (browser, machineId) => browser.msgs.filter(m => m.type === 'machine_list').at(-1)
  ?.machines.find(m => m.machineId === machineId)?.launchOptions;

test('register 带的启动选项随 machine_list 发给浏览器；不合法的项不下发；没配的机器是空列表；重新 register 整份替换', async () => {
  const workbox = await h.machine('workbox', []);
  await h.machine('gpubox1', []);
  const alice = await h.browser('alice');
  workbox.send(JSON.stringify({ type: 'register', machineId: 'workbox', capabilities: ['messaging/1'],
    launchOptions: [local, { label: 'broken', command: 'claude --settings x' }] }));
  await waitFor(() => listed(alice, 'workbox')?.length === 1, 'machine_list 带上启动选项');
  assert.deepEqual(listed(alice, 'workbox'), [local]);
  assert.deepEqual(listed(alice, 'gpubox1'), []);

  workbox.send(JSON.stringify({ type: 'register', machineId: 'workbox', capabilities: ['messaging/1'] }));
  await waitFor(() => listed(alice, 'workbox')?.length === 0, '去掉配置后重新 register');
  h.closeAll();
});
