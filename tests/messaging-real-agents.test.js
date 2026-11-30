// tests/messaging-real-agents.test.js
// 会话间消息第二层：真实的 Claude Code / Codex / OpenCode（docs/session-messaging.md 7.3 节）。
// 会花真钱、要登录凭据，默认跳过：`HARE_REAL_AGENT_E2E=1 env -u TMUX node --test tests/messaging-real-agents.test.js`
// 只测其中几家：`HARE_REAL_AGENTS=claude,opencode`（默认三家都测，没装 / 没凭据的那家跳过并写明原因）。
//
// 全是真组件：进程内真 relay、真 daemon 子进程、私有 tmux（-S 独立 socket，tests/helpers/isolated-tmux.js）、
// 真 agent TUI（凭据只读、配置全在临时 HOME，见 tests/helpers/real-agents.js）。每个 agent 只做极小的任务（「只回复 pongN」）。
// 驱动规则：只在认出界面时发键（信任文件夹框、权限确认框、/mcp 面板），认不出就带着抓屏失败，绝不盲发。
//
// 会话：cc-snd（sleep，命令行发送方的身份）、cc-cla（claude --dangerously-skip-permissions）、
//       cc-clp（claude --permission-mode default，测等权限确认）、cc-cdx（codex 全权限）、cc-ocd（opencode）
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { createIsolatedTmux } = require('./helpers/isolated-tmux');
const { stageAgentHome, submittedPrompts, codexThrottled } = require('./helpers/real-agents');

const ENABLED = process.env.HARE_REAL_AGENT_E2E === '1';
const WANT = (process.env.HARE_REAL_AGENTS || 'claude,codex,opencode').split(',').map((s) => s.trim()).filter(Boolean);
const tmuxEnv = ENABLED ? createIsolatedTmux('vrat-') : null;
const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const MACHINE = 'real-a';
const REPLY_TIMEOUT_S = 120;

let stage, relay, server, daemon, data;
const events = [];      // relay 推给浏览器的每一次消息状态变化（含 removed：被发送方取走后删除）
const panes = {};
const agentPids = [];   // 窗格里 agent 的 PID（启动器一路 exec，pane_pid 就是 agent 本身）

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what, ms = 30_000, onTimeout = () => '') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await pred();
    if (v) return v;
    await sleep(250);
  }
  throw new Error(`超时：${what}\n${onTimeout()}`);
}

const screen = (name) => tmuxEnv.tmux(['capture-pane', '-p', '-J', '-t', `=${name}:`, '-S', '-80']).stdout;
const STARTED = Date.now();
/** 失败时附带的现场：抓屏，再加上 Codex 后端有没有在限流（限流时 TUI 只显示 Working，等不来回答）。 */
const diag = (name) => [screen(name), has('codex') ? codexThrottled(stage.home, STARTED) : null].filter(Boolean).join('\n');
const keys = (name, ...k) => tmuxEnv.tmux(['send-keys', '-t', `=${name}:`, ...k]);
const sessionsOf = () => relay.machines.get(MACHINE)?.sessions || [];
const phaseOf = (id) => sessionsOf().find((s) => s.sessionId === id)?.phase;
const statusesOf = (id) => events.filter((e) => e.id === id && !e.removed).map((e) => e.status);
const has = (agent) => stage?.available[agent] === true;
// skip 在登记用例时就要定下来，那时还没搭环境；各家有没有凭据要到 before() 之后才知道，所以分两步：
//   GATE：整个文件跑不跑（没开开关 / 没 tmux）；用例里再调 missing(t, …) 跳过缺凭据的那家，并写明原因。
const GATE = !ENABLED ? '设 HARE_REAL_AGENT_E2E=1 才跑（真 agent、要凭据、花钱）' : (tmuxEnv ? false : '本机没有 tmux');
function missing(t, ...agents) {
  const lacking = agents.filter((a) => !has(a));
  if (!lacking.length) return false;
  t.skip(lacking.map((a) => `${a}: ${stage?.available[a] || '没选（HARE_REAL_AGENTS）'}`).join('；'));
  return true;
}

/** 以 cc-snd 窗格的身份跑真 CLI（异步：relay 就在本进程里）。 */
function msg(args, { input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'msg', ...args, '--json'], {
      env: { ...stage.env, TMUX: tmuxEnv.tmuxEnvValue(), TMUX_PANE: panes['cc-snd'] }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.stdin.end(input ?? '');
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out); } catch { /* 非 JSON */ }
      resolve({ code, json, out });
    });
  });
}
async function send(target, text) {
  const r = await msg(['send', `${MACHINE}/${target}`], { input: text });
  assert.equal(r.code, 0, r.out);
  return r.json.messages[0].id;
}
const waitReply = (id) => msg(['wait', id, '--timeout', String(REPLY_TIMEOUT_S)]);

/**
 * 起一个真 agent，按界面驱动到「做完首轮、hook 报 idle」。首轮 prompt 走命令行参数（不往 TUI 里打字）；
 * 一个新开的 agent 在做完第一轮之前没有任何 hook 记录（phase unknown），消息会排队到它第一次 Stop。
 */
async function boot(name, argv) {
  const sid = name.slice(3);
  const cwd = path.join(stage.home, `work-${sid}`);
  fs.mkdirSync(cwd, { recursive: true });
  const r = tmuxEnv.tmux(['new-session', '-d', '-s', name, '-x', '160', '-y', '45', '-c', cwd,
    [stage.launcher, ...argv].map((a) => JSON.stringify(a)).join(' ')]);
  assert.equal(r.status, 0, r.stderr);
  panes[name] = tmuxEnv.paneOf(name);
  agentPids.push(Number(tmuxEnv.tmux(['display-message', '-p', '-t', panes[name], '#{pane_pid}']).stdout.trim()));
  await until(async () => {
    if (phaseOf(sid) === 'idle') return true;
    const s = screen(name);
    if (/update available|new version available/i.test(s)) throw new Error(`${name} 弹了更新提示，中止：\n${s}`);
    if (/Hooks need review/.test(s)) throw new Error(`${name}：Codex 不认临时 HOME 里装的 hook 信任：\n${s}`);
    if (/Yes, I trust this folder/.test(s)) {           // Claude「信任此文件夹」：默认项是「No, exit」，先移到 Yes 再回车
      if (/❯\s*Yes, I trust this folder/.test(s)) keys(name, 'Enter');
      else if (/❯\s*No, exit/.test(s)) keys(name, 'Down');
      await sleep(800);
    }
    return false;
  }, `${name} 做完首轮并报 idle`, 180_000, () => diag(name));
}

/** 往 agent 的输入框里打一句（扮演用户），打完确认字在框里再回车。 */
async function typePrompt(name, text) {
  await until(() => phaseOf(name.slice(3)) === 'idle', `${name} 空闲`, 60_000, () => diag(name));
  keys(name, '-l', text);
  await until(() => diag(name).replace(/\s+/g, '').includes(text.slice(0, 12).replace(/\s+/g, '')), `${name} 输入框里出现打的字`, 10_000, () => diag(name));
  keys(name, 'Enter');
}

/** 看某个面板（/mcp）：输入命令、等到预期文字、Esc 关掉。 */
async function slashPanel(name, command, expect, closeHint) {
  await until(() => phaseOf(name.slice(3)) === 'idle', `${name} 空闲`, 60_000, () => diag(name));
  keys(name, '-l', command);
  await until(() => diag(name).includes(command), `${name} 输入了 ${command}`, 10_000, () => diag(name));
  await sleep(500);
  keys(name, 'Enter');
  const s = await until(() => (expect.test(screen(name)) ? screen(name) : null), `${name} ${command} 显示 ${expect}`, 20_000, () => diag(name));
  if (closeHint && screen(name).includes(closeHint)) keys(name, 'Escape');
  return s;
}

before(async () => {
  if (!ENABLED || !tmuxEnv) return;
  stage = stageAgentHome({ want: WANT, shimDir: tmuxEnv.shimDir });
  data = path.join(stage.root, 'relay');
  fs.mkdirSync(data);
  process.env.DB_PATH = path.join(data, 'users.db');
  process.env.JWT_SECRET = 'real-agent-e2e';

  const auth = require('../packages/server/auth.js');
  const owners = require('../packages/server/session-owners.js');
  const pins = require('../packages/server/session-pins.js');
  const machineTokens = require('../packages/server/machine-tokens.js');
  const { app } = require('../packages/server/index.js');
  const { RelayServer } = require('../packages/server/relay.js');
  await auth.createUser('alice', 'alice-pass');
  await owners.init();
  await machineTokens.init();
  await pins.init();
  const { machineToken } = machineTokens.redeemInvite(machineTokens.createInvite({ machineId: MACHINE }).code);
  for (const id of ['snd', 'cla', 'clp', 'cdx', 'ocd']) owners.setOwner(MACHINE, id, 'alice');
  server = http.createServer(app);
  relay = new RelayServer();
  global.relayServer = relay;
  relay.attachToHttpServer(server);
  const push = relay._broadcast.bind(relay);
  relay._broadcast = (m, ...rest) => {
    if (m?.type === 'session_message') {
      const x = m.message;
      events.push({ id: x.id, from: x.from.sessionId, to: x.to.sessionId, status: x.status, reason: x.reason, auto: x.auto, text: x.text, replyTo: x.replyTo, removed: !!m.removed, at: Date.now() });
    }
    return push(m, ...rest);
  };
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  fs.mkdirSync(stage.hareHome, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(stage.hareHome, 'config.json'), JSON.stringify({
    machineId: MACHINE, centralServer: { enabled: true, url: `ws://127.0.0.1:${port}/ws`, machineToken, machineId: MACHINE },
    // 这条测的是 tmux 机器：默认后端已是 zmx（docs/terminal-backends.md），显式选 tmux
    terminal: { backend: 'tmux' },
  }), { mode: 0o600 });
  const log = fs.openSync(path.join(stage.root, 'daemon.log'), 'a');
  daemon = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: stage.env, stdio: ['ignore', log, log] });
  fs.closeSync(log);
  await until(() => relay.machines.get(MACHINE)?.capabilities?.includes('messaging/1'), 'daemon 连上 relay');

  tmuxEnv.tmux(['new-session', '-d', '-s', 'cc-snd', '-x', '120', '-y', '30', 'sleep 100000']);
  panes['cc-snd'] = tmuxEnv.paneOf('cc-snd');
  const first = '只回复 OK 两个字母，不要用任何工具';
  const boots = [];
  if (has('claude')) {
    boots.push(boot('cc-cla', ['claude-run', '--dangerously-skip-permissions', first]));
    boots.push(boot('cc-clp', ['claude-run', '--permission-mode', 'default', first]));
  }
  if (has('codex')) boots.push(boot('cc-cdx', ['codex', '-c', 'check_for_update_on_startup=false', '-s', 'danger-full-access', '-a', 'never', first]));
  if (has('opencode')) boots.push(boot('cc-ocd', ['opencode', '--prompt', first]));
  await Promise.all(boots);
});

after(async () => {
  if (!stage) return;
  if (daemon && daemon.exitCode === null) {
    daemon.kill('SIGTERM');     // 按 PID 结束自己起的 daemon
    await Promise.race([new Promise((r) => daemon.once('exit', r)), sleep(5000)]);
  }
  relay?._agents.stop();
  for (const m of relay ? relay.machines.values() : []) m.ws.terminate();
  await new Promise((r) => (server ? server.close(r) : r()));
  tmuxEnv.kill();               // 只是 -S 指定的私有 server：里面的 agent 随之退出
  // agent 收到 SIGHUP 后还会往临时 HOME 写退出日志（Claude 的 mcp-logs）：等它们都退出再删目录，否则删完又长出来
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  await until(() => !agentPids.some(alive), 'agent 进程全部退出', 15_000).catch((e) => console.error(e.message, agentPids.filter(alive)));
  const changed = stage.changedOriginals();
  if (process.env.HARE_REAL_AGENT_KEEP !== '1') stage.cleanup();
  assert.deepEqual(changed, [], '用户真实的凭据文件不能被改');
});

// ── 用例 ────────────────────────────────────────────────────────

test('MCP 注册：三家真 CLI 都认出 hare；Claude / Codex 的 /mcp 面板显示 7 个工具', { skip: GATE }, async (t) => {
  if (missing(t)) return;
  if (has('claude')) {
    const r = stage.run(['claude-run', 'mcp', 'list']);
    assert.match(r.stdout, /hare:.*Connected/, r.stdout + r.stderr);
    await slashPanel('cc-cla', '/mcp', /hare\s+7 tools/, 'Esc to close');
  }
  if (has('codex')) {
    assert.match(stage.run(['codex', 'mcp', 'list']).stdout, /hare\s.*enabled/);
    await slashPanel('cc-cdx', '/mcp', /hare: connected \(7 tools\)/);
  }
  if (has('opencode')) {
    const r = stage.run(['opencode', 'mcp', 'list']);
    assert.match(r.stdout + r.stderr, /hare.*connected/, r.stdout + r.stderr);
  }
});

const MULTILINE = (token, how) => `第一行：${how}，内容为 "${token}"（不加别的字，不要运行命令）\n第二行：中文、引号 ' " 与 <尖括号> 和 \`反引号\`、反斜杠 \\ 与 $HOME\n第三行：结束`;

for (const [sid, agent] of Object.entries({ cla: 'claude', cdx: 'codex', ocd: 'opencode' })) {
  // OpenCode 没有 Stop / last_assistant_message，第一期只能显式回复（投递正文里也是这么说的）
  const how = agent === 'opencode' ? '请调用 MCP 工具 hare_reply 显式回复本消息' : '只回复';
  const token = `pong-${sid}1`;

  test(`${agent} 作接收方：多行中文 / 引号括号粘贴 + 单独一次回车 → 只提交一次、逐字到达；回复回到发送方`, { skip: GATE }, async (t) => {
    if (missing(t, agent)) return;
    const text = MULTILINE(token, how);
    const id = await send(sid, text);
    const waited = await waitReply(id);
    assert.equal(waited.json?.status, 'replied', waited.out + diag(`cc-${sid}`));
    assert.equal(waited.json.reply.text.trim(), token);
    assert.equal(waited.json.reply.auto, agent !== 'opencode', '能自动回复的走自动回复，OpenCode 是显式回复');
    assert.deepEqual(statusesOf(id).slice(0, 3), ['queued', 'delivering', 'delivered']);
    const got = submittedPrompts(agent, stage.home, id);
    assert.equal(got.length, 1, `只提交一次：${JSON.stringify(got)}`);
    assert.ok(got[0].includes(text), `正文逐字一致：${got[0]}`);
    if (agent === 'opencode') assert.match(got[0], /不会自动回给对方.*请显式回复/, '对 OpenCode 不承诺自动回复');
    else assert.match(got[0], /本轮最后一段回答会自动回给对方/);
    // 输入框里没有残留：TUI 回到空的输入提示（只看最后几行，避免对上历史里的同样文字）
    assert.ok(!screen(`cc-${sid}`).split('\n').slice(-6).join('\n').includes('第三行'), screen(`cc-${sid}`));
  });

  test(`${agent} 正在跑时：新消息排队（target_running），本轮 Stop 后才投递，且只投一次`, { skip: GATE }, async (t) => {
    if (missing(t, agent)) return;
    const reply = agent === 'opencode' ? '然后调用 hare_reply 显式回复本消息，内容' : '然后只回复';
    const a = await send(sid, `先运行 shell 命令 \`for i in $(seq 1 15); do echo t$i; sleep 1; done\`（前台等它跑完，不要放后台），${reply} pong-${sid}A`);
    await until(() => phaseOf(sid) === 'running', `${sid} 进入 running`, 60_000, () => diag(`cc-${sid}`));
    await sleep(2000);
    const b = await send(sid, `${agent === 'opencode' ? '调用 hare_reply 显式回复本消息，内容' : '只回复'} pong-${sid}B，不要运行命令`);
    await until(() => events.some((e) => e.id === b && e.reason === 'target_running'), 'B 停在 queued(target_running)');
    const ra = await waitReply(a);
    assert.equal(ra.json?.status, 'replied', ra.out + diag(`cc-${sid}`));
    assert.match(ra.json.reply.text, new RegExp(`pong-${sid}A`));
    const rb = await waitReply(b);
    assert.equal(rb.json?.status, 'replied', rb.out + diag(`cc-${sid}`));
    assert.match(rb.json.reply.text, new RegExp(`pong-${sid}B`));
    // B 的 delivering 在 A 的最后一个事件（回复）之后
    const aDone = events.find((e) => e.id === a && e.status === 'replied').at;
    const bDelivering = events.find((e) => e.id === b && e.status === 'delivering').at;
    assert.ok(bDelivering >= aDone, `B 在 A 结束后才投递（${bDelivering - aDone}ms）`);
    assert.equal(submittedPrompts(agent, stage.home, b).length, 1);
  });
}

test('claude 停在权限确认框（waiting）：不投递、确认框没被答复；人放行后本轮结束才投递', { skip: GATE }, async (t) => {
  if (missing(t, 'claude')) return;
  const a = await send('clp', '用 Bash 工具运行 `touch perm-probe.txt`，然后只回复 done-P');
  await until(() => phaseOf('clp') === 'waiting', 'clp 进入 waiting（PermissionRequest）', 90_000, () => diag('cc-clp'));
  await until(() => /Do you want to proceed\?/.test(screen('cc-clp')), '确认框出现', 20_000, () => diag('cc-clp'));
  const dialog = screen('cc-clp');
  const b = await send('clp', '只回复 pong-W，不用工具');
  await until(() => events.some((e) => e.id === b && e.reason === 'target_waiting'), 'B 停在 queued(target_waiting)');
  await sleep(5000);
  assert.equal(screen('cc-clp'), dialog, '确认框原样还在，没被粘贴的字答掉');
  assert.ok(!fs.existsSync(path.join(stage.home, 'work-clp', 'perm-probe.txt')));
  assert.ok(!statusesOf(b).includes('delivering'));
  // 人来放行（认出「❯ 1. Yes」才按回车）
  assert.match(dialog, /❯ 1\. Yes/);
  keys('cc-clp', 'Enter');
  const ra = await waitReply(a);
  assert.match(ra.json?.reply?.text || '', /done-P/, ra.out);
  const rb = await waitReply(b);
  assert.match(rb.json?.reply?.text || '', /pong-W/, rb.out);
  assert.ok(fs.existsSync(path.join(stage.home, 'work-clp', 'perm-probe.txt')));
});

test('claude 窗格停在 copy-mode：投递前被退出，文字完整到达', { skip: GATE }, async (t) => {
  if (missing(t, 'claude')) return;
  tmuxEnv.tmux(['copy-mode', '-t', panes['cc-cla']]);
  tmuxEnv.tmux(['send-keys', '-t', panes['cc-cla'], '-X', 'history-top']);
  assert.equal(tmuxEnv.tmux(['display-message', '-p', '-t', panes['cc-cla'], '#{pane_in_mode}']).stdout.trim(), '1');
  const id = await send('cla', '只回复 pong-copy 这几个字母（这句话里有中文“引号”，回复里不要带），不用工具');
  const r = await waitReply(id);
  assert.match(r.json?.reply?.text || '', /pong-copy/, r.out);
  assert.equal(tmuxEnv.tmux(['display-message', '-p', '-t', panes['cc-cla'], '#{pane_in_mode}']).stdout.trim(), '0');
});

/** 让 sender（真 agent）用 MCP 的 hare_send + hare_wait 问 target，断言请求、回复、回复被 sender 取走三件事。 */
async function mcpRoundTrip(sender, target) {
  const since = Date.now();
  await typePrompt(`cc-${sender}`, `用 hare MCP 的 hare_send 给会话 ${MACHINE}/${target} 发消息：只回复 pong 加上 3+4 的结果连写，不要运行命令。`
    + '然后用 hare_wait 等它回复（timeout 50），最后只输出你拿到的回复原文。不要运行 shell 命令。');
  const req = await until(() => events.find((e) => e.at >= since && e.from === sender && e.to === target && !e.replyTo), `${sender} 经 MCP 发出消息`, 120_000, () => diag(`cc-${sender}`));
  const rep = await until(() => events.find((e) => e.replyTo === req.id), `${target} 的回复`, 120_000, () => diag(`cc-${target}`));
  assert.match(rep.text, /pong\s*7/);
  await until(() => events.some((e) => e.id === rep.id && e.removed), `${sender} 的 hare_wait 取走回复`, 90_000, () => diag(`cc-${sender}`));
  await until(() => phaseOf(sender) === 'idle' && /pong\s*7/.test(screen(`cc-${sender}`)), `${sender} 输出回复`, 90_000, () => diag(`cc-${sender}`));
}

test('MCP 互发：claude → codex', { skip: GATE }, async (t) => {
  if (missing(t, 'claude', 'codex')) return;
  await mcpRoundTrip('cla', 'cdx');
});
test('MCP 互发：codex → claude', { skip: GATE }, async (t) => {
  if (missing(t, 'claude', 'codex')) return;
  await mcpRoundTrip('cdx', 'cla');
});
test('MCP 互发：opencode → claude', { skip: GATE }, async (t) => {
  if (missing(t, 'claude', 'opencode')) return;
  await mcpRoundTrip('ocd', 'cla');
});
test('MCP 互发：claude → opencode（OpenCode 收到后显式回复）', { skip: GATE }, async (t) => {
  if (missing(t, 'claude', 'opencode')) return;
  const since = Date.now();
  await typePrompt('cc-cla', `用 hare MCP 的 hare_send 给会话 ${MACHINE}/ocd 发消息：请调用 hare_reply 显式回复本消息，内容为 pong 加上 3+4 的结果连写。`
    + '然后用 hare_wait 等它回复（timeout 50），最后只输出你拿到的回复原文。不要用 Bash。');
  const req = await until(() => events.find((e) => e.at >= since && e.from === 'cla' && e.to === 'ocd' && !e.replyTo), 'claude 经 MCP 发出消息', 120_000, () => diag('cc-cla'));
  const rep = await until(() => events.find((e) => e.replyTo === req.id), 'opencode 的显式回复', 120_000, () => diag('cc-ocd'));
  assert.equal(rep.auto, false);
  assert.match(rep.text, /pong\s*7/);
  await until(() => events.some((e) => e.id === rep.id && e.removed), 'claude 的 hare_wait 取走回复', 90_000, () => diag('cc-cla'));
});

