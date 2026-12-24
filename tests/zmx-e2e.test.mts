// tests/zmx-e2e.test.mts
// zmx 终端后端的端到端（docs/terminal-backends.md）：全部是真组件 ——
//   真 relay（tests/helpers/real-relay.js）、真 daemon 子进程、私有 zmx socket 目录、真 CLI 子进程、按浏览器协议登录的真 ws 客户端。会话里的「agent」是 tests/fixtures/line-agent.js：
//   开括号粘贴、按回车认提交、经真 hooks/status.js 上报状态、要求显式回复时在自己的会话里跑真 `hare msg reply`。
//
// 会话布局（机器 zmx-a，全部归 admin）：
//   zmx：cc-tagent（line-agent）、cc-tsender（sleep，发送方）
//   zmx ：cc-zagent（line-agent）、cc-zsender（sleep，发送方）、cc-zshell（/bin/sh）、cc-quiet（sleep）、cc-busy（每秒打一行）
//   另有用例自己从「网页终端」新建的 webby（走 daemon，落在 zmx 里）与 cc-zrestore（恢复用）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import nodePty from 'node-pty';
import WebSocket from 'ws';
import { stopChild } from './helpers/stop-child.mts';
import type { ChildProcess } from 'node:child_process';
import { createIsolatedZmx, zmxSkipReason } from './helpers/isolated-zmx.mts';
import type { EnvPatch, IsolatedZmx } from './helpers/isolated-zmx.mts';
import { startRealRelay, sessionOwners } from './helpers/legacy.mts';
import type { BrowserSocket, RealRelay, RelaySession } from './helpers/legacy.mts';

const skip = zmxSkipReason();
const zmxEnv = (skip ? null : createIsolatedZmx('hze-')) as IsolatedZmx;
const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const STATUS = path.join(ROOT, 'hooks', 'status.js');
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'line-agent.js');
const MACHINE = 'zmx-a';

const DATA = skip ? '' : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vzmx-data-')));
const home = path.join(DATA, 'home');
const hareHome = path.join(DATA, 'hare');
const ipcDir = path.join(DATA, 'ipc');
const agentsBin = path.join(DATA, 'agents-bin');
const argvLog = path.join(DATA, 'argv.log');
const bindingsFile = path.join(hareHome, 'agent-bindings.json');
const daemonLog = path.join(DATA, 'daemon.log');
const logs: Record<string, string> = {};

/** 会话里的进程看到的身份变量（或空：不在任何会话里）。 */
type Identity = EnvPatch;

interface CliResult<T> {
  code: number | null;
  json: T;
  out: string;
  err: string;
}

/** `hare msg … --json` 各子命令的输出（只列断言的字段）。 */
interface MsgJson {
  ref: string;
  principal: string;
  pane: string;
  text: string;
  status: string;
  error: { code: string };
  messages: { id: string; status: string; reason?: string }[];
  message: { reason: string };
  reply: { text: string; from: string; auto: boolean };
}

/** `hare agents restore --json` 的输出。 */
interface RestoreJson {
  plan: { name: string; action: string; command?: string; started?: boolean }[];
}

/** line-agent 记的一条日志。 */
interface AgentLogEntry {
  prompt?: string;
  replyExit?: number;
  replyOut?: string;
}

/** line-agent 启动时记的参数（$LINE_AGENT_ARGV_LOG）。 */
interface ArgvEntry {
  argv: string[];
  cwd: string;
  as: string;
}

/** 对话绑定台账里的一条。 */
interface Binding {
  agent: string;
  conversationId: string;
  tmuxPane: string;
  paneIndex: string;
  serverPid: number;
  zmxGoneAt?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
async function until<T>(pred: () => T | Promise<T>, what: string, ms: number = 15000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v as NonNullable<T>;
    await sleep(100);
  }
  throw new Error(`超时：${what}\n${fs.existsSync(daemonLog) ? fs.readFileSync(daemonLog, 'utf8').slice(-1500) : ''}`);
}

let relayEnv: RealRelay;
let daemon: ChildProcess;
let browser: BrowserSocket;

function childEnv(extra: EnvPatch = {}): NodeJS.ProcessEnv {
  return zmxEnv.env({
    HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir,
    HARE_ZMX_DIR: zmxEnv.dir, HARE_ZMX_GUARD: '1', ZMX_DIR: undefined, ZMX_SESSION: undefined, ZMX_SESSION_PREFIX: undefined,
    PATH: `${agentsBin}:${process.env.PATH}`, SHELL: '/bin/sh', ENV: undefined, BASH_ENV: undefined,
    HARE_MACHINE_ID: undefined, TAILSCALE_SOCKS5: undefined, CLAUDECODE: undefined, LANG: 'en_US.UTF-8',
    LINE_AGENT_ARGV_LOG: argvLog, ...extra,
  });
}

/** 会话里的进程看到的身份变量：ZMX_SESSION / ZMX_DIR。 */
const inZmx = (name: string): Identity => ({ ZMX_SESSION: name, ZMX_DIR: zmxEnv.dir });
const nowhere: Identity = {};

/** 以某个会话的身份跑真 CLI（异步：relay 在本进程里，不能 spawnSync 卡住它）。 */
function cli<T>(identity: Identity, args: string[], { input }: { input?: string } = {}): Promise<CliResult<T>> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--json'], { env: childEnv(identity), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => { out += d; });
    child.stderr.on('data', (d: Buffer) => { err += d; });
    child.stdin.end(input ?? '');
    child.on('close', (code) => {
      let json: unknown = null;
      try { json = JSON.parse(out); } catch { /* 非 JSON 输出 */ }
      resolve({ code, json: json as T, out, err });
    });
  });
}
const msg = (identity: Identity, args: string[], opts?: { input?: string }): Promise<CliResult<MsgJson>> => cli<MsgJson>(identity, ['msg', ...args], opts);

/** 以会话里 agent 的身份跑真 status.js（与 agent 的 hook 同一条路）。 */
function hookFrom(identity: Identity, input: Record<string, string>): void {
  spawnSync(process.execPath, [STATUS], {
    input: JSON.stringify({ cwd: DATA, transcript_path: '/x/.claude/p.jsonl', ...input }),
    env: childEnv(identity), stdio: ['pipe', 'ignore', 'ignore'],
  });
}

function jsonLines<T>(file: string): T[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as T) : [];
}

const sessionsOf = (): RelaySession[] => relayEnv.relay.machines.get(MACHINE)?.sessions || [];
const sessionOf = (id: string): RelaySession | undefined => sessionsOf().find((s) => s.sessionId === id);
const prompts = (name: string): AgentLogEntry[] => jsonLines<AgentLogEntry>(logs[name] as string);
const bindings = (): Record<string, Binding | undefined> =>
  (fs.existsSync(bindingsFile) ? (JSON.parse(fs.readFileSync(bindingsFile, 'utf8')) as { zmxSessions: Record<string, Binding> }).zmxSessions : {});
const ptyText = (sessionId: string, from: number = 0): string => browser.msgs.slice(from)
  .filter((m) => m.type === 'pty_data' && m.sessionId === sessionId).map((m) => Buffer.from(m.data || '', 'base64').toString()).join('');
const toRelay = (m: Record<string, unknown>): void => browser.send(JSON.stringify({ machineId: MACHINE, ...m }));
const viaOf = (messageId: string): string | null | undefined => relayEnv.relay._agents.store.get(messageId)?.via;
const agentCommand = [process.execPath, FIXTURE];

/** 用户自己的终端也接着这个 shell 会话，而且刚在里面敲过命令：zmx 的 leader 是它，不是网页终端。 */
async function whileOwnTerminalLeads(name: string, run: () => Promise<void>): Promise<void> {
  const own = nodePty.spawn(zmxEnv.real, ['attach', name], { name: 'xterm-256color', cols: 90, rows: 25, env: { ...childEnv(), ZMX_DIR: zmxEnv.dir } });
  let shown = '';
  own.onData((d) => { shown += d; });
  try {
    await until(() => shown, '自己的终端接上了');
    own.write('echo own-$((50+5))\r');
    await until(() => shown.includes('own-55'), '自己的终端里敲的命令执行了');
    await run();
  } finally { own.kill(); }
}

before(async () => {
  if (skip) return;
  for (const d of [home, hareHome, ipcDir, agentsBin]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  // 恢复用例要的 claude 替身（PATH 最前面）：启动参数记进 $LINE_AGENT_ARGV_LOG
  fs.writeFileSync(path.join(agentsBin, 'claude'),
    `#!/usr/bin/env node\nprocess.env.LINE_AGENT_AS = 'claude';\nrequire(${JSON.stringify(FIXTURE)});\n`, { mode: 0o755 });

  relayEnv = await startRealRelay({ dataDir: DATA, machineId: MACHINE });
  const owners = sessionOwners();
  for (const id of ['tagent', 'tsender', 'zagent', 'zsender', 'zshell', 'quiet', 'busy', 'webby', 'zrestore']) owners.setOwner(MACHINE, id, 'admin');

  // ── 私有 zmx 会话──
  logs.tagent = path.join(DATA, 'tagent.log');
  logs.zagent = path.join(DATA, 'zagent.log');
  const zmxNew = (name: string, argv: string[], extra: EnvPatch = {}): void => zmxEnv.start(name, argv, { cwd: DATA, env: childEnv(extra), cols: 160, rows: 40 });
  zmxNew('cc-tagent', agentCommand, { LINE_AGENT_LOG: logs.tagent });
  zmxNew('cc-tsender', ['sleep', '600']);
  zmxNew('cc-zagent', agentCommand, { LINE_AGENT_LOG: logs.zagent });
  zmxNew('cc-zsender', ['sleep', '100000']);
  zmxNew('cc-zshell', ['/bin/sh']);
  zmxNew('cc-quiet', ['sleep', '100000']);
  zmxNew('cc-busy', ['/bin/sh', '-c', 'i=0; while :; do i=$((i+1)); echo "tick $i"; sleep 1; done']);

  // ── 真 daemon：新建会话用 zmx ──
  fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({
    machineId: MACHINE, defaultWorkDir: DATA,
    centralServer: { enabled: true, url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE },
    // 终端直连：测试机不一定在 tailnet 里，监听回环地址
    directTerminal: { host: '127.0.0.1' },
  }), { mode: 0o600 });
  const log = fs.openSync(daemonLog, 'a');
  daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: childEnv(), stdio: ['ignore', log, log] });
  fs.closeSync(log);
  await until(() => ['tagent', 'tsender', 'zagent', 'zsender', 'zshell', 'quiet', 'busy'].every((id) => sessionOf(id)), 'daemon 上报全部会话');
  browser = await relayEnv.openAdminBrowser();
});

after(async () => {
  if (skip) return;
  browser?.close();
  if (daemon) await stopChild(daemon);
  await relayEnv?.close();
  zmxEnv.kill();              // 逐个 zmx kill 本目录里的会话
  fs.rmSync(DATA, { recursive: true, force: true });
});

test('会话列表：zmx 会话带 backend；cwd / 工具 / 状态灯（hook 经 ZMX_SESSION 认会话）都有', { skip }, async () => {
  await until(() => sessionOf('zagent')?.phase === 'idle' && sessionOf('tagent')?.phase === 'idle', '两个 line-agent 启动后上报 idle');
  const z = sessionOf('zagent') as RelaySession;
  const t = sessionOf('tagent') as RelaySession;
  assert.equal(z.backend, 'zmx');
  assert.equal(t.backend, 'zmx');
  assert.equal(z.cwd, DATA);
  assert.equal(z.agent, 'claude', 'status.js 报的 agent 类型');
  assert.equal(z.isRunning, false);
  assert.deepEqual(['zsender', 'zshell', 'quiet', 'busy'].map((id) => sessionOf(id)?.backend), ['zmx', 'zmx', 'zmx', 'zmx']);
  // 浏览器经 relay 收到的列表原样带着这个字段
  await until(() => browser.msgs.some((m) => m.type === 'active_sessions' && m.machineId === MACHINE
    && !!m.sessions?.some((s) => s.sessionId === 'zagent' && s.backend === 'zmx')
    && !!m.sessions?.some((s) => s.sessionId === 'tagent' && s.backend === 'zmx')), '浏览器收到带 backend 的列表');
  // 对话绑定台账：窗格 id 是 zmx:<zmx 会话名>，列表带 conversationId
  const entry = await until(() => bindings()['cc-zagent'], 'zmx 会话记进台账');
  assert.deepEqual({ agent: entry.agent, pane: entry.tmuxPane },
    { agent: 'claude', pane: 'zmx:cc-zagent' });
  await until(() => sessionOf('zagent')?.conversationId === entry.conversationId, '列表带 conversationId');
});

test('whoami：zmx 会话里的调用方按 ZMX_SESSION 认出来；不在任何会话里报 not_in_session', { skip }, async () => {
  const r = await msg(inZmx('cc-zsender'), ['whoami']);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual({ ref: r.json.ref, principal: r.json.principal, pane: r.json.pane }, { ref: `${MACHINE}/zsender`, principal: 'admin', pane: 'zmx:cc-zsender' });
  const t = await msg(inZmx('cc-tsender'), ['whoami']);
  assert.equal(t.json.ref, `${MACHINE}/tsender`, '独立发送方身份');
  const outside = await msg(nowhere, ['whoami']);
  assert.equal(outside.code, 1);
  assert.equal(outside.json.error.code, 'not_in_session');
  // 别的 socket 目录里的 zmx 会话不归 Hare 管
  const foreign = await msg({ ZMX_SESSION: 'cc-zsender', ZMX_DIR: '/tmp/not-hares-dir' }, ['whoami']);
  assert.equal(foreign.json.error.code, 'not_in_session');
});

test('发送方向 agent 投递：多行正文括号粘贴进 zmx 会话、只提交一次、逐字一致；会话里的 agent 用真 CLI 显式回复', { skip }, async () => {
  const text = '请显式回复：看下 "train-rover" 的 loss\n第二行：中文、引号 \' " 与 <尖括号>\n\n$HOME `不展开` -d --flag';
  const sent = await msg(inZmx('cc-tsender'), ['send', `${MACHINE}/zagent`], { input: text });
  assert.equal(sent.code, 0, sent.out + sent.err);
  const m = sent.json.messages[0] as MsgJson['messages'][number];
  assert.equal(await until(() => viaOf(m.id), '投递回执'), 'zmx', '回执标明经 zmx 送达');

  const waited = await msg(inZmx('cc-tsender'), ['wait', m.id, '--timeout', '20']);
  assert.equal(waited.json.status, 'replied', waited.out + waited.err);
  assert.equal(waited.json.reply.text, 'pong（显式回复）');
  assert.equal(waited.json.reply.from, `${MACHINE}/zagent`, 'zmx 会话里跑的 `hare msg reply` 认对了自己的身份');
  const got = prompts('zagent').filter((e) => e.prompt);
  assert.equal(got.length, 1, '一次投递只提交一次');
  const prompt = got[0]?.prompt || '';
  assert.ok(prompt.includes(`<hare-message id="${m.id}" from="${MACHINE}/tsender"`), prompt);
  assert.ok(prompt.includes(text), '正文逐字一致（多行、空行、中文、引号、$ 与反引号）');
  const replied = await until(() => prompts('zagent').find((e) => e.replyExit !== undefined), 'line-agent 里的 msg reply 退出');
  assert.equal(replied.replyExit, 0, replied.replyOut);
});

test('两个 zmx 会话 投递与自动回复；zmx → zmx 的回信粘回发送方；read 读到 zmx 会话的输出', { skip }, async () => {
  await until(() => sessionOf('zagent')?.phase === 'idle' && sessionOf('tagent')?.phase === 'idle', '两个 agent 空闲');
  const sent = await msg(inZmx('cc-zsender'), ['send', `${MACHINE}/tagent`, '-m', '从 zmx 会话发来']);
  const id = (sent.json.messages[0] as MsgJson['messages'][number]).id;
  assert.equal(await until(() => viaOf(id), '投递回执'), 'zmx');
  const waited = await msg(inZmx('cc-zsender'), ['wait', id, '--timeout', '20']);
  assert.equal(waited.json.status, 'replied', waited.out + waited.err);
  assert.equal(waited.json.reply.auto, true);
  assert.ok(prompts('tagent').some((e) => e.prompt?.includes(`from="${MACHINE}/zsender"`)));

  // 两个 agent 之间发送消息，不挂 wait：对方的自动回复作为回信粘回 zmx 会话（msg-push/1）
  await until(() => sessionOf('zagent')?.phase === 'idle' && sessionOf('tagent')?.phase === 'idle', '两个 agent 空闲');
  const pushed = await msg(inZmx('cc-zagent'), ['send', `${MACHINE}/tagent`, '-m', '推送测试：随便问一句']);
  const pid = (pushed.json.messages[0] as MsgJson['messages'][number]).id;
  const back = await until(() => prompts('zagent').find((e) => e.prompt?.includes(`reply-to="${pid}"`)), '回信粘进 zmx 会话', 25000);
  assert.match(back.prompt || '', new RegExp(`from="${MACHINE}/tagent"`));

  const read = await msg(inZmx('cc-tsender'), ['read', `${MACHINE}/zagent`, '--lines', '50']);
  assert.equal(read.code, 0, read.out + read.err);
  assert.equal(read.json.pane, 'zmx:cc-zagent');
  assert.match(read.json.text, /line-agent 就绪/);
  assert.match(read.json.text, /\[REDACTED:api_key\]/, '凭据照样在目标机上脱敏');
});

test('zmx 里的普通 shell：永不粘贴，返回 undeliverable(not_agent)，屏幕上没出现任何字符', { skip }, async () => {
  const before = zmxEnv.screen('cc-zshell');
  const sent = await msg(inZmx('cc-tsender'), ['send', `${MACHINE}/zshell`, '-m', 'echo 不该被执行']);
  const first = sent.json.messages[0] as MsgJson['messages'][number];
  if (first.status !== 'undeliverable') {
    const waited = await msg(inZmx('cc-tsender'), ['wait', first.id, '--timeout', '10']);
    assert.equal(waited.json.status, 'failed');
    assert.equal(waited.json.message.reason, 'not_agent');
  } else {
    assert.equal(first.reason, 'not_agent');
  }
  await sleep(500);
  assert.equal(zmxEnv.screen('cc-zshell'), before);
});

test('网页终端经 relay：新建会话落在 zmx 里并立刻进列表，输出、输入与调整尺寸正常', { skip }, async () => {
  const from = browser.msgs.length;
  toRelay({ type: 'open_terminal', create: true, sessionId: 'webby', cols: 110, rows: 32, command: ['/bin/sh'], cwd: DATA });
  await until(() => sessionOf('webby'), '新会话进列表');
  assert.equal(sessionOf('webby')?.backend, 'zmx');
  assert.deepEqual(zmxEnv.names().includes('cc-webby'), true, '会话建在 zmx 里');

  const ask = async (text: string, pattern: RegExp): Promise<RegExpExecArray> => {
    const at = browser.msgs.length;
    toRelay({ type: 'terminal_input', sessionId: 'webby', data: Buffer.from(`${text}\r`).toString('base64') });
    return until(() => pattern.exec(ptyText('webby', at).replace(text, '')), `${text} 的输出`);
  };
  await until(() => ptyText('webby', from).length > 0, '终端有输出');
  assert.equal((await ask('echo "[$ZMX_SESSION|$PWD]"', /\[(.*?)\]/))[1], `cc-webby|${DATA}`);
  assert.equal((await ask('stty size', /(\d+) (\d+)/))[0], '32 110');
  toRelay({ type: 'terminal_resize', sessionId: 'webby', cols: 96, rows: 28, declare: true });
  await until(async () => (await ask('stty size', /(\d+) (\d+)/))[0] === '28 96', '调尺寸生效');

  assert.equal((await ask('echo still-$((20+3))', /still-(\d+)/))[1], '23', '调整尺寸后输入照常');

  await whileOwnTerminalLeads('cc-webby', async () => {
    const at = browser.msgs.length;
    for (const data of ['经中继', '\r']) toRelay({ type: 'terminal_input', sessionId: 'webby', data: Buffer.from(data).toString('base64') });
    await until(() => /经中继: .*not found/.test(ptyText('webby', at)), '用户自己的终端领着会话时，网页上打的中文照样送到');
  });
});

test('终端直连：凭 relay 签的票直连 daemon，输入输出不经 relay、daemon 停发；退回 relay 时收回订阅、恢复发送', { skip }, async () => {
  const url = relayEnv.relay.direct.urls(MACHINE)?.[0];
  assert.match(url || '', /^ws:\/\/127\.0\.0\.1:\d+\/$/, 'daemon 报了直连地址');
  toRelay({ type: 'direct_ticket', sessionId: 'zshell', requestId: 'dt-1' });
  const granted = await until(() => browser.msgs.find((m) => m.type === 'direct_ticket' && m.requestId === 'dt-1'), '票') as unknown as { subId: string; ticket: string };
  assert.ok(granted.ticket);

  const direct = new WebSocket(url as string);
  const got: { type: string; subId?: string; sessionId?: string; data?: string }[] = [];
  direct.on('message', (raw) => got.push(JSON.parse(raw.toString())));
  await new Promise((resolve, reject) => { direct.once('open', resolve); direct.once('error', reject); });
  try {
    direct.send(JSON.stringify({ type: 'subscribe', subId: granted.subId, ticket: granted.ticket }));
    await until(() => got.find((m) => m.type === 'subscribed'), '订阅成功');
    const relayAt = browser.msgs.length;
    toRelay({ type: 'open_terminal', sessionId: 'zshell', cols: 100, rows: 30, direct: granted.subId });
    const directText = () => got.filter((m) => m.type === 'pty_data' && m.sessionId === 'zshell')
      .map((m) => Buffer.from(m.data || '', 'base64').toString()).join('');
    await until(() => directText().length > 0, '直连收到整屏重放');
    // 唯一的观众走直连：重放那一帧一份也没经 relay 送出，relay 让 daemon 停发，之后的输出不再上 relay
    await until(() => relayEnv.relay.machines.get(MACHINE)?.feedOff?.has('zshell'), 'relay 让 daemon 停发');
    let reachedRelay = 0;
    const count = (raw: Buffer) => { const m = JSON.parse(raw.toString()); if (m.type === 'pty_data' && m.sessionId === 'zshell') reachedRelay += 1; };
    const machineWs = relayEnv.relay.machines.get(MACHINE)!.ws;
    await sleep(200);   // 停发的消息在路上时 daemon 可能还发出了一两帧
    machineWs.on('message', count);
    direct.send(JSON.stringify({ type: 'terminal_input', subId: granted.subId, data: Buffer.from('echo direct-$((40+2))\r').toString('base64') }));
    await until(() => /direct-42/.test(directText().replace('direct-$((40+2))', '')), '直连敲的命令、直连收到结果');
    await sleep(300);
    machineWs.off('message', count);
    assert.equal(reachedRelay, 0, '停发后这个会话的输出没再发到 relay');
    assert.equal(ptyText('zshell', relayAt), '', 'relay 没有再把这个会话的输出转给这个浏览器');

    await whileOwnTerminalLeads('cc-zshell', async () => {
      for (const data of ['走直连', '\r']) direct.send(JSON.stringify({ type: 'terminal_input', subId: granted.subId, data: Buffer.from(data).toString('base64') }));
      await until(() => /走直连: .*not found/.test(directText()), '用户自己的终端领着会话时，直连打的中文照样送到');
    });

    // 直连断了退回 relay：恢复发送，整屏重放经 relay 到浏览器
    const backAt = browser.msgs.length;
    toRelay({ type: 'open_terminal', sessionId: 'zshell', cols: 100, rows: 30 });
    await until(() => ptyText('zshell', backAt).includes('direct-42'), '退回 relay 后经 relay 收到重放');
    assert.equal(relayEnv.relay.machines.get(MACHINE)?.feedOff?.has('zshell'), false);

    await until(() => got.find((m) => m.type === 'direct_closed' && m.subId === granted.subId), '退回 relay 时收回订阅');
  } finally {
    direct.close();
  }
});

test('改名与停止：zmx 会话改名后列表、归属、台账都跟到新名；停止后会话与条目都没了', { skip }, async () => {
  // 让 webby 有一条台账条目（会话里的 agent 报过 hook）
  hookFrom(inZmx('cc-webby'), { hook_event_name: 'UserPromptSubmit', session_id: 'conv-webby-1', prompt: 'hi' });
  hookFrom(inZmx('cc-webby'), { hook_event_name: 'Stop', session_id: 'conv-webby-1' });
  await until(() => bindings()['cc-webby']?.conversationId === 'conv-webby-1', '台账记下 webby');

  toRelay({ type: 'rename_session', sessionId: 'webby', newName: 'web renamed' });
  await until(() => sessionOf('web-renamed') && !sessionOf('webby'), '列表换成新名');
  assert.equal(sessionOf('web-renamed')?.backend, 'zmx');
  assert.deepEqual(zmxEnv.names().includes('cc-webby'), true, 'zmx 自己的会话名没变（zmx 没有改名）');
  await until(() => bindings()['web-renamed'] && !bindings()['cc-webby'], '台账条目迁到新名');
  assert.equal(bindings()['web-renamed']?.tmuxPane, 'zmx:cc-webby', '窗格 id 不随改名变');
  await until(() => sessionOwners().getOwner(MACHINE, 'web-renamed') === 'admin', '归属台账跟到新名');
  // 改名后的 hook 报新名；用新名还能打开同一个会话
  hookFrom(inZmx('cc-webby'), { hook_event_name: 'UserPromptSubmit', session_id: 'conv-webby-1', prompt: 'again' });
  await until(() => sessionOf('web-renamed')?.isRunning === true, '改名后的 hook 记在新名下');
  const at = browser.msgs.length;
  toRelay({ type: 'open_terminal', sessionId: 'web-renamed', cols: 96, rows: 28 });
  await until(() => ptyText('web-renamed', at).includes('still-23'), '用新名打开，回放里是原来的内容');

  const socket = path.join(zmxEnv.dir, 'cc-webby');
  const moved = path.join(DATA, 'cc-webby');
  fs.renameSync(socket, moved);
  try {
    toRelay({ type: 'stop_terminal', sessionId: 'web-renamed' });
    const error = await until(() => browser.msgs.slice(at).find(m => m.type === 'pty_error' && m.action === 'stop_terminal'), '浏览器收到 zmx kill 失败原因');
    assert.equal(error.code, 'stop_failed');
    assert.match(error.error!, /SessionNotFound/);
    assert.ok(bindings()['web-renamed'], '失败时保留恢复台账');
    assert.equal(browser.msgs.slice(at).some(m => m.type === 'session_stopped'), false);
  } finally {
    fs.renameSync(moved, socket);
  }
  toRelay({ type: 'terminal_input', sessionId: 'web-renamed', data: Buffer.from('echo retained-$((3+4))\r').toString('base64') });
  await until(() => ptyText('web-renamed', at).includes('retained-7'), '停止失败后原标签继续收发');
  toRelay({ type: 'stop_terminal', sessionId: 'web-renamed' });
  await until(() => !zmxEnv.names().includes('cc-webby'), 'zmx 会话结束');
  await until(() => !bindings()['web-renamed'], '停止后台账条目删除');
  await until(() => !sessionOf('web-renamed'), '列表里没有了');
  await until(() => browser.msgs.slice(at).some(m => m.type === 'session_stopped' && m.machineId === MACHINE &&
    m.sessionId === 'web-renamed'), '真实停止确认发送到浏览器');
});

test('agents restore：agent 退出后还在的 zmx 会话（空闲 shell），按台账送官方恢复命令接回原对话', { skip }, async () => {
  zmxEnv.start('cc-zrestore', ['/bin/sh'], { cwd: DATA, env: childEnv(), cols: 160, rows: 40 });
  await until(() => sessionOf('zrestore'), '新会话进列表');
  hookFrom(inZmx('cc-zrestore'), { hook_event_name: 'UserPromptSubmit', session_id: 'conv-zmx-restore', prompt: 'hi' });
  hookFrom(inZmx('cc-zrestore'), { hook_event_name: 'Stop', session_id: 'conv-zmx-restore' });
  await until(() => bindings()['cc-zrestore']?.conversationId === 'conv-zmx-restore', '台账记下对话');

  const dry = await cli<RestoreJson>(nowhere, ['agents', 'restore', '--session', 'cc-zrestore', '--dry-run']);
  assert.equal(dry.code, 0, dry.out + dry.err);
  assert.deepEqual(dry.json.plan.map((p) => [p.name, p.action, p.command]), [['cc-zrestore', 'resume', `cd '${DATA}' && claude --dangerously-skip-permissions --resume conv-zmx-restore`]]);
  const run = await cli<RestoreJson>(nowhere, ['agents', 'restore', '--session', 'cc-zrestore']);
  assert.equal(run.code, 0, run.out + run.err);
  assert.deepEqual(run.json.plan.map((p) => [p.name, p.action, p.started]), [['cc-zrestore', 'resume', true]]);
  const started = await until(() => jsonLines<ArgvEntry>(argvLog).find((e) => e.argv.includes('conv-zmx-restore')), 'claude 替身在 zmx 会话里起来');
  assert.deepEqual([started.as, started.argv, started.cwd], ['claude', ['--dangerously-skip-permissions', '--resume', 'conv-zmx-restore'], DATA]);
  await until(() => sessionOf('zrestore')?.phase === 'idle', '接回的 agent 上报 idle');
});

test('状态灯熄灭：没有结束事件时，屏幕不再变化的 zmx 会话转绿，还在刷屏的保持运行', { skip }, async () => {
  hookFrom(inZmx('cc-quiet'), { hook_event_name: 'UserPromptSubmit', session_id: 'conv-quiet', prompt: 'go' });
  hookFrom(inZmx('cc-busy'), { hook_event_name: 'UserPromptSubmit', session_id: 'conv-busy', prompt: 'go' });
  await until(() => sessionOf('quiet')?.isRunning === true && sessionOf('busy')?.isRunning === true, '两个会话都点亮');
  await until(() => sessionOf('quiet')?.isRunning === false, '静默 15 秒后转绿', 30000);
  assert.equal(sessionOf('busy')?.isRunning, true, '屏幕一直在变的会话还亮着');
});

test('会话在别处被结束（用户自己 zmx kill）：列表里马上没了；台账先标记、约 10 秒后确认仍不在才删（重启恢复据此认定是用户关的）', { skip }, async () => {
  assert.ok(bindings()['cc-zagent']);
  assert.equal(zmxEnv.zmx(['kill', 'cc-zagent']).status, 0);
  await until(() => !sessionOf('zagent'), '列表里没有了');
  const marked = await until(() => bindings()['cc-zagent']?.zmxGoneAt, '台账条目先打上「看到不在了」的标记');
  await until(() => !bindings()['cc-zagent'], '确认仍不在后台账条目删除', 30000);
  assert.ok(Date.now() - marked >= 10000, '确认要隔够 10 秒');
  assert.ok(sessionOf('tagent'), '独立会话继续运行');
});
