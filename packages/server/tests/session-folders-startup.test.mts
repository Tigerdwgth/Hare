// packages/server/tests/session-folders-startup.test.mts
// 项目文件夹走**生产启动入口**：子进程跑 `node packages/server/index.js`（和 systemd 里起 relay 是同一条命令），
// 启动链里的 projectFolders.init 删掉或挪到监听之后，这里就会失败 —— 别的 relay 测试在进程内自己调 init，覆盖不到它。
// 账号用 `index.js --create-user` 建（同样是生产入口），浏览器与开发机都是真 WebSocket。
// 顺带核对数据文件名：同目录下开发机格式的旧 session-folders.json 原样不动（DB_PATH 指进 ~/.hare 时会这样）。
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const INDEX = path.join(import.meta.dirname, '..', 'index.js');
const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-folders-startup-')));
after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const MACHINE_TOKEN = 'startup-test-machine-token';
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor<T>(fn: () => T | undefined | null | false, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const hit = fn();
    if (hit) return hit;
    await sleep(10);
  }
  throw new Error(`超时：${what}`);
}

/** 本机一个空闲端口（先占住再放开，马上交给子进程用）。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      srv.close(() => (address && typeof address === 'object' ? resolve(address.port) : reject(new Error('拿不到端口'))));
    });
  });
}

function env(port: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    DB_PATH: path.join(dataDir, 'users.db'),
    JWT_SECRET: 'folders-startup-test-secret',
    MACHINE_TOKENS: MACHINE_TOKEN,
    PORT: String(port),
    HOST: '127.0.0.1',
    // 证书不存在 = 走 HTTP（默认会去找仓库里的 certs/）
    SSL_CERT: path.join(dataDir, 'no-cert.pem'),
    SSL_KEY: path.join(dataDir, 'no-key.pem'),
  };
}

/** `node index.js --create-user <name>`：密码从标准输入读。 */
function createUser(username: string, password: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INDEX, '--create-user', username], { env: env(0), stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d: Buffer) => { output += d; });
    child.stderr.on('data', (d: Buffer) => { output += d; });
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`建账号失败（${code}）：${output}`))));
    child.stdin.end(`${password}\n`);
  });
}

interface Relay {
  child: ChildProcess;
  port: number;
  log: () => string;
}

/** 起一个 relay 子进程，等到它开始监听。 */
async function startRelay(): Promise<Relay> {
  const port = await freePort();
  const child = spawn(process.execPath, [INDEX], { env: env(port), stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', (d: Buffer) => { output += d; });
  child.stderr?.on('data', (d: Buffer) => { output += d; });
  const exited = new Promise<never>((_, reject) => child.once('exit', code => reject(new Error(`relay 退出了（${code}）：${output}`))));
  await Promise.race([waitFor(() => output.includes('Server running on'), `relay 开始监听：${output}`), exited]);
  return { child, port, log: () => output };
}

/** 按 PID 停掉 relay 子进程并等它退出。 */
async function stopRelay(relay: Relay): Promise<void> {
  if (relay.child.exitCode !== null) return;
  const exited = new Promise(resolve => relay.child.once('exit', resolve));
  relay.child.kill('SIGTERM');
  await exited;
}

async function login(relay: Relay, username: string, password: string): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${relay.port}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as { token: string };
  return body.token;
}

interface Inbox {
  ws: WebSocket;
  msgs: { type: string; [field: string]: unknown }[];
}

async function connect(url: string, headers: Record<string, string> = {}): Promise<Inbox> {
  const ws = new WebSocket(url, { headers });
  const inbox: Inbox = { ws, msgs: [] };
  ws.on('message', (d: Buffer) => inbox.msgs.push(JSON.parse(String(d))));
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return inbox;
}

interface Folder { id: string; name: string; parentId: string | null }
const lastTree = (inbox: Inbox) => inbox.msgs.filter(m => m.type === 'project_folders').at(-1)?.folders as Folder[] | undefined;
const filingOf = (inbox: Inbox, sessionId: string) => {
  const sessions = inbox.msgs.filter(m => m.type === 'active_sessions').at(-1)?.sessions as { sessionId: string; folderId: string | null }[] | undefined;
  return sessions?.find(s => s.sessionId === sessionId)?.folderId;
};

test('生产启动入口：relay 进程重启后恢复项目文件夹、会话归属和账号默认开发机', async () => {
  const daemonFile = path.join(dataDir, 'session-folders.json');
  const daemonData = JSON.stringify({ folders: [{ id: 'd1', name: '开发机的', parentId: null }], assignments: { main: 'd1' } });
  fs.writeFileSync(daemonFile, daemonData);
  await createUser('alice', 'alice-pass');

  let relay = await startRelay();
  try {
    assert.match(relay.log(), /项目文件夹已载入 0 个、归属 0 条/);
    const token = await login(relay, 'alice', 'alice-pass');
    const machine = await connect(`ws://127.0.0.1:${relay.port}/ws`, { 'x-machine-token': MACHINE_TOKEN, 'x-machine-id': 'workbox' });
    machine.ws.send(JSON.stringify({ type: 'active_sessions', sessions: [] }));
    const alice = await connect(`ws://127.0.0.1:${relay.port}/ws?token=${encodeURIComponent(token)}`);
    await waitFor(() => lastTree(alice), 'alice 收到文件夹树');
    // 新建会话（认领归属），开发机随后报上来
    alice.ws.send(JSON.stringify({ type: 'open_terminal', create: true, machineId: 'workbox', sessionId: 'new-shell-1', cols: 80, rows: 24 }));
    await waitFor(() => machine.msgs.find(m => m.type === 'pty_open'), '开发机收到 pty_open');
    machine.ws.send(JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'new-shell-1' }] }));
    alice.ws.send(JSON.stringify({ type: 'create_folder', name: '机械臂', parentId: null }));
    const folder = await waitFor(() => lastTree(alice)?.find(f => f.name === '机械臂'), '文件夹建好');
    alice.ws.send(JSON.stringify({ type: 'move_session', machineId: 'workbox', sessionId: 'new-shell-1', folderId: folder.id }));
    await waitFor(() => filingOf(alice, 'new-shell-1') === folder.id, '会话进了文件夹');
    assert.ok(fs.existsSync(path.join(dataDir, 'project-folders.json')));
    const saved = await fetch(`http://127.0.0.1:${relay.port}/api/profile`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultMachine: 'workbox' }),
    });
    assert.equal(saved.status, 200);
    alice.ws.terminate();
    machine.ws.terminate();
    await stopRelay(relay);

    relay = await startRelay();
    assert.match(relay.log(), /项目文件夹已载入 1 个、归属 1 条/);
    const nextToken = await login(relay, 'alice', 'alice-pass');
    const me = await fetch(`http://127.0.0.1:${relay.port}/api/me`, { headers: { Authorization: `Bearer ${nextToken}` } });
    assert.equal(me.status, 200);
    assert.equal((await me.json() as { defaultMachine: string }).defaultMachine, 'workbox');
    const again = await connect(`ws://127.0.0.1:${relay.port}/ws?token=${encodeURIComponent(nextToken)}`);
    const machineAgain = await connect(`ws://127.0.0.1:${relay.port}/ws`, { 'x-machine-token': MACHINE_TOKEN, 'x-machine-id': 'workbox' });
    machineAgain.ws.send(JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'new-shell-1' }] }));
    // 树在会话列表之前就到了（启动链在监听之前载入）
    assert.deepEqual(await waitFor(() => lastTree(again), '重启后收到树'), [folder]);
    await waitFor(() => filingOf(again, 'new-shell-1') === folder.id, '重启后会话还在那个文件夹里');
    again.ws.terminate();
    machineAgain.ws.terminate();
  } finally {
    await stopRelay(relay);
  }
  assert.equal(fs.readFileSync(daemonFile, 'utf8'), daemonData, '开发机格式的旧文件一个字节都没变');
});

test('生产启动入口：会话状态攒着一秒一写，SIGTERM 退出时把还没写的补上', async () => {
  const file = path.join(dataDir, 'session-status.json');
  const relay = await startRelay();
  try {
    const machine = await connect(`ws://127.0.0.1:${relay.port}/ws`, { 'x-machine-token': MACHINE_TOKEN, 'x-machine-id': 'workbox' });
    machine.ws.send(JSON.stringify({ type: 'active_sessions', sessions: [{ sessionId: 'sigterm-1', phase: 'waiting' }] }));
    // 同一条连接上的 ping / pong：relay 处理完了前面那条消息
    const pong = new Promise(resolve => machine.ws.once('pong', resolve));
    machine.ws.ping();
    await pong;
    const saved = () => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).machines.some(([id, rows]: [string, [string][]]) => id === 'workbox' && rows.some(([sid]) => sid === 'sigterm-1'));
    assert.equal(saved(), false, '还在攒，没写');
    await stopRelay(relay);
    assert.equal(saved(), true, '退出前补写了');
    machine.ws.terminate();
  } finally {
    await stopRelay(relay);
  }
});

test('数据文件坏了：relay 启动失败并说明是哪个文件，不当成空的继续跑', async () => {
  const file = path.join(dataDir, 'project-folders.json');
  const folder = (owner: string) => ({ id: 'f1', owner, name: owner, parentId: null, createdAt: 1 });
  fs.writeFileSync(file, JSON.stringify({
    version: 1, folders: [folder('alice'), folder('bob')], assignments: [], organized: [], imported: { folders: [], sessions: [] },
  }));
  const before = fs.readFileSync(file, 'utf8');
  // 万一真起来了也要按 PID 停掉，否则子进程留着、测试进程退不出去
  await assert.rejects(startRelay().then(async (relay) => { await stopRelay(relay); }), /文件夹 id 重复：f1/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

 test('invalid v4 project panel prevents production relay startup', async () => {
  const file = path.join(dataDir, 'project-folders.json');
  const data = { version: 4, folders: [{ id: 'project', owner: 'alice', name: 'Project', parentId: null, createdAt: 1, order: 0, panel: { todos: [{ id: 'task', text: 123, createdAt: 1, completedAt: null }], documents: [] } }], assignments: [], launches: [], organized: [], imported: { folders: [], sessions: [] } };
  const raw = JSON.stringify(data); fs.writeFileSync(file, raw);
  await assert.rejects(startRelay().then(async relay => { await stopRelay(relay); }), /Invalid todo/);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
});

test('invalid document annotations prevent production relay startup without replacing the file', async () => {
  const file = path.join(dataDir, 'doc-annotations.json');
  const raw = JSON.stringify({ version: 1, threads: [{}] });
  fs.writeFileSync(file, raw);
  try {
    await assert.rejects(startRelay().then(stopRelay), /Invalid annotation thread/);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  } finally { fs.unlinkSync(file); }
});
