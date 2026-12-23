// packages/server/tests/disk-full.test.mts
// 磁盘满时 relay 照常服务：终端和列表都不需要写盘。用文件大小上限（ulimit -f 0）让子进程里每一次写文件都真的失败（EFBIG），
// 走生产入口 `node packages/server/index.js`：
//   - 起得来（migrations.jsonl 和 tasks.jsonl 的启动压实写不出新文件；配了飞书同步时启动也不必写盘）；
//   - 开发机重连（last_seen 写 users.db）、继续回滚（迁移日志）、到点的自动指派（任务日志）都失败，进程不退；
//   - 整点的流量汇总写不下去只记一行，计数留到下个整点。
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import WebSocket from 'ws';

const SERVER = path.join(import.meta.dirname, '..');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-disk-full-')));
let relay: ChildProcess | null = null;
after(async () => {
  if (relay && relay.exitCode === null) { relay.kill('SIGKILL'); await once(relay, 'exit'); }
  fs.rmSync(root, { recursive: true, force: true });
});

const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  ...process.env, HOME: path.join(root, 'home'), HARE_HOME: path.join(root, 'hare'), DB_PATH: path.join(root, 'data', 'users.db'),
  JWT_SECRET: 'disk-full-test-secret', HOST: '127.0.0.1', SSL_CERT: path.join(root, 'no-cert'), ...extra,
});
/** 命令在「任何文件都写不进去」的限制下运行；stdout / stderr 是管道，不受影响。 */
const noDisk = (args: string[]) => ['-c', 'trap "" XFSZ && ulimit -f 0 && exec "$@"', 'sh', process.execPath, ...args];

const SETUP = `
  const path = require('node:path');
  const S = process.argv[1];
  const dataDir = path.dirname(process.env.DB_PATH);
  (async () => {
    const auth = require(S + '/auth.js'), machineTokens = require(S + '/machine-tokens.js'), owners = require(S + '/session-owners.js');
    await auth.createUser('alice', 'alice-pass');
    await owners.init(); await machineTokens.init(); await require(S + '/session-pins.js').init(); await require(S + '/notify-store.js').init();
    const token = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: 'workbox' }).code).machineToken;
    machineTokens.setDefaultOwner('workbox', 'alice');
    require(S + '/session-folders.mts').init(dataDir);
    const store = require(S + '/task-store.js').createTaskStore({ file: dataDir + '/tasks.jsonl' });
    const task = store.create({ owner: 'alice', title: 'build', auto: true, createdBy: { human: 'alice' } }, { actor: { human: 'alice' }, kind: 'created' });
    for (let i = 0; i < 6; i++) store.update(task, {}, [{ actor: { human: 'alice' }, kind: 'note', text: 'n' + i }]);   // 废行过半，启动时要压实
    store.setWorker('workbox', 'main', true);
    store.close();
    const migration = { id: 'mg-abc1234567', state: 'copying', owner: 'alice', agent: 'claude', conversationId: 'c1', events: [], updatedAt: Date.now(),
      source: { machineId: 'workbox', sessionId: 'moved' }, target: { machineId: 'laptop-a', sessionId: null } };
    require('node:fs').writeFileSync(dataDir + '/migrations.jsonl', JSON.stringify({ m: migration }) + '\\n');
    console.log(JSON.stringify({ token }));
  })();
`;

async function freePort(): Promise<number> {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as net.AddressInfo;
  s.close();
  await once(s, 'close');
  return port;
}

test('写不进任何文件：relay 起得来，开发机连上、继续回滚、自动指派都失败后仍在服务', { timeout: 40_000 }, async () => {
  fs.mkdirSync(path.join(root, 'home'));
  const setup = spawnSync(process.execPath, ['-e', SETUP, SERVER], { env: env(), encoding: 'utf8' });
  assert.equal(setup.status, 0, setup.stderr);
  const { token } = JSON.parse(setup.stdout.trim().split('\n').at(-1)!) as { token: string };

  const tasksFile = path.join(root, 'data', 'tasks.jsonl');
  const tasksBefore = fs.readFileSync(tasksFile, 'utf8');
  const port = await freePort();
  relay = spawn('sh', noDisk([path.join(SERVER, 'index.js')]), { env: env({ PORT: String(port), HARE_FEISHU_APP_ID: 'test-app', HARE_FEISHU_APP_SECRET: 'test-secret' }) });
  let output = '';
  for (const stream of [relay.stdout!, relay.stderr!]) stream.on('data', (d) => { output += d; });
  const until = async (pred: () => boolean, what: string) => {
    for (let i = 0; i < 1500 && !pred(); i++) {
      assert.equal(relay!.exitCode, null, `relay 退出了：\n${output}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(pred(), `${what}\n${output}`);
  };
  await until(() => output.includes('Server running'), '没有起来');
  assert.match(output, /migrations\.jsonl 压实失败/);
  assert.match(output, /tasks\.jsonl 压实失败/);
  assert.equal(fs.readFileSync(tasksFile, 'utf8'), tasksBefore, '旧的任务日志原样还在');

  const machine = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { 'x-machine-token': token, 'x-machine-id': 'workbox' } });
  await once(machine, 'open');
  machine.send(JSON.stringify({ type: 'register', machineId: 'workbox', capabilities: ['messaging/1', 'tasks/1'] }));
  machine.send(JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'main', cwd: '/w', phase: 'idle', agent: 'claude' }] }));
  await until(() => output.includes('last_seen 写入失败'), '没有试着写 last_seen');
  await until(() => output.includes('迁移 mg-abc1234567 中断'), '没有继续回滚');
  await until(() => output.includes('自动指派 处理失败'), '没有自动指派');
  const login = await fetch(`http://127.0.0.1:${port}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'alice', password: 'alice-pass' }),
  });
  assert.equal(login.status, 200);
  assert.equal(machine.readyState, WebSocket.OPEN);
  machine.terminate();
});

test('整点汇总写不下去：定时器照走、计数不丢，退出前的 flush 也不抛', () => {
  const dir = path.join(root, 'traffic');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'traffic.jsonl'), '');
  const script = `
    const { createTrafficMeter } = require(process.argv[1]);
    const HOUR = 3600000, logs = [];
    let now = 1000 * HOUR + HOUR - 50;     // 离整点 50ms
    const meter = createTrafficMeter({ now: () => now, log: l => logs.push(l) });
    meter.init(process.argv[2]);
    meter.ingress('m2b', 'pty_data', 100, null, 'workbox');
    now += 100;
    setTimeout(() => {
      meter.flush();
      console.log(JSON.stringify({ failures: logs.length, current: JSON.stringify(meter.recent(2)).includes('pty_data') }));
      process.exit(0);
    }, 400);
  `;
  const child = spawnSync('sh', noDisk(['-e', script, path.join(SERVER, 'traffic-stats.mts'), dir]), { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { failures: 2, current: true });
});
