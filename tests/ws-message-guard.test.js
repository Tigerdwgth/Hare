// tests/ws-message-guard.test.js
// relay 下发的消息字段来自浏览器，不可信。这里全部走真的 WebSocket 连接 + 真 PtyManager + 真 zmx：
// 坏消息要换来一条 pty_error，而不是让 daemon 进程退出（旧代码一条不带 data 的 pty_input 就崩）。
// 本文件改了 HOME / HARE_HOME / IPC 目录，所以单独成文件（node --test 每个文件一个进程）。
const assert = require('node:assert');
const { test, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { spawn, spawnSync } = require('node:child_process');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-wsguard-'));
process.env.HOME = path.join(root, 'home');
process.env.HARE_HOME = path.join(root, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(root, 'ipc');
// 额度采集里只有 agy 的凭据不看 HOME（macOS 钥匙串 / Linux Secret Service）：用 agy 官方的文件存储开关把它也关进临时 HOME
process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = '1';
const iso = createIsolatedZmx('hare-wsg-');
if (iso) iso.useInProcess();
fs.mkdirSync(process.env.HOME, { recursive: true });

const WebSocket = require('ws');
const { WsClient } = require('../lib/ws-client');
const { PtyManager } = require('../lib/pty-manager');
const sessionMeta = require('../lib/session-metadata');
const terminal = require('../lib/terminal/index.mts');

const hasZmx = !!iso;
const killExact = (name) => iso.zmx(['kill', name]);

after(() => {
  if (iso) iso.kill();   // 只是 -S 指定的这个私有 server
  // 私有 zmx 会话结束时，里面的 shell 还可能往临时 HOME 里写最后一笔（历史文件等），删到一半目录又多出文件就是 ENOTEMPTY
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** 起一个本地 ws 服务端充当 relay，连上真 WsClient。返回发消息 / 等回执的工具。 */
async function connectRelay() {
  const wss = new WebSocket.Server({ port: 0 });
  await new Promise((r) => wss.once('listening', r));
  const pty = new PtyManager();
  const client = new WsClient({
    url: `ws://127.0.0.1:${wss.address().port}`,
    machineToken: 't', machineId: 'm', ptyManager: pty,
  });
  const received = [];
  const waiters = [];
  const sock = await new Promise((resolve) => {
    wss.once('connection', (s) => {
      s.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        received.push(msg);
        for (const w of [...waiters]) {
          if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
        }
      });
      resolve(s);
    });
    client.connect();
  });
  const waitFor = (match, ms = 5000) => {
    const hit = received.find(match);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = { match, resolve };
      waiters.push(w);
      setTimeout(() => reject(new Error('等回执超时')), ms).unref();
    });
  };
  const send = (msg) => sock.send(JSON.stringify(msg));
  const close = async () => {
    client.disconnect();
    pty.destroyAll();
    await new Promise((r) => wss.close(r));
  };
  return { send, waitFor, received, close, client };
}

const FIRST = { messageId: 'm_1', threadId: 't_1', from: { machineId: 'workbox', sessionId: 'plan' }, text: 'Check the site' };

test('坏字段的消息回 pty_error（带 sessionId），daemon 不退出，后续消息照常处理', async () => {
  const relay = await connectRelay();
  try {
    const bad = [
      { type: 'local_doc_check', requestId: 'check', path: 42 },
      { type: 'pty_input', sessionId: 'g1' },                                    // 缺 data
      { type: 'pty_open', sessionId: 'g2', cols: 'abc', rows: 24 },              // cols 是字符串
      { type: 'pty_open', sessionId: 'g3', command: 'claude' },                  // command 不是数组
      { type: 'pty_open', sessionId: 'attach', attachOnly: 'yes', command: ['/bin/cat'] },
      { type: 'pty_open', sessionId: 'create', create: 'true', command: ['/bin/cat'] },
      { type: 'pty_resize', sessionId: 'g4', cols: -1, rows: 10 },
      { type: 'create_folder', sessionId: 'g5', name: { toString: 1 } },         // String(name) 会抛
      { type: 'rename_session', sessionId: 'g6', newName: 42 },
      { type: 'launch_worker', sessionId: 'repair', launchId: require('node:crypto').randomUUID(), agent: '/bin/sh', cwd: process.env.HOME, first: FIRST },
      { type: 'launch_worker', sessionId: 'missing-receipt', agent: 'codex', cwd: process.env.HOME, first: FIRST },
      { type: 'launch_worker', sessionId: 'needs cleaning', launchId: require('node:crypto').randomUUID(), agent: 'codex', cwd: process.env.HOME, first: FIRST },
      { type: 'launch_worker', sessionId: 'nothing-to-do', launchId: require('node:crypto').randomUUID(), agent: 'codex', cwd: process.env.HOME },
      { type: 'inspect_worker', sessionId: 'bad-receipt', launchId: 42 },
    ];
    for (const msg of bad) {
      relay.send({ ...msg, browserId: 'b1' });
      const err = await relay.waitFor((m) => m.type === 'pty_error' && m.sessionId === msg.sessionId);
      assert.strictEqual(err.action, msg.type);
      assert.strictEqual(err.browserId, 'b1', '回执要定向回发起的浏览器');
      assert.match(err.error, /类型不合法/);
    }
    // 进程还活着且消息循环没坏：再来一条正常请求能拿到回执
    relay.send({ type: 'list_dir', path: process.env.HOME });
    await relay.waitFor((m) => m.type === 'dir_entries' && m.path === process.env.HOME);
  } finally {
    await relay.close();
  }
});

test('launch_worker refuses a real zmx namesake and only replays the labelled reservation', { skip: !hasZmx }, async t => {
  const { randomUUID } = require('node:crypto');
  const name = '修复-登录页';
  const sessionName = 'cc-' + name;
  const reservation = randomUUID();
  const other = randomUUID();
  const relay = await connectRelay();
  t.after(() => relay.close());
  const hub = require('../lib/messaging').attachMessaging(relay.client, { socketPath: path.join(root, 'worker-msg.sock') });
  t.after(() => hub.close());
  const launch = launchId => relay.send({ type: 'launch_worker', sessionId: name, launchId, agent: 'opencode', cwd: root, first: FIRST });
  iso.start(sessionName, ['/bin/cat']);
  launch(reservation);
  const conflict = await relay.waitFor(m => m.type === 'pty_error' && m.launchId === reservation);
  assert.equal(conflict.code, 'name_conflict');
  assert.doesNotMatch(iso.zmx(['get', sessionName]).stdout, /hare.worker/);
  assert.equal(iso.zmx(['kill', sessionName]).status, 0);
  const command = path.join(root, 'opencode');
  fs.writeFileSync(command, '#!/bin/sh\nexec /bin/cat\n', { mode: 0o700 });
  const originalPath = process.env.PATH;
  process.env.PATH = root + path.delimiter + originalPath;
  t.after(() => { process.env.PATH = originalPath; });
  launch(reservation);
  await relay.waitFor(m => m.type === 'active_sessions' && m.sessions.some(s => s.sessionId === name && s.workerLaunchId === reservation));
  const first = iso.zmx(['list']).stdout.match(/pid=(\d+)/)[1];
  relay.received.length = 0;
  launch(reservation);
  await relay.waitFor(m => m.type === 'worker_launched' && m.launchId === reservation);
  assert.equal(iso.zmx(['list']).stdout.match(/pid=(\d+)/)[1], first);
  relay.send({ type: 'inspect_worker', sessionId: name, launchId: other });
  assert.equal((await relay.waitFor(m => m.type === 'worker_presence' && m.launchId === other)).exists, false);
  const delivery = { type: 'msg_deliver', sessionId: name, workerLaunchId: reservation,
    messageId: 'assigned', text: 'private assignment', fromUser: 'alice' };
  relay.send(delivery);
  await relay.waitFor(m => m.type === 'msg_deferred' && m.messageId === delivery.messageId);
  assert.equal(iso.zmx(['kill', sessionName]).status, 0);
  iso.start(sessionName, ['/bin/cat']);
  await relay.waitFor(m => m.type === 'msg_undeliverable' && m.messageId === delivery.messageId && m.reason === 'session_gone');
  assert.doesNotMatch(iso.screen(sessionName), /private assignment/);
  assert.equal(iso.zmx(['kill', sessionName]).status, 0);

  const prefix = 'cc-' + '校'.repeat(50);
  for (const suffix of ['正文', '附录']) {
    const sessionId = prefix + suffix;
    const launchId = randomUUID();
    relay.send({ type: 'launch_worker', sessionId, launchId, agent: 'opencode', cwd: root, first: FIRST });
    await relay.waitFor(m => m.type === 'active_sessions' && m.sessions.some(s => s.sessionId === sessionId && s.workerLaunchId === launchId));
    assert.equal(terminal.zmx.findBySessionId(sessionId, await terminal.sessionEntries()).workerLaunchId, launchId);
  }
  for (const { real, workerLaunchId } of await terminal.sessionEntries()) {
    if (workerLaunchId) assert.equal((await terminal.killSession(real)).ok, true);
  }
});

test('处理函数里抛出的异常（非字段问题）同样回 pty_error 而不是带走进程', async () => {
  const relay = await connectRelay();
  try {
    // 文件夹元数据文件被占成目录 → saveMeta 写文件 EISDIR，异常从 sessionMeta 里抛出来
    fs.mkdirSync(path.join(process.env.HARE_HOME, 'session-folders.json'), { recursive: true });
    relay.send({ type: 'create_folder', name: 'x', browserId: 'b2' });
    const err = await relay.waitFor((m) => m.type === 'pty_error' && m.action === 'create_folder');
    assert.match(err.error, /EISDIR/);
  } finally {
    fs.rmSync(path.join(process.env.HARE_HOME, 'session-folders.json'), { recursive: true, force: true });
    await relay.close();
  }
});

// node-pty 真的 spawn 失败（PTY / fd 耗尽，LESSONS_LEARNED 11-04 那次 daemon 就是这样崩了 9 次）。
// 只在本进程里把 fd 用光：openpty 拿不到 fd 就同步抛异常，影响不到系统里别的进程。
test('pty_open 时 node-pty spawn 失败：回 pty_error，fd 恢复后同一会话能正常打开', { skip: hasZmx ? false : 'zmx unavailable' }, async () => {
  const relay = await connectRelay();
  const id = `hare-wsg-${process.pid}`;
  killExact(`cc-${id}`);
  // 先等连上之后的第一份负载上报：那一轮是异步子进程采集（agent 版本探测、nvidia-smi 等），子进程在跑时占着管道 fd。
  // 在它们退出之前就把 fd 用光，它们一退就还回几个 fd，pty_open 反而 spawn 成功，等不到 pty_error
  // （有 GPU 的 Linux 机器上 nvidia-smi 慢，整个文件跑时必现）。下一轮采集在 15 秒后，本用例用不了那么久。
  const hogs = [];
  try {
    await relay.waitFor((m) => m.type === 'machine_stats', 15000);
    try {
      for (;;) hogs.push(fs.openSync('/dev/null', 'r'));
    } catch (e) {
      assert.strictEqual(e.code, 'EMFILE');
    }
    relay.send({ type: 'pty_open', sessionId: id, browserId: 'b3', cols: 80, rows: 24, command: ['sleep', '600'] });
    const err = await relay.waitFor((m) => m.type === 'pty_error' && m.sessionId === id);
    assert.strictEqual(err.action, 'pty_open');
    for (const fd of hogs.splice(0)) fs.closeSync(fd);

    relay.send({ type: 'pty_open', sessionId: id, browserId: 'b3', cols: 80, rows: 24, command: ['sleep', '600'] });
    await relay.waitFor((m) => m.type === 'pty_data' && m.sessionId === id && m.data);
  } finally {
    for (const fd of hogs) fs.closeSync(fd);
    await relay.close();
    killExact(`cc-${id}`);
  }
});

test('read_file 黑名单：软链接、大小写变体都挡住，普通文件照常读', async () => {
  const home = process.env.HOME;
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'id_rsa'), 'SECRET');
  fs.mkdirSync(path.join(home, 'proj'), { recursive: true });
  fs.symlinkSync(path.join(home, '.ssh'), path.join(home, 'proj', 'keys'));
  fs.writeFileSync(path.join(home, 'proj', 'notes.txt'), 'hello');
  fs.writeFileSync(path.join(home, '.sshx'), 'not-ssh');   // 只是前缀相同，不在 .ssh 里
  const relay = await connectRelay();
  const read = async (p) => {
    relay.send({ type: 'read_file', path: p });
    return relay.waitFor((m) => m.type === 'file_content' && m.path === p);
  };
  try {
    for (const p of [
      path.join(home, '.ssh', 'id_rsa'),
      path.join(home, 'proj', 'keys', 'id_rsa'),
      path.join(home, '.SSH', 'id_rsa'),
    ]) {
      const r = await read(p);
      assert.strictEqual(r.content, undefined, `${p} 不该被读出来`);
      assert.ok(r.error);
    }
    if (fs.existsSync('/private/etc/passwd')) {
      const r = await read('/private/etc/passwd');
      assert.strictEqual(r.error, 'Access denied', '/etc 在 macOS 上是 /private/etc 的软链接');
    }
    assert.strictEqual((await read(path.join(home, 'proj', 'notes.txt'))).content, 'hello');
    assert.strictEqual((await read(path.join(home, '.sshx'))).content, 'not-ssh');

    // 新增黑名单覆盖：HARE_HOME/config.json（机器令牌）、agent 凭据、任意层级 .env* / .git/config / 私钥
    fs.mkdirSync(process.env.HARE_HOME, { recursive: true });
    fs.writeFileSync(path.join(process.env.HARE_HOME, 'config.json'), '{"token":"custom-secret"}');
    fs.mkdirSync(path.join(home, '.claude', 'commands'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"oauth":"secret"}');
    fs.writeFileSync(path.join(home, '.claude', 'commands', 'ship.md'), '# ship');
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"key":"secret"}');
    fs.mkdirSync(path.join(home, 'proj', '.git'), { recursive: true });
    fs.mkdirSync(path.join(home, 'proj', 'certs'), { recursive: true });
    fs.writeFileSync(path.join(home, 'proj', '.env'), 'API_KEY=secret');
    fs.writeFileSync(path.join(home, 'proj', '.env.local'), 'API_KEY=local');
    fs.writeFileSync(path.join(home, 'proj', '.env.example'), 'API_KEY=example');
    fs.writeFileSync(path.join(home, 'proj', '.env.local.example'), 'API_KEY=local-example');
    fs.writeFileSync(path.join(home, 'proj', '.git', 'config'), '[remote "origin"]');
    fs.writeFileSync(path.join(home, 'proj', 'certs', 'server.pem'), 'PRIVATE');
    fs.writeFileSync(path.join(home, 'proj', 'certs', 'tls.key'), 'PRIVATE');
    fs.writeFileSync(path.join(home, 'proj', 'certs', 'id_ed25519'), 'PRIVATE');
    for (const p of [
      path.join(process.env.HARE_HOME, 'config.json'),
      path.join(home, '.claude', '.credentials.json'),
      path.join(home, '.codex', 'auth.json'),
      path.join(home, 'proj', '.env'),
      path.join(home, 'proj', '.env.local'),
      path.join(home, 'proj', '.git', 'config'),
      path.join(home, 'proj', 'certs', 'server.pem'),
      path.join(home, 'proj', 'certs', 'tls.key'),
      path.join(home, 'proj', 'certs', 'id_ed25519'),
    ]) {
      const r = await read(p);
      assert.strictEqual(r.content, undefined, `${p} 不该被读出来`);
      assert.strictEqual(r.error, 'Access denied', `${p} 应返回 Access denied`);
    }
    assert.strictEqual((await read(path.join(home, 'proj', '.env.example'))).content, 'API_KEY=example');
    assert.strictEqual((await read(path.join(home, 'proj', '.env.local.example'))).content, 'API_KEY=local-example');
    assert.strictEqual((await read(path.join(home, '.claude', 'commands', 'ship.md'))).content, '# ship');
  } finally {
    await relay.close();
  }
});

test('read_file 只读普通文件：命名管道、字符设备直接拒绝，不阻塞事件循环也不读到天荒地老', async () => {
  const fifo = path.join(process.env.HOME, 'pipe');
  assert.strictEqual(spawnSync('mkfifo', [fifo], { stdio: 'ignore' }).status, 0);
  // 给管道接一个写端：旧代码会在 open 上等写端，有了它就把内容读回去（断言失败，而不是整个进程卡死）；
  // 新代码只 stat 不 open，写端一直等不到读者，结束时杀掉
  const relay = await connectRelay();
  const writer = spawn('sh', ['-c', 'printf leaked > "$0"', fifo], { stdio: 'ignore' });
  try {
    for (const p of [fifo, '/dev/null']) {
      relay.send({ type: 'read_file', path: p });
      const r = await relay.waitFor((m) => m.type === 'file_content' && m.path === p);
      assert.strictEqual(r.content, undefined, `${p} 不该被当成文件读出来`);
      assert.strictEqual(r.error, 'Not a regular file');
    }
  } finally {
    writer.kill();
    await relay.close();
  }
});

test('list_dir 与 read_file 共用黑名单：~/.ssh、指向它的软链接、大小写变体都列不出文件名', async () => {
  const home = process.env.HOME;
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'k');
  fs.mkdirSync(path.join(home, 'proj2'), { recursive: true });
  fs.symlinkSync(path.join(home, '.ssh'), path.join(home, 'proj2', 'keys'));
  fs.writeFileSync(path.join(home, 'proj2', 'a.txt'), 'a');
  const relay = await connectRelay();
  const list = async (p) => {
    relay.send({ type: 'list_dir', path: p });
    return relay.waitFor((m) => m.type === 'dir_entries' && m.path === p);
  };
  try {
    for (const p of [path.join(home, '.ssh'), path.join(home, 'proj2', 'keys'), path.join(home, '.SSH')]) {
      const r = await list(p);
      assert.deepStrictEqual(r.entries, [], `${p} 的文件名不该被列出来`);
      assert.strictEqual(r.error, 'Access denied');
    }
    const ok = await list(path.join(home, 'proj2'));
    assert.strictEqual(ok.error, undefined);
    assert.deepStrictEqual(ok.entries.map((e) => e.name), ['a.txt']);
  } finally {
    await relay.close();
  }
});

test('sessionId 含点或冒号时只能匹配全名', { skip: hasZmx ? false : 'zmx unavailable' }, async () => {
  const victim = `hare-own-${process.pid}`;
  iso.start(victim, ['sleep', '600']);
  const relay = await connectRelay();
  const alive = () => iso.names().includes(victim);
  try {
    assert.ok(alive());
    for (const id of [`${victim}:`, `${victim}.0`, `${victim}:0`]) {
      assert.equal(terminal.locate(id, await terminal.sessionEntries()).entry, undefined);
      relay.send({ type: 'pty_kill', sessionId: id, requestId: id, browserId: 1 });
      const reply = await relay.waitFor((m) => m.type === 'pty_error' && m.requestId === id);
      assert.equal(reply.action, 'stop_terminal');
      assert.equal(reply.code, 'stop_failed');
      assert.equal(reply.browserId, 1);
      assert.equal(reply.params.detail, reply.error);
      assert.ok(alive(), `pty_kill ${id} 不该杀掉 ${victim}`);
    }
  } finally {
    await relay.close();
    killExact(victim);
  }
});

test('灯变了只发 active_sessions，不重发 folders；周期轮询没变化什么都不发；scan_active 两样都发', { skip: hasZmx ? false : 'zmx unavailable' }, async () => {
  const name = `hare-lamp-${process.pid}`;
  // 等窗格命令在非 git 临时目录里启动后再扫描；new-session 返回时 cwd 还可能是 server 的仓库目录，
  // 那样异步 git 补全和后续 cwd 变化都会正确地触发额外的 active_sessions。
  iso.start(name, ['/bin/sh', '-i'], { cwd: root });
  while (!iso.screen(name).trim()) await sleep(50);
  // 先看过一眼屏幕：不然状态轮询（2.5 秒）第一次看到它在跑，会算成「刚刚还在动」，清单就真的变了
  await terminal.zmx.activity(await terminal.sessionEntries(), [name]);
  const relay = await connectRelay();
  let n = 0;
  // 消息按发送顺序到达：list_dir 的回执到了，在它之前发出的消息就都已经到了
  const barrier = async () => {
    const p = `/nonexistent-barrier-${n += 1}`;
    relay.send({ type: 'list_dir', path: p });
    await relay.waitFor((m) => m.type === 'dir_entries' && m.path === p);
  };
  const since = (mark) => relay.received.slice(mark).map((m) => m.type).filter((type) => !['dir_entries', 'machine_stats'].includes(type));   // 机况 15 秒一次，与会话无关
  const lamp = (msg) => msg.sessions.find((s) => s.sessionId === name)?.isRunning;
  try {
    await relay.waitFor((m) => m.type === 'folders');   // 连上时的那一轮（强制，两样都发）
    await relay.waitFor((m) => m.type === 'machine_stats'); // 首份机况异步采集，等这次连接的初始上报到齐再计数

    let mark = relay.received.length;
    relay.client.updateHookState('uuid-lamp', 'running', name);
    await barrier();
    assert.deepStrictEqual(since(mark), ['active_sessions'], '变灯只该发一条 active_sessions');
    assert.strictEqual(lamp(relay.received.at(-2)), true);

    mark = relay.received.length;
    await relay.client._sendActiveSessions({ force: false });   // 60s 轮询那一发：什么都没变
    await barrier();
    assert.deepStrictEqual(since(mark), [], '没变化不该发任何东西');

    mark = relay.received.length;
    sessionMeta.createFolder('新文件夹', null, 'f-lamp');
    await relay.client._sendActiveSessions({ force: false });   // 只有文件夹树变了
    await barrier();
    assert.deepStrictEqual(since(mark), ['folders']);

    mark = relay.received.length;
    relay.send({ type: 'scan_active' });                  // 新浏览器连上：relay 不缓存 folders，必须两样都发
    await barrier();
    await relay.client._scanning;
    await barrier();
    assert.deepStrictEqual(since(mark), ['active_sessions', 'folders']);
    assert.strictEqual(lamp(relay.received.find((m, i) => i >= mark && m.type === 'active_sessions')), true);
  } finally {
    await relay.close();
    killExact(name);
  }
});

test('doc sync messages validate fields and return their own request-scoped error', async () => {
  const relay = await connectRelay();
  try {
    relay.send({ type: 'doc_sync_write', requestId: 'bad-sync', root: '/tmp', path: 'notes.md', content: 'text', expected: null, images: 'wrong' });
    const error = await relay.waitFor(m => m.type === 'doc_sync_result' && m.requestId === 'bad-sync');
    assert.equal(error.code, 'sync_invalid_field'); assert.equal(error.params.field, 'images');
    relay.send({ type: 'doc_sync_watch', requestId: 'watch-sync', files: [] });
    const ok = await relay.waitFor(m => m.type === 'doc_sync_result' && m.requestId === 'watch-sync');
    assert.equal(ok.code, undefined);
  } finally { await relay.close(); }
});

test('a malformed question for the model is answered, not dropped', async () => {
  const relay = await connectRelay();
  try {
    relay.send({ type: 'read_agent_model', requestId: 'bad-model', sessionId: [] });
    const error = await relay.waitFor(m => m.type === 'agent_model' && m.requestId === 'bad-model');
    assert.equal(error.code, 'invalid_message_field');
    assert.equal(error.params.field, 'sessionId');
  } finally { await relay.close(); }
});

test('skill discovery rejects malformed requests without closing the terminal', async () => {
  const relay = await connectRelay();
  try {
    relay.send({ type: 'list_agent_skills', requestId: 'bad-skills', sessionId: [] });
    const error = await relay.waitFor(m => m.type === 'agent_skills' && m.requestId === 'bad-skills');
    assert.equal(error.code, 'invalid_message_field');
    assert.equal(error.params.field, 'sessionId');
  } finally { await relay.close(); }
});

test('show resolution rejects malformed fields and names only a readable local document', async () => {
  const relay = await connectRelay();
  try {
    const file = path.join(root, 'notes.md');
    fs.writeFileSync(file, '# Notes');
    const resolve = async (requestId, target) => {
      relay.send({ type: 'show_resolve', requestId, sessionId: 'notes', cwd: root, target });
      return relay.waitFor(m => m.type === 'show_resolved' && m.requestId === requestId);
    };
    const invalid = await resolve('bad', []);
    assert.equal(invalid.code, 'invalid_message_field');
    assert.equal(invalid.params.field, 'target');
    assert.equal((await resolve('good', 'notes.md')).item.target, file);
    assert.equal((await resolve('gone', 'missing.md')).code, 'file_not_found');
  } finally { await relay.close(); }
});

test('session-delta/1 reports one changed row after relay_hello and a full list on explicit scan', { skip: !hasZmx }, async () => {
  const sessions = ['wire-one', 'wire-two'];
  for (const id of sessions) iso.start(id, ['/bin/sh', '-i'], { cwd: root });
  const relay = await connectRelay();
  try {
    const first = await relay.waitFor(m => m.type === 'active_sessions');
    assert.ok(relay.received.find(m => m.type === 'register').capabilities.includes('session-delta/1'));
    relay.send({ type: 'relay_hello', capabilities: ['session-delta/1'] });
    relay.send({ type: 'list_dir', path: root });
    await relay.waitFor(m => m.type === 'dir_entries' && m.path === root);
    relay.client.updateHookState('conversation', 'running', sessions[0]);
    const delta = await relay.waitFor(m => m.type === 'active_sessions_delta');
    assert.equal(delta.length, first.sessions.length);
    assert.deepEqual(delta.changes.map(([index, row]) =>
      [first.sessions[index].sessionId, row.sessionId, row.isRunning]), [[sessions[0], sessions[0], true]]);
    relay.received.length = 0;
    relay.send({ type: 'scan_active' });
    await relay.waitFor(m => m.type === 'folders');
    assert.equal(relay.received.find(m => m.type === 'active_sessions').sessions.length, first.sessions.length);
  } finally {
    await relay.close();
    for (const id of sessions) killExact(id);
  }
});

test('harness identity follows shell hooks, agent-only changes and SessionEnd', { skip: !hasZmx }, async () => {
  const name = 'harness-shell';
  iso.start(name, ['/bin/bash', '--noprofile', '--norc'], { cwd: root });
  const relay = await connectRelay();
  const report = agent => relay.waitFor(m => m.type === 'active_sessions' && m.sessions.some(s => s.sessionId === name && s.agent === agent));
  try {
    relay.send({ type: 'scan_active' });
    await report('shell');
    relay.client.updateHookState('conversation', 'done', name, 1, { hookEvent: 'Stop', agent: 'claude' });
    await report('claude');
    relay.client.updateHookState('conversation', 'done', name, 2, { hookEvent: 'Stop', agent: 'codex' });
    await report('codex');
    relay.received.length = 0;
    relay.client.updateHookState('conversation', 'done', name, 3, { hookEvent: 'SessionEnd', agent: 'codex' });
    await report('shell');
  } finally { await relay.close(); killExact(name); }
});

test('quota/1 daemon reports only after account_quota_refresh, never on connect', async () => {
  const relay = await connectRelay();
  try {
    const register = await relay.waitFor(m => m.type === 'register');
    assert.ok(register.capabilities.includes('quota/1'));
    await relay.waitFor(m => m.type === 'machine_stats');
    assert.deepEqual(relay.received.filter(m => m.type === 'account_quota'), []);
    relay.send({type: 'account_quota_refresh'});
    const update = await relay.waitFor(m => m.type === 'account_quota');
    assert.deepEqual(Object.keys(update).sort(), ['accounts', 'type']);
    assert.ok(Array.isArray(update.accounts));
  } finally { await relay.close(); }
});
