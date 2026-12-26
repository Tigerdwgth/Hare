const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');

// daemon.log 写在 HARE_HOME 下：先指到临时目录，别写进本机真在用的那份
const HARE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'va-hook-home-'));
process.env.HARE_HOME = HARE_HOME;
after(() => fs.rmSync(HARE_HOME, { recursive: true, force: true }));
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');
const { drainHookEvents } = require('../lib/daemon');
const { WsClient } = require('../lib/ws-client');
const { openHookStates } = require('../lib/hook-state-store.mts');

function tmpIpcDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'va-ipc-'));
}

function newClient() {
  return new WsClient({ url: 'ws://127.0.0.1:1/ws', machineToken: 't', machineId: 'test-machine' });
}

// 2026-10-09：drainHookEvents 里用到的 path 没有 require，第一份 evt 文件就让 daemon 崩溃，
// 文件又没删掉，托管者每次拉起都撞上它 —— workbox 在 Dashboard 上每 10 秒掉线一次。
test('drainHookEvents 消费 evt 文件：删掉文件并按两个 key 登记 hook 状态', () => {
  const dir = tmpIpcDir();
  const fp = path.join(dir, 'evt-1-abc.json');
  fs.writeFileSync(fp, JSON.stringify({
    hookEvent: 'Stop', hookState: 'done', sessionId: 'uuid-1', tmuxSession: 'work', cwd: '/tmp',
  }));
  const client = newClient();

  assert.doesNotThrow(() => drainHookEvents(dir, client));

  assert.equal(fs.existsSync(fp), false);
  assert.equal(client._hookStates.get('uuid-1')?.state, 'done');
  assert.equal(client._hookStates.get('work')?.state, 'done');
});

test('drainHookEvents 只认 evt-*.json，别的文件原样留着', () => {
  const dir = tmpIpcDir();
  const other = path.join(dir, 'req-1.json');
  fs.writeFileSync(other, '{}');

  drainHookEvents(dir, newClient());

  assert.equal(fs.existsSync(other), true);
});

test('drainHookEvents 遇到不存在的目录直接返回', () => {
  assert.doesNotThrow(() => drainHookEvents(path.join(os.tmpdir(), 'va-ipc-missing-' + process.pid), newClient()));
});

test('读不了的 evt 文件（坏 JSON）删掉并记日志，后面的事件照常处理', () => {
  const dir = tmpIpcDir();
  fs.writeFileSync(path.join(dir, 'evt-1-bad.json'), '{"hookEvent":"St');
  fs.writeFileSync(path.join(dir, 'evt-2-good.json'), JSON.stringify({ hookEvent: 'Stop', hookState: 'done', sessionId: 'uuid-2', tmuxSession: 'work' }));
  const client = newClient();
  drainHookEvents(dir, client);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(client._hookStates.get('work')?.state, 'done');
  assert.match(fs.readFileSync(path.join(HARE_HOME, 'daemon.log'), 'utf8'), /hook 事件处理失败: .*JSON/);
});

// 会话实例（daemon 重启后据此认出同名的新会话）由 hook 自己查好写在事件里：daemon 处理事件时不等任何子进程
const iso = createIsolatedZmx('hzhe-');
test('会话实例取自事件，daemon 不为此跑 zmx；没带的事件沿用同一个窗格上次的，换了窗格就不沿用；同名会话重建后是新的实例', { skip: !iso && '本机没有 zmx' }, async (t) => {
  iso.useInProcess();
  t.after(() => { delete process.env.HARE_LOCAL_MIGRATION_ZMX; iso.kill(); });
  iso.start('cc-busy', ['sleep', '600']);
  const { identityOf } = require('../lib/terminal/identity.mts');
  const zmx = require('../lib/terminal/zmx-backend.mts');
  const sessionNow = async () => identityOf(zmx.findByName('cc-busy', await zmx.list()));
  const session = await sessionNow();
  const dir = tmpIpcDir();
  const calls = path.join(HARE_HOME, 'zmx-calls');
  const stub = path.join(HARE_HOME, 'zmx-stub.sh');
  fs.writeFileSync(stub, `#!/bin/sh\necho "$1" >> '${calls}'\nexec '${iso.real}' "$@"\n`, { mode: 0o755 });

  const client = new WsClient({
    url: 'ws://127.0.0.1:1/ws', machineToken: 't', machineId: 'test-machine', hookStates: await openHookStates(path.join(HARE_HOME, 'hook-states.json')),
  });
  const forwarded = [];
  const delivered = [];
  client._send = (m) => forwarded.push(m);
  client.attachMessaging({ onHookEvent: (evt) => delivered.push(evt.hookEvent) });
  let at = 1000;
  const fire = (hookEvent, extra = {}) => {
    at += 1;
    fs.writeFileSync(path.join(dir, `evt-${at}-1.json`), JSON.stringify({
      hookEvent, hookState: hookEvent === 'Stop' ? 'done' : 'running', heartbeat: hookEvent === 'PostToolUse',
      sessionId: 'uuid-busy', tmuxSession: 'cc-busy', tmuxPane: 'zmx:cc-busy', timestamp: at, ...extra,
    }));
    drainHookEvents(dir, client);
    return client._hookStates.get('cc-busy').instance;
  };

  process.env.HARE_LOCAL_MIGRATION_ZMX = stub;
  const instance = fire('UserPromptSubmit', { session });
  assert.match(instance, /^zmx:/);
  assert.equal(fire('PostToolUse', { session }), instance);
  assert.equal(fire('Stop'), instance, '窗格没变：沿用上次认出的实例');
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(client.hookInfo('busy').phase, 'idle');
  assert.deepEqual(delivered, ['UserPromptSubmit', 'PostToolUse', 'Stop']);
  assert.deepEqual(forwarded.filter((m) => m.type === 'hook_event').map((m) => m.hookEvent), ['UserPromptSubmit', 'Stop']);
  assert.equal(fire('UserPromptSubmit', { tmuxPane: 'zmx:cc-other' }), undefined, '窗格变了又没带：不沿用旧实例');
  assert.equal(fire('PostToolUse', { session }), instance);
  await new Promise((resolve) => { setTimeout(resolve, 300); });
  assert.equal(fs.existsSync(calls), false, '处理这些事件没有跑 zmx');

  // 同名会话重建后窗格 id 不变：一轮开始时要认出是新的实例
  delete process.env.HARE_LOCAL_MIGRATION_ZMX;
  iso.zmx(['kill', 'cc-busy']);
  for (const end = Date.now() + 5000; iso.names().length && Date.now() < end;);
  iso.start('cc-busy', ['sleep', '601']);
  assert.notEqual(fire('UserPromptSubmit', { session: await sessionNow() }), instance);
  client.disconnect();
});
