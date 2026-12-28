// tests/messaging-e2e.test.js
// 会话间消息端到端（docs/session-messaging.md 第 7 节第一层）：全部是真组件 ——
//   真 relay（本进程起 http + ws，真 sql.js 临时库）、真 daemon 子进程（bin/cli.js --daemon start --foreground）、
//   私有 zmx 目录、真 CLI 子进程、真 MCP SDK 客户端。
// 窗格里的「agent」是 tests/fixtures/line-agent.js：开括号粘贴、按回车认提交、经真 hooks/status.js 上报状态。
//
// 会话布局（机器 e2e-a）：
//   cc-alpha   alice 的会话，发送方（窗格里只是 sleep）
//   cc-beta    alice 的会话，line-agent（接收方）
//   cc-bobs    bob 的会话，line-agent（越权目标）
//   cc-shellbox alice 的会话，/bin/sh（普通 shell，永不粘贴）
//   loose      无主会话（手动建的 zmx），sleep
//   cc-delta / cc-epsilon  alice 的会话，sleep（没装 hook 的程序：消息只会排队，用来测撤回）
//   cc-gamma   alice 的会话，line-agent（回信推送：它发出的消息的回信要粘回它这里）
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { stopChild } = require('./helpers/stop-child.mts');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const zx = createIsolatedZmx('vme2e-');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const MCP = path.join(ROOT, 'bin', 'hare-mcp.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'line-agent.js');
const MACHINE = 'e2e-a';

const DATA = zx ? fs.mkdtempSync(path.join(os.tmpdir(), 'vme2e-data-')) : null;
if (DATA) {
  process.env.DB_PATH = path.join(DATA, 'users.db');
  process.env.JWT_SECRET = 'messaging-e2e-secret';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`超时：${what}`);
}

let relay, server, port, machineTokens, daemon, adminToken;
let folders, pages;
const home = DATA && path.join(DATA, 'home');
const hareHome = DATA && path.join(DATA, 'hare');
const ipcDir = DATA && path.join(DATA, 'ipc');
const panes = {};
const logs = {};

function childEnv(extra = {}) {
  return zx.env({
    HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir,
    HARE_MACHINE_ID: undefined, TAILSCALE_SOCKS5: undefined, CLAUDECODE: undefined,
    SHELL: '/bin/sh', ENV: undefined, BASH_ENV: undefined,
    PATH: path.join(DATA, 'bin') + ':' + process.env.PATH, LANG: 'en_US.UTF-8', ...extra,
  });
}

/** 以某个窗格的身份跑真 CLI：`hare msg …`（异步：relay 就在本进程里，不能 spawnSync 卡住它）。json: false = 人读格式。 */
function msg(pane, args, { input, json = true, command = 'msg' } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, command, ...args, ...(json ? ['--json'] : [])], {
      env: childEnv({ ZMX_DIR: zx.dir, ZMX_SESSION: pane }), stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.stdin.end(input ?? '');
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out); } catch { /* 非 JSON 输出 */ }
      resolve({ code, json, out, err });
    });
  });
}

function request(method, pathname, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers = {};
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

const sessionsOf = () => relay.machines.get(MACHINE)?.sessions || [];
const phaseOf = (id) => sessionsOf().find((s) => s.sessionId === id)?.phase;
const prompts = (name) => (fs.existsSync(logs[name]) ? fs.readFileSync(logs[name], 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);

before(async () => {
  if (!zx) return;
  for (const d of [home, hareHome, ipcDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

  // ── relay ──
  const auth = require('../packages/server/auth.js');
  const owners = require('../packages/server/session-owners.js');
  const pins = require('../packages/server/session-pins.js');
  machineTokens = require('../packages/server/machine-tokens.js');
  const { app } = require('../packages/server/index.js');
  const { RelayServer } = require('../packages/server/relay.js');
  await auth.createUser('admin', 'admin-pass', 'admin');
  await auth.createUser('alice', 'alice-pass');
  await auth.createUser('bob', 'bob-pass');
  await owners.init();
  await machineTokens.init();
  await pins.init();
  folders = await import('../packages/server/session-folders.mts');
  folders.init(DATA);
  pages = await import('../packages/server/project-pages.mts');
  await pages.init();
  const invite = machineTokens.createInvite({ machineId: MACHINE });
  const { machineToken } = machineTokens.redeemInvite(invite.code);
  owners.setOwner(MACHINE, 'alpha', 'alice');
  owners.setOwner(MACHINE, 'beta', 'alice');
  owners.setOwner(MACHINE, 'shellbox', 'alice');
  owners.setOwner(MACHINE, 'bobs', 'bob');
  owners.setOwner(MACHINE, 'delta', 'alice');
  owners.setOwner(MACHINE, 'epsilon', 'alice');
  owners.setOwner(MACHINE, 'gamma', 'alice');
  server = http.createServer(app);
  relay = new RelayServer();
  global.relayServer = relay;
  relay.attachToHttpServer(server);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  adminToken = (await request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body.token;

  // ── 私有 zmx 目录里的会话 ──
  fs.mkdirSync(path.join(DATA, 'bin'));
  const base = childEnv();
  fs.writeFileSync(path.join(home, '.profile'), `export PATH=${JSON.stringify(base.PATH)}\n`);
  const create = (name, argv, extraEnv = {}) => {
    zx.start(name, argv, { env: childEnv(extraEnv), cols: 160, rows: 40 });
    panes[name] = name;
  };
  logs.beta = path.join(DATA, 'beta.log');
  logs.bobs = path.join(DATA, 'bobs.log');
  logs.gamma = path.join(DATA, 'gamma.log');
  create('cc-alpha', ['sleep', '100000']);
  create('cc-beta', [process.execPath, FIXTURE], { LINE_AGENT_LOG: logs.beta });
  create('cc-bobs', [process.execPath, FIXTURE], { LINE_AGENT_LOG: logs.bobs });
  create('cc-shellbox', ['/bin/sh']);
  create('loose', ['sleep', '100000']);
  create('cc-delta', ['sleep', '100000']);
  create('cc-epsilon', ['sleep', '100000']);
  create('cc-gamma', [process.execPath, FIXTURE], { LINE_AGENT_LOG: logs.gamma });

  // ── 真 daemon ──
  fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({
    machineId: MACHINE,
    centralServer: { enabled: true, url: `ws://127.0.0.1:${port}/ws`, machineToken, machineId: MACHINE },
  }), { mode: 0o600 });
  const daemonLog = fs.openSync(path.join(DATA, 'daemon.log'), 'a');
  daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: base, stdio: ['ignore', daemonLog, daemonLog] });
  fs.closeSync(daemonLog);

  await until(() => relay.machines.get(MACHINE)?.capabilities?.includes('messaging/1'), 'daemon 连上并声明 messaging/1');
  await until(() => ['alpha', 'beta', 'bobs', 'shellbox', 'loose', 'delta', 'epsilon', 'gamma'].every((id) => sessionsOf().some((s) => s.sessionId === id)), '会话列表上报');
  await until(() => phaseOf('beta') === 'idle' && phaseOf('bobs') === 'idle' && phaseOf('gamma') === 'idle', 'line-agent 启动后上报 idle');
});

after(async () => {
  if (!zx) return;
  if (daemon) await stopChild(daemon);
  relay?._agents.stop();
  for (const ws of relay ? [...relay.machines.values()].map((m) => m.ws) : []) ws.terminate();
  await new Promise((r) => (server ? server.close(r) : r()));
  zx.kill();
  fs.rmSync(DATA, { recursive: true, force: true });
});

const skip = zx ? false : '本机没有 zmx';


test('whoami：在 zmx 会话里返回 机器/会话 与主人；不在 zmx 里报 not_in_session', { skip }, async () => {
  const r = await msg(panes['cc-alpha'], ['whoami']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json.ref, `${MACHINE}/alpha`);
  assert.equal(r.json.principal, 'alice');
  assert.equal(r.json.ownerSource, 'ledger');
  assert.equal(r.json.pane, 'zmx:cc-alpha');

  // 不在任何窗格里（没有 ZMX_SESSION，父进程链也不在会话里）
  const outside = await new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'msg', 'whoami', '--json'], { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', (code) => resolve({ code, json: JSON.parse(out) }));
  });
  assert.equal(outside.code, 1);
  assert.equal(outside.json.error.code, 'not_in_session');
});

test('ls：只列出主人自己的会话，别人的、无主的都不出现；带 phase 与 agent', { skip }, async () => {
  const r = await msg(panes['cc-alpha'], ['ls']);
  assert.equal(r.code, 0, r.out + r.err);
  const refs = r.json.sessions.map((s) => s.ref).sort();
  assert.deepEqual(refs, ['alpha', 'beta', 'delta', 'epsilon', 'gamma', 'shellbox'].map((id) => `${MACHINE}/${id}`));
  const beta = r.json.sessions.find((s) => s.sessionId === 'beta');
  assert.equal(beta.phase, 'idle');
  assert.equal(beta.agent, 'claude', 'status.js 从 transcript_path 认出 claude');
  assert.equal(r.json.sessions.find((s) => s.sessionId === 'alpha').self, true);
  // daemon 声明了 tasks/1：relay 给 machines[] 加 tasks / load / agents，sessions[] 加 task（docs/agent-tasks.md 4.2 节）
  assert.equal(r.json.machines.length, 1);
  const [mach] = r.json.machines;
  assert.deepEqual(Object.keys(mach).sort(), ['agents', 'load', 'machineId', 'messaging', 'online', 'tasks']);
  assert.deepEqual({ machineId: mach.machineId, online: mach.online, messaging: mach.messaging, tasks: mach.tasks },
    { machineId: MACHINE, online: true, messaging: true, tasks: true });
  assert.deepEqual(Object.keys(mach.load).sort(),
    ['agentSessions', 'at', 'cpu', 'disk', 'gpuError', 'gpus', 'idle', 'mem', 'running', 'waiting']);
  assert.equal(mach.load.agentSessions, 2, 'alice 看得见的 agent 会话只有 beta、gamma（bob 的不算）');
  assert.ok(r.json.sessions.every((s) => s.task === null), '没有任务时 task 为 null');
  // 过滤
  const idle = await msg(panes['cc-alpha'], ['ls', '--phase', 'idle']);
  assert.deepEqual(idle.json.sessions.map((s) => s.sessionId).sort(), ['beta', 'gamma']);
});

test('send → 目标空闲时被括号粘贴进去、只提交一次、逐字一致 → 显式 reply → wait 拿到回复', { skip }, async () => {
  const text = '请显式回复：看下 "train-rover" 的 loss\n第二行：中文、引号 \' " 与 <尖括号>';
  const sent = await msg(panes['cc-alpha'], ['send', `${MACHINE}/beta`], { input: text });
  assert.equal(sent.code, 0, sent.out + sent.err);
  const [m] = sent.json.messages;
  assert.match(m.id, /^m_/);
  assert.equal(m.to, `${MACHINE}/beta`);

  const waited = await msg(panes['cc-alpha'], ['wait', m.id, '--timeout', '20']);
  assert.equal(waited.code, 0, waited.out + waited.err);
  assert.equal(waited.json.status, 'replied');
  assert.equal(waited.json.reply.text, 'pong（显式回复）');
  assert.equal(waited.json.reply.auto, false);
  assert.equal(waited.json.reply.from, `${MACHINE}/beta`);

  const got = prompts('beta').filter((e) => e.prompt);
  assert.equal(got.length, 1, '一次投递只提交一次');
  assert.ok(got[0].prompt.includes(`<hare-message id="${m.id}" from="${MACHINE}/alpha"`), got[0].prompt);
  assert.ok(got[0].prompt.includes(text), '正文逐字一致（多行、中文、引号）');
  const replied = await until(() => prompts('beta').find((e) => e.replyExit !== undefined), 'line-agent 里的 msg reply 退出');
  assert.equal(replied.replyExit, 0, replied.replyOut);
  // 显式回复优先：随后那次 Stop 的 last_assistant_message 不会再生成一条自动回复
  await sleep(1500);
  const inbox = await msg(panes['cc-alpha'], ['inbox']);
  assert.deepEqual(inbox.json.messages, [], '回复已被 wait 取走，不会再出现在收件箱里，也没有多出自动回复');
  // 终态且已被取走：relay 内存里删掉了
  assert.equal(relay._agents.store.get(m.id), null);
});

test('不显式回复：本轮 Stop 的 last_assistant_message 作为自动回复回来', { skip }, async () => {
  await until(() => phaseOf('beta') === 'idle', 'beta 回到 idle');
  const sent = await msg(panes['cc-alpha'], ['send', `${MACHINE}/beta`, '-m', '随便问一句']);
  const id = sent.json.messages[0].id;
  const waited = await msg(panes['cc-alpha'], ['wait', id, '--timeout', '20']);
  assert.equal(waited.json.status, 'replied');
  assert.equal(waited.json.reply.auto, true);
  assert.match(waited.json.reply.text, /^自动回复：我看完了 \d+ 字$/);
});

test('回信推送（msg-push/1）：发送方不挂 wait，对方的自动回复粘回发送方窗格（带 reply-to）；发送方处理回信那一轮不会再弹回去', { skip }, async () => {
  assert.ok(relay.machines.get(MACHINE).capabilities.includes('msg-push/1'), 'daemon 声明 msg-push/1');
  await until(() => phaseOf('beta') === 'idle' && phaseOf('gamma') === 'idle', 'beta / gamma 都空闲');
  const betaBefore = prompts('beta').filter((e) => e.prompt).length;
  const sent = await msg(panes['cc-gamma'], ['send', `${MACHINE}/beta`, '-m', '推送测试：随便问一句']);
  assert.equal(sent.code, 0, sent.out + sent.err);
  const id = sent.json.messages[0].id;
  const pushed = await until(() => prompts('gamma').find((e) => e.prompt && e.prompt.includes(`reply-to="${id}"`)), '回信粘进 gamma', 25000);
  assert.match(pushed.prompt, new RegExp(`<hare-message id="m_[A-Za-z0-9_-]+" from="${MACHINE}/beta" thread="[^"]+" reply-to="${id}" auto="true">`));
  assert.ok(pushed.prompt.includes('（回复你发的 '), pushed.prompt);
  assert.ok(pushed.prompt.includes('推送测试：随便问一句'), '引了原消息开头');
  assert.match(pushed.prompt, /自动回复：我看完了 \d+ 字/);
  assert.match(pushed.prompt, /不用再回复/);
  // gamma 处理回信那一轮的 Stop 会回 msg_auto_reply，relay 丢弃（回信 expectReply=false）：beta 不会再收到东西
  await until(() => phaseOf('gamma') === 'idle', 'gamma 处理完回到 idle');
  await sleep(1500);
  assert.equal(prompts('beta').filter((e) => e.prompt).length, betaBefore + 1, 'beta 只收到原消息一次');
  await until(() => relay._agents.store.get(id) === null, '原消息与回信都回收');
});

test('向人提问（msg ask）：真 CLI 问完立即返回；页面上点选项后，回答作为 <hare-message question=…> 粘回提问的窗格；--timeout 挂着等时直接拿到', { skip }, async () => {
  const alice = await openBrowser('alice', 'alice-pass');
  try {
    await until(() => phaseOf('gamma') === 'idle', 'gamma 空闲');
    const asked = await msg(panes['cc-gamma'], ['ask', '-m', '先跑哪个实验？', '--options', 'A：基线|B：新方法']);
    assert.equal(asked.code, 0, asked.out + asked.err);
    const q = asked.json.question;
    assert.equal(q.status, 'open');
    assert.deepEqual(q.options, ['A：基线', 'B：新方法']);
    const pushed = await until(() => alice.msgs.find((m) => m.type === 'session_question' && m.question.id === q.id), 'alice 看到提问');
    assert.deepEqual(pushed.question.from, { machineId: MACHINE, sessionId: 'gamma' });
    await until(() => alice.msgs.some((m) => m.type === 'active_sessions' && m.sessions.find((x) => x.sessionId === 'gamma')?.askOpen), '会话带 askOpen');
    const before = prompts('gamma').filter((e) => e.prompt).length;
    alice.send(JSON.stringify({ type: 'answer_session_question', machineId: MACHINE, sessionId: 'gamma', questionId: q.id, choice: 1 }));
    const got = await until(() => prompts('gamma').filter((e) => e.prompt).slice(before).find((e) => e.prompt.includes(`question="${q.id}"`)), '回答粘回 gamma', 25000);
    assert.ok(got.prompt.includes(`<hare-message id="`), got.prompt);
    assert.ok(got.prompt.includes(`from="alice" question="${q.id}">\n问题：先跑哪个实验？\n回答：B：新方法\n</hare-message>`), got.prompt);
    assert.match(got.prompt, /不用回复，按回答继续/);

    // 挂着等：CLI 一直等到人在页面上回答
    await until(() => phaseOf('gamma') === 'idle', 'gamma 回到空闲');
    const waiting = msg(panes['cc-gamma'], ['ask', '-m', '要不要重跑？', '--timeout', '20']);
    const q2 = await until(() => alice.msgs.find((m) => m.type === 'session_question' && m.question.question === '要不要重跑？'), '第二个提问');
    alice.send(JSON.stringify({ type: 'answer_session_question', machineId: MACHINE, sessionId: 'gamma', questionId: q2.question.id, text: '先别，等我看下日志' }));
    const answered = await waiting;
    assert.equal(answered.code, 0, answered.out + answered.err);
    assert.equal(answered.json.status, 'answered');
    assert.equal(answered.json.question.answer, '先别，等我看下日志');
    await sleep(1000);
    assert.ok(!prompts('gamma').some((e) => e.prompt && e.prompt.includes(`question="${q2.question.id}"`)), '等着拿到了就不再粘');
  } finally { alice.terminate(); }
});

test('read：读到对方窗格输出，凭据在目标机上被脱敏', { skip }, async () => {
  const r = await msg(panes['cc-alpha'], ['read', `${MACHINE}/beta`, '--lines', '50']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.json.ref, `${MACHINE}/beta`);
  assert.equal(r.json.pane, 'zmx:cc-beta');
  assert.match(r.json.text, /line-agent 就绪/);
  assert.match(r.json.text, /\[REDACTED:api_key\]/);
  assert.ok(!r.json.text.includes('FIXTUREFIXTURE'), '原文不出机器');
  assert.ok(r.json.redactions >= 1);
});

test('越权：别人的会话 send / read / wait 都被拒，且与「会话不存在」完全一致', { skip }, async () => {
  const bob = await msg(panes['cc-alpha'], ['send', `${MACHINE}/bobs`, '-m', '越权']);
  const nope = await msg(panes['cc-alpha'], ['send', `${MACHINE}/no-such-session`, '-m', '越权']);
  assert.deepEqual(bob.json.messages, [{ id: null, to: `${MACHINE}/bobs`, status: 'denied' }]);
  assert.deepEqual(nope.json.messages, [{ id: null, to: `${MACHINE}/no-such-session`, status: 'denied' }]);

  const readBob = await msg(panes['cc-alpha'], ['read', `${MACHINE}/bobs`]);
  const readNope = await msg(panes['cc-alpha'], ['read', `${MACHINE}/no-such-session`]);
  assert.equal(readBob.code, 1);
  assert.equal(readBob.json.error.code, 'denied');
  assert.equal(readBob.json.error.message.replace('bobs', 'X'), readNope.json.error.message.replace('no-such-session', 'X'));

  const waitBob = await msg(panes['cc-alpha'], ['wait', '--session', `${MACHINE}/bobs`, '--timeout', '1']);
  assert.equal(waitBob.json.error.code, 'denied');
  await sleep(1000);
  assert.deepEqual(prompts('bobs'), [], 'bob 的窗格里什么都没有被粘贴');
});

test('普通 shell 会话：永不粘贴，返回 undeliverable(not_agent)，窗格里没出现任何字符', { skip }, async () => {
  const before = zx.screen(panes['cc-shellbox']);
  const sent = await msg(panes['cc-alpha'], ['send', `${MACHINE}/shellbox`, '-m', 'echo 不该被执行']);
  const id = sent.json.messages[0].id;
  const first = sent.json.messages[0].status;
  if (first !== 'undeliverable') {
    // agent 未知时由目标机的门控判定（窗格当前命令是 shell）
    const waited = await msg(panes['cc-alpha'], ['wait', id, '--timeout', '10']);
    assert.equal(waited.json.status, 'failed');
    assert.equal(waited.json.message.reason, 'not_agent');
  } else {
    assert.equal(sent.json.messages[0].reason, 'not_agent');
  }
  await sleep(500);
  assert.equal(zx.screen(panes['cc-shellbox']), before, 'shell 窗格内容前后一致');
});

test('无主会话：没配 defaultOwner 拒绝（no_owner）；管理员配置后按默认主人认定身份', { skip }, async () => {
  const denied = await msg(panes.loose, ['whoami']);
  assert.equal(denied.code, 1);
  assert.equal(denied.json.error.code, 'no_owner');
  const sendDenied = await msg(panes.loose, ['send', `${MACHINE}/beta`, '-m', 'x']);
  assert.equal(sendDenied.json.error.code, 'no_owner');

  const put = await request('PUT', `/api/machines/${MACHINE}/default-owner`, { token: adminToken, body: { owner: 'alice' } });
  assert.equal(put.status, 200);
  try {
    const ok = await msg(panes.loose, ['whoami']);
    assert.equal(ok.json.principal, 'alice');
    assert.equal(ok.json.ownerSource, 'defaultOwner');
    // 机器上的会话现在属于 alice 和 bob 两个人：标为共用账号（只能触达本机）
    assert.equal(ok.json.sharedAccount, true);
    const ls = await msg(panes.loose, ['ls']);
    assert.ok(ls.json.sessions.some((s) => s.sessionId === 'loose'), '无主会话按默认主人归 alice');
    assert.ok(!ls.json.sessions.some((s) => s.sessionId === 'bobs'));
    assert.equal(ls.json.sharedAccount, true);
    // 人读格式：提示里带出路（管理员打开「信任共用账号」，或一人一个系统账号与 daemon）
    const plain = await msg(panes.loose, ['whoami'], { json: false });
    assert.match(plain.out, /只能触达本机会话/);
    assert.match(plain.out, /信任共用账号/);
    assert.match((await msg(panes.loose, ['ls'], { json: false })).out, /独立的系统账号与 daemon/);

    // 管理员信任这台机器：不重启 daemon，下一条请求就不再受限、也不再提示
    assert.equal((await request('PUT', `/api/machines/${MACHINE}/trust-shared-account`, { token: adminToken, body: { trusted: true } })).status, 200);
    try {
      assert.equal((await msg(panes.loose, ['whoami'])).json.sharedAccount, false);
      const trusted = await msg(panes.loose, ['whoami'], { json: false });
      assert.equal(trusted.code, 0);
      assert.doesNotMatch(trusted.out, /只能触达本机会话/);
      assert.ok(!(await msg(panes.loose, ['ls'])).json.sessions.some((s) => s.sessionId === 'bobs'), '信任后仍按主人判权');
    } finally {
      await request('PUT', `/api/machines/${MACHINE}/trust-shared-account`, { token: adminToken, body: { trusted: false } });
    }
  } finally {
    await request('PUT', `/api/machines/${MACHINE}/default-owner`, { token: adminToken, body: { owner: null } });
  }
});

test('MCP：官方 SDK 调用 hare_show、hare_send + hare_wait、hare_ask', { skip }, async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'hare-e2e', version: '1.0.0' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [MCP], stderr: 'pipe', cwd: home,
    env: childEnv({ ZMX_DIR: zx.dir, ZMX_SESSION: panes['cc-alpha'] }),
  }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'hare_annotation', 'hare_ask', 'hare_docs', 'hare_inbox', 'hare_list_sessions', 'hare_migrate', 'hare_project', 'hare_read_output', 'hare_reply', 'hare_send', 'hare_show', 'hare_spawn', 'hare_suggest_target',
      'hare_task_claim', 'hare_task_create', 'hare_task_fanout', 'hare_task_get', 'hare_task_list', 'hare_task_review', 'hare_task_update',
      'hare_task_worker', 'hare_wait', 'hare_whoami',
    ]);
    // 开场白在握手时就给，三家 CLI 都会交给模型；要紧的话在前 512 个字符里
    assert.match(client.getInstructions(), /先调用 hare_project/);
    assert.ok(client.getInstructions().length <= 512);
    const nowhere = await client.callTool({ name: 'hare_project', arguments: {} });
    assert.deepEqual(nowhere.structuredContent, { project: null });
    assert.equal((await msg(panes['cc-alpha'], [], { command: 'project', json: false })).out, '这个会话不在任何项目文件夹里\n');
    // 真 daemon 读真文件：正文、待办、同一个项目里的会话
    const plan = path.join(home, 'PROJECT.md');
    fs.writeFileSync(plan, '# 官网\n\n## 现状\n\n首页做完了。\n');
    const site = folders.createFolder('alice', '官网').id;
    for (const id of ['alpha', 'beta']) folders.assignSession('alice', MACHINE, id, site);
    folders.updatePanel('alice', site, { collection: 'todos', action: 'add', text: '写更新日志' });
    pages.editPage(site, { action: 'main', document: { machineId: MACHINE, path: plan, name: 'PROJECT.md' } });
    const { project, document, todos, sessions } = (await client.callTool({ name: 'hare_project', arguments: {} })).structuredContent;
    // bob 的会话也在这个系统账号下，谁都能冒用 alpha 的名义来问，所以不给待办
    assert.deepEqual([project, todos, sessions.map(s => s.ref).sort()], [{ name: '官网' }, undefined, [`${MACHINE}/alpha`, `${MACHINE}/beta`]]);
    assert.deepEqual([document.path, document.here, document.text], [plan, true, fs.readFileSync(plan, 'utf8')]);
    const printed = await msg(panes['cc-alpha'], [], { command: 'project', json: false });
    assert.match(printed.out, /^项目：官网\n项目文档：.*PROJECT\.md\n[^]*首页做完了。[^]*会话：[^]*\/alpha/);
    fs.rmSync(plan);
    assert.equal((await client.callTool({ name: 'hare_project', arguments: {} })).structuredContent.document.problem, 'file_not_found');
    assert.equal((await msg(panes['cc-alpha'], ['extra'], { command: 'project', json: false })).code, 1);
    const who = await client.callTool({ name: 'hare_whoami', arguments: {} });
    assert.equal(who.structuredContent.ref, `${MACHINE}/alpha`);
    fs.writeFileSync(path.join(home, 'report.html'), '<title>Training</title>');
    const shown = await client.callTool({ name: 'hare_show', arguments: { target: 'report.html', title: 'Training' } });
    assert.equal(shown.isError, undefined, JSON.stringify(shown.structuredContent));
    assert.equal(shown.structuredContent.displayed, false);
    assert.equal(shown.structuredContent.item.target, path.join(home, 'report.html'));
    const missing = await client.callTool({ name: 'hare_show', arguments: { target: 'missing.md' } });
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent.error.code, 'file_not_found');

    // 会话文档：MCP 挂上 → CLI 列出 → 文件删了照样能按原路径取下
    fs.writeFileSync(path.join(home, 'plan.md'), '# Plan\n');
    const attached = await client.callTool({ name: 'hare_docs', arguments: { action: 'attach', target: 'plan.md', title: 'Plan' } });
    assert.equal(attached.isError, undefined, JSON.stringify(attached.structuredContent));
    assert.deepEqual(attached.structuredContent.documents.map(d => [d.title, d.target]), [['Plan', path.join(home, 'plan.md')]]);
    const listed = await msg(panes['cc-alpha'], [], { command: 'docs' });
    assert.equal(listed.code, 0, listed.out + listed.err);
    assert.deepEqual(listed.json.documents.map(d => d.target), [path.join(home, 'plan.md')]);
    fs.rmSync(path.join(home, 'plan.md'));
    const detached = await msg(panes['cc-alpha'], ['detach', path.join(home, 'plan.md')], { command: 'docs' });
    assert.equal(detached.code, 0, detached.out + detached.err);
    assert.deepEqual(detached.json.documents, []);
    const notAttached = await client.callTool({ name: 'hare_docs', arguments: { action: 'detach', target: 'report.html' } });
    assert.equal(notAttached.structuredContent.error.code, 'folder_item_not_found');

    await until(() => phaseOf('beta') === 'idle', 'beta 回到 idle');
    const sent = await client.callTool({ name: 'hare_send', arguments: { to: [`${MACHINE}/beta`], text: '请显式回复：来自 MCP' } });
    const id = sent.structuredContent.messages[0].id;
    const waited = await client.callTool({ name: 'hare_wait', arguments: { messages: [id], timeout: 20 } });
    assert.equal(waited.structuredContent.status, 'replied');
    assert.equal(waited.structuredContent.reply.text, 'pong（显式回复）');

    const denied = await client.callTool({ name: 'hare_read_output', arguments: { target: `${MACHINE}/bobs` } });
    assert.equal(denied.isError, true);
    assert.equal(denied.structuredContent.error.code, 'denied');

    const asked = await client.callTool({ name: 'hare_ask', arguments: { question: 'MCP 提问', options: ['是', '否'] } });
    assert.equal(asked.isError, undefined, JSON.stringify(asked.structuredContent));
    assert.equal(asked.structuredContent.question.status, 'open');
    assert.ok(relay._agents.questions.hasOpen(MACHINE, 'alpha'));
    relay._agents.onSessionGone(MACHINE, 'alpha');    // 撤掉这个问题（问题跟着会话走），不影响后面的用例
    assert.equal(relay._agents.questions.hasOpen(MACHINE, 'alpha'), false);
  } finally {
    await client.close();
  }
});

test('没装 hook 的目标：消息排队（no_hook）；zmx 会话没了之后目标机判 undeliverable(session_gone)', { skip }, async () => {
  const sent = await msg(panes['cc-alpha'], ['send', `${MACHINE}/delta`, '-m', '排着']);
  const id = sent.json.messages[0].id;
  const queued = await until(() => {
    const entry = relay._agents.store.get(id);
    return entry?.reason && entry;
  }, '目标机回报原因');
  assert.equal(queued.reason, 'no_hook', JSON.stringify(queued));
  assert.equal(relay._agents.store.get(id).status, 'queued');
  const ls = await msg(panes['cc-alpha'], ['ls', '--query', 'delta']);
  assert.equal(ls.json.sessions[0].pendingFromMe, 1);
  zx.zmx(['kill', 'cc-delta']);
  const waited = await msg(panes['cc-alpha'], ['wait', id, '--timeout', '10']);
  assert.equal(waited.json.status, 'failed');
  assert.equal(waited.json.message.status, 'undeliverable');
  assert.equal(waited.json.message.reason, 'session_gone');
});

/** 浏览器连接（JWT），收下所有下行消息。 */
async function openBrowser(username, password) {
  const WebSocket = require('ws');
  const token = (await request('POST', '/api/login', { body: { username, password } })).body.token;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
  ws.msgs = [];
  ws.on('message', (d) => ws.msgs.push(JSON.parse(d)));
  await until(() => ws.msgs.some((m) => m.type === 'whoami'), `${username} 浏览器握手`);
  return ws;
}

test('浏览器：主人看得到消息推送与列表、未读数；别人看不到；在页面上停止会话 → 排队消息 session_gone', { skip }, async () => {
  const alice = await openBrowser('alice', 'alice-pass');
  const bob = await openBrowser('bob', 'bob-pass');
  try {
    const sent = await msg(panes['cc-alpha'], ['send', `${MACHINE}/epsilon`, '-m', '页面上能看到我']);
    const id = sent.json.messages[0].id;
    const pushed = await until(() => alice.msgs.find((m) => m.type === 'session_message' && m.message.id === id), 'alice 收到推送');
    assert.equal(pushed.message.text, '页面上能看到我');
    assert.deepEqual(pushed.message.from, { machineId: MACHINE, sessionId: 'alpha' });
    assert.deepEqual(pushed.message.to, { machineId: MACHINE, sessionId: 'epsilon' });
    assert.equal(pushed.message.seen, false);
    assert.equal('_seenBy' in pushed.message, false, '内部字段不出 relay');

    alice.send(JSON.stringify({ type: 'list_session_messages', machineId: MACHINE, sessionId: 'epsilon' }));
    const list = await until(() => alice.msgs.find((m) => m.type === 'session_messages' && m.sessionId === 'epsilon'
      && m.messages.some(item => item.id === id)), 'alice 拿到列表');
    assert.ok(list.messages.some((m) => m.id === id));
    assert.deepEqual(list.unread.find((u) => u.sessionId === 'epsilon'), { machineId: MACHINE, sessionId: 'epsilon', count: 1 });

    alice.send(JSON.stringify({ type: 'mark_messages_seen', machineId: MACHINE, sessionId: 'epsilon', messageIds: [id] }));
    await until(() => alice.msgs.filter((m) => m.type === 'session_messages').some((m) => !m.sessionId
      && !m.unread.some((u) => u.sessionId === 'epsilon')), '已读后未读数清零');

    // bob 的列表请求越权被拒，推送也收不到
    bob.send(JSON.stringify({ type: 'list_session_messages', machineId: MACHINE, sessionId: 'epsilon' }));
    await until(() => bob.msgs.some((m) => m.type === 'pty_error' && m.action === 'list_session_messages'), 'bob 被拒');
    bob.send(JSON.stringify({ type: 'list_session_messages' }));
    const bobList = await until(() => bob.msgs.find((m) => m.type === 'session_messages'), 'bob 的全量列表');
    assert.ok(!bobList.messages.some((m) => m.id === id));
    assert.ok(!bob.msgs.some((m) => m.type === 'session_message' && m.message.id === id));

    // 在页面上停止 epsilon：relay 把排队的消息置 session_gone 并让目标机撤回
    alice.send(JSON.stringify({ type: 'stop_terminal', machineId: MACHINE, sessionId: 'epsilon' }));
    const gone = await until(() => alice.msgs.find((m) => m.type === 'session_message' && m.message.id === id
      && m.message.status === 'undeliverable'), 'alice 看到 session_gone');
    assert.equal(gone.message.reason, 'session_gone');
    await until(() => zx.zmx(['get', 'cc-epsilon']).status !== 0, '目标机执行 pty_kill');
  } finally {
    alice.close();
    bob.close();
  }
});

test('群组发送按主人、机器和文件夹过滤并去重，Dashboard 使用登录身份', { skip }, async () => {
  const pins = require('../packages/server/session-pins');
  const folders = require('../packages/server/session-folders.mts');
  const folder = folders.createFolder('alice', 'Build');
  pins.pin('alice', MACHINE, 'alpha');
  pins.pin('alice', MACHINE, 'bobs');
  pins.pin('bob', MACHINE, 'shellbox');
  for (const id of ['alpha', 'shellbox', 'bobs']) folders.assignSession('alice', MACHINE, id, folder.id);
  folders.assignSession('alice', 'laptop-a', 'other', folder.id);
  try {
    const group = `@folder:${MACHINE}/${folder.id}`;
    const sent = await msg(panes['cc-alpha'], ['send', '@pinned', group, '-m', 'Batch', '--no-reply']);
    assert.equal(sent.code, 0, sent.out);
    assert.deepEqual(sent.json.messages.map(m => m.to).sort(), ['alpha', 'shellbox'].map(id => `${MACHINE}/${id}`));
    const { body: { token } } = await request('POST', '/api/login', { body: { username: 'alice', password: 'alice-pass' } });
    const result = await request('POST', '/api/messages/send', { token, body: { to: ['@pinned'], text: 'Checkpoint' } });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.messages.map(m => m.to), [`${MACHINE}/alpha`]);
    assert.equal(relay._agents.store.get(result.body.messages[0].id).fromUser, 'alice');
    const denied = await request('POST', '/api/messages/send', { token, body: { to: [`${MACHINE}/bobs`], text: 'Private' } });
    assert.equal(denied.body.messages[0].status, 'denied');
  } finally {
    folders.deleteFolder('alice', folder.id);
    pins.unpin('alice', MACHINE, 'alpha');
    pins.unpin('alice', MACHINE, 'bobs');
    pins.unpin('bob', MACHINE, 'shellbox');
  }
});
