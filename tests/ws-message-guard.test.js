// tests/ws-message-guard.test.js
// relay 下发的消息字段来自浏览器，不可信。这里全部走真的 WebSocket 连接 + 真 PtyManager + 真 tmux：
// 坏消息要换来一条 pty_error，而不是让 daemon 进程退出（旧代码一条不带 data 的 pty_input 就崩）。
// 本文件改了 HOME / HARE_HOME / IPC 目录，所以单独成文件（node --test 每个文件一个进程）。
const assert = require('node:assert');
const { test, after } = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { createIsolatedTmux } = require('./helpers/isolated-tmux');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-wsguard-'));
process.env.HOME = path.join(root, 'home');
process.env.HARE_HOME = path.join(root, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(root, 'ipc');
// 私有 tmux server（tests/helpers/isolated-tmux.js）：进程内的 daemon 代码经 HARE_TMUX_SOCKET 一律 `-S <私有 socket>`，
// 测试建的会话、扫到的会话都在这里。不再靠 TMUX_TMPDIR —— 继承了 $TMUX 时它不起作用（LESSONS_LEARNED 2026-11-19）。
const iso = createIsolatedTmux('hare-wsg-');
if (iso) iso.useInProcess();
fs.mkdirSync(process.env.HOME, { recursive: true });

const WebSocket = require('ws');
const { WsClient } = require('../lib/ws-client');
const { PtyManager, tmuxName } = require('../lib/pty-manager');
const sessionMeta = require('../lib/session-metadata');

const hasTmux = !!iso;
const killExact = (name) => iso.tmux(['kill-session', '-t', `=${name}`], { stdio: 'ignore' });

after(() => {
  if (iso) iso.kill();   // 只是 -S 指定的这个私有 server
  // 私有 tmux server 被结束时，里面的 shell 还可能往临时 HOME 里写最后一笔（历史文件等），删到一半目录又多出文件就是 ENOTEMPTY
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

test('坏字段的消息回 pty_error（带 sessionId），daemon 不退出，后续消息照常处理', async () => {
  const relay = await connectRelay();
  try {
    const bad = [
      { type: 'local_doc_check', requestId: 'check', path: 42 },
      { type: 'pty_input', sessionId: 'g1' },                                    // 缺 data
      { type: 'pty_open', sessionId: 'g2', cols: 'abc', rows: 24 },              // cols 是字符串
      { type: 'pty_open', sessionId: 'g3', command: 'claude' },                  // command 不是数组
      { type: 'pty_resize', sessionId: 'g4', cols: -1, rows: 10 },
      { type: 'create_folder', sessionId: 'g5', name: { toString: 1 } },         // String(name) 会抛
      { type: 'rename_session', sessionId: 'g6', newName: 42 },
      { type: 'launch_worker', sessionId: 'worker-deadbeef', agent: '/bin/sh', cwd: process.env.HOME },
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
test('pty_open 时 node-pty spawn 失败：回 pty_error，fd 恢复后同一会话能正常打开', { skip: hasTmux ? false : 'tmux 不可用' }, async () => {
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

test('带 . 或 : 的 sessionId 不能借 tmux 的 target 语法打到别的会话上', { skip: hasTmux ? false : 'tmux 不可用' }, async () => {
  const victim = `hare-own-${process.pid}`;
  iso.tmux(['new-session', '-d', '-s', victim, 'sleep 600'], { stdio: 'ignore' });
  const relay = await connectRelay();
  const alive = () => iso.tmux(['has-session', '-t', `=${victim}`], { stdio: 'ignore' }).status === 0;
  try {
    assert.ok(alive());
    // tmux 把 `=名字:`、`=名字.0`、`=名字:0` 都解析成那个会话的窗口/窗格；旧代码原样拿来当会话名
    for (const id of [`${victim}:`, `${victim}.0`, `${victim}:0`]) {
      assert.match(tmuxName(id), /^cc-/, `${id} 不是真实会话名，应走 cc- 新名`);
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

test('灯变了只发 active_sessions，不重发 folders；周期轮询没变化什么都不发；scan_active 两样都发', { skip: hasTmux ? false : 'tmux 不可用' }, async () => {
  const name = `hare-lamp-${process.pid}`;
  // 等窗格命令在非 git 临时目录里启动后再扫描；new-session 返回时 cwd 还可能是 server 的仓库目录，
  // 那样异步 git 补全和后续 cwd 变化都会正确地触发额外的 active_sessions。
  iso.startIdleSession(name, root);
  const relay = await connectRelay();
  let n = 0;
  // 消息按发送顺序到达：list_dir 的回执到了，在它之前发出的消息就都已经到了
  const barrier = async () => {
    const p = `/nonexistent-barrier-${n += 1}`;
    relay.send({ type: 'list_dir', path: p });
    await relay.waitFor((m) => m.type === 'dir_entries' && m.path === p);
  };
  const since = (mark) => relay.received.slice(mark).filter((m) => m.type !== 'dir_entries').map((m) => m.type);
  const lamp = (msg) => msg.sessions.find((s) => s.sessionId === name)?.isRunning;
  try {
    await relay.waitFor((m) => m.type === 'folders');   // 连上时的那一轮（强制，两样都发）

    let mark = relay.received.length;
    relay.client.updateHookState('uuid-lamp', 'running', name);
    await barrier();
    assert.deepStrictEqual(since(mark), ['active_sessions'], '变灯只该发一条 active_sessions');
    assert.strictEqual(lamp(relay.received.at(-2)), true);

    mark = relay.received.length;
    relay.client._sendActiveSessions({ force: false });   // 60s 轮询那一发：什么都没变
    await barrier();
    assert.deepStrictEqual(since(mark), [], '没变化不该发任何东西');

    mark = relay.received.length;
    sessionMeta.createFolder('新文件夹', null, 'f-lamp');
    relay.client._sendActiveSessions({ force: false });   // 只有文件夹树变了
    await barrier();
    assert.deepStrictEqual(since(mark), ['folders']);

    mark = relay.received.length;
    relay.send({ type: 'scan_active' });                  // 新浏览器连上：relay 不缓存 folders，必须两样都发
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
    const resolve = async (requestId, target, probe) => {
      relay.send({ type: 'show_resolve', requestId, sessionId: 'notes', cwd: root, target, probe });
      return relay.waitFor(m => m.type === 'show_resolved' && m.requestId === requestId);
    };
    const invalid = await resolve('bad', []);
    assert.equal(invalid.code, 'invalid_message_field');
    assert.equal(invalid.params.field, 'target');
    assert.equal((await resolve('bad-probe', 'notes.md', 'yes')).params.field, 'probe');
    assert.equal((await resolve('good', 'notes.md')).item.target, file);
    assert.equal((await resolve('gone', 'missing.md')).code, 'file_not_found');
  } finally { await relay.close(); }
});

test('session-delta/1 reports one changed row after relay_hello and a full list on explicit scan', { skip: !hasTmux }, async () => {
  const sessions = ['wire-one', 'wire-two'];
  for (const id of sessions) iso.startIdleSession(id, root);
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

test('harness identity follows shell hooks, agent-only changes and SessionEnd', { skip: !hasTmux }, async () => {
  const name = 'harness-shell';
  iso.tmux(['new-session', '-d', '-s', name, '-c', root, '/bin/bash --noprofile --norc'], { stdio: 'ignore' });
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
