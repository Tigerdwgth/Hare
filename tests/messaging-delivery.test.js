// tests/messaging-delivery.test.js
// 目标机投递器（lib/messaging/delivery.js）在私有 zmx 会话上的门控与粘贴：
// 窗格里跑 tests/fixtures/line-agent.js（开括号粘贴、回车认提交），它记下的每次提交就是 TUI 收到的东西。
// 会话的 phase / 人工输入时刻是投递器的输入状态（daemon 里来自 hook 与 pty_input），这里直接给定；时钟可注入。
// 本文件改了 PATH / IPC 目录，单独成文件（node --test 每个文件一个进程）。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createIsolatedZmx } = require('./helpers/isolated-zmx.mts');

const zx = createIsolatedZmx('vmdlv-');
const skip = zx ? false : '本机没有 zmx';
const FIXTURE = path.join(__dirname, 'fixtures', 'line-agent.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let createDelivery;
const logs = {};
const panes = {};
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'delivery-'));

async function until(pred, what, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = pred();
    if (v) return v;
    await sleep(50);
  }
  throw new Error(`超时：${what}`);
}

const prompts = (name) => (fs.existsSync(logs[name])
  ? fs.readFileSync(logs[name], 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter((e) => e.prompt).map((e) => e.prompt)
  : []);

before(async () => {
  if (!zx) return;
  zx.useInProcess();
  process.env.HARE_HOME = path.join(dir, 'hare');
  process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(dir, 'ipc');
  ({ createDelivery } = require('../lib/messaging/delivery'));
  for (const name of ['cc-t1', 'cc-t2', 'cc-t3']) {
    logs[name] = path.join(dir, name + '.log');
    zx.start(name, [process.execPath, FIXTURE], { env: { LINE_AGENT_LOG: logs[name] } });
    panes[name] = 'zmx:' + name;
  }
  zx.start('cc-sh', ['/bin/sh']);
  panes['cc-sh'] = 'zmx:cc-sh';
  for (const name of ['cc-t1', 'cc-t2', 'cc-t3']) await until(() => zx.screen(name).includes('就绪'), name + ' 就绪');
});

after(() => {
  zx?.kill();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** 一个投递器 + 它收到的输入状态与发出的回执。 */
function harness(onSend = () => {}) {
  let t = Date.now();
  const state = { hooks: new Map(), human: new Map(), pastes: new Map() };
  const sent = [];
  const d = createDelivery({
    send: (m) => { sent.push(m); onSend(m); return true; },
    connected: () => true,
    hookOf: (id) => state.hooks.get(id) || null,
    humanInputAt: (id, real) => state.human.get(id) || state.pastes.get(real) || 0,
    now: () => t,
  });
  const of = (type, id) => sent.filter((m) => m.type === type && (!id || m.messageId === id));
  return {
    d, state, sent, of, advance: (ms) => { t += ms; }, now: () => t,
    /** 等到这条消息有了这种回执（投递器要先问 zmx 和 ps）。 */
    heard: (type, id) => until(() => of(type, id).length, `${id} 的 ${type}`),
  };
}

const msg = (messageId, sessionId, text, extra = {}) => ({
  messageId, sessionId, text, from: { machineId: 'm', sessionId: 'sender' }, threadId: 't_1', expectReply: true, ...extra,
});

test('空闲的 agent 窗格：括号粘贴 + 回车，只提交一次、逐字一致；回执 delivering → delivered', { skip }, async () => {
  const h = harness();
  h.state.hooks.set('t1', { phase: 'idle', pane: panes['cc-t1'] });
  h.d.enqueue(msg('m_one', 't1', '第一行\n第二行 "引号" 与 中文'));
  await h.heard('msg_delivered', 'm_one');
  assert.deepEqual(h.sent.map((m) => m.type), ['msg_delivering', 'msg_delivered'], JSON.stringify(h.sent));
  await until(() => prompts('cc-t1').length > 0, 'line-agent 收到');
  const [p] = prompts('cc-t1');
  assert.ok(p.includes('<hare-message id="m_one" from="m/sender" thread="t_1">\n第一行\n第二行 "引号" 与 中文\n</hare-message>'), p);
  assert.equal(h.of('msg_delivered')[0].via, 'zmx');

  // 至多一次：relay 重发同一条（例如重连后），只补回执，不再粘贴
  h.d.enqueue(msg('m_one', 't1', '第一行'));
  await sleep(300);
  assert.equal(prompts('cc-t1').length, 1);
  assert.equal(h.of('msg_delivered', 'm_one').length, 2);
  h.d.stop();
});

test('投完要等它进入 running 才投下一批；积压的多条合并成一次投递', { skip }, async () => {
  const h = harness();
  h.state.hooks.set('t2', { phase: 'idle', pane: panes['cc-t2'] });
  h.d.enqueue(msg('m_a', 't2', 'A'));
  await until(() => prompts('cc-t2').length === 1, '第一条');
  h.d.enqueue(msg('m_b', 't2', 'B'));
  h.d.enqueue(msg('m_c', 't2', 'C'));
  await h.heard('msg_deferred', 'm_b');
  assert.equal(h.of('msg_deferred', 'm_b')[0].reason, 'target_busy', '刚投过、对方还没开始处理');
  // 对方开始干活（UserPromptSubmit）→ 干完（Stop）：积压的两条一次投出去
  h.state.hooks.set('t2', { phase: 'running', pane: panes['cc-t2'] });
  h.d.onHookEvent({ hookEvent: 'UserPromptSubmit', hookState: 'running', tmuxSession: 'cc-t2', inboundMessageIds: ['m_a'] });
  await until(() => h.of('msg_deferred', 'm_b').at(-1).reason === 'target_running', '对方在干活');
  h.state.hooks.set('t2', { phase: 'idle', pane: panes['cc-t2'] });
  h.d.onHookEvent({ hookEvent: 'Stop', hookState: 'done', tmuxSession: 'cc-t2', lastAssistantMessage: '答 A，token=sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZ' });
  await until(() => prompts('cc-t2').length === 2, '合并投递');
  const merged = prompts('cc-t2')[1];
  assert.deepEqual([...merged.matchAll(/<hare-message id="(m_\w+)"/g)].map((m) => m[1]), ['m_b', 'm_c']);
  // 自动回复：处理了 m_a 的那一轮 Stop，脱敏后回给发送方
  const auto = h.of('msg_auto_reply', 'm_a');
  assert.equal(auto.length, 1);
  assert.equal(auto[0].text, '答 A，token=[REDACTED:api_key]');
  h.d.stop();
});

test('自动回复只认确实粘给了这个会话的 id；平时的回答不离开机器', { skip }, () => {
  const h = harness();
  // 别人的 id 混在 prompt 里（比如用户贴了一段日志）
  h.d.onHookEvent({ hookEvent: 'UserPromptSubmit', hookState: 'running', tmuxSession: 'cc-t3', inboundMessageIds: ['m_forged'] });
  h.d.onHookEvent({ hookEvent: 'Stop', hookState: 'done', tmuxSession: 'cc-t3', lastAssistantMessage: '私人回答' });
  // 普通的一轮
  h.d.onHookEvent({ hookEvent: 'UserPromptSubmit', hookState: 'running', tmuxSession: 'cc-t3' });
  h.d.onHookEvent({ hookEvent: 'Stop', hookState: 'done', tmuxSession: 'cc-t3', lastAssistantMessage: '私人回答' });
  assert.deepEqual(h.of('msg_auto_reply'), []);
  h.d.stop();
});

test('排队期间 zmx list 失败：不当成会话没了，也不抛到定时器外面，恢复后照常投递', { skip }, async (t) => {
  const broken = path.join(dir, 'zmx-broken');
  const stub = path.join(dir, 'zmx-stub.sh');
  fs.writeFileSync(stub, `#!/bin/sh\n[ "$1" = list ] && [ -e '${broken}' ] && exit 1\nexec '${zx.real}' "$@"\n`, { mode: 0o755 });
  process.env.HARE_LOCAL_MIGRATION_ZMX = stub;
  t.after(() => { delete process.env.HARE_LOCAL_MIGRATION_ZMX; });
  const h = harness();
  const before = prompts('cc-t3').length;
  h.state.hooks.set('t3', { phase: 'running', pane: panes['cc-t3'] });
  h.d.enqueue(msg('m_retry', 't3', '机器忙过之后'));
  await h.heard('msg_deferred', 'm_retry');
  fs.writeFileSync(broken, '');
  h.d.enqueue(msg('m_retry2', 't3', '忙的时候到的'));
  h.state.hooks.set('t3', { phase: 'idle', pane: panes['cc-t3'] });
  await sleep(2300);                     // 2 秒一次的重试在 list 失败时跑过一轮
  h.d.onHookEvent({ hookEvent: 'Stop', hookState: 'done', tmuxSession: 'cc-t3' });
  await sleep(300);
  assert.equal(prompts('cc-t3').length, before);
  assert.deepEqual(h.of('msg_undeliverable'), []);
  fs.unlinkSync(broken);
  await until(() => prompts('cc-t3').length === before + 1, 'zmx 恢复后由重试投出去', 6000);
  assert.match(prompts('cc-t3').at(-1), /机器忙过之后[\s\S]*忙的时候到的/);
  h.d.stop();
});

test('排队等忙碌的会话：刚确认过的不再查，重试不起子进程；agent 在等权限时退回了 shell，半分钟内报 not_agent', { skip }, async (t) => {
  const calls = path.join(dir, 'calls.log');
  const shims = path.join(dir, 'shims');
  fs.mkdirSync(shims);
  const savedPath = process.env.PATH;
  const shim = (name, real) => fs.writeFileSync(path.join(shims, name), `#!/bin/sh\necho "${name} $1" >> '${calls}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  shim('zmx', zx.real);
  for (const name of ['ps', 'lsof']) {
    const real = ['/bin', '/usr/bin', '/usr/sbin'].map((d) => path.join(d, name)).find((p) => fs.existsSync(p));
    if (real) shim(name, real);
  }
  process.env.PATH = `${shims}:${savedPath}`;
  t.after(() => { process.env.PATH = savedPath; });
  const spawned = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean) : []);

  zx.start('cc-perm', ['/bin/sh', '-c', `'${process.execPath}' -e 'process.stdin.once("data", () => process.exit(0))'; exec /bin/sh`]);
  const h = harness();
  h.state.hooks.set('t3', { phase: 'running', pane: panes['cc-t3'] });
  h.state.hooks.set('perm', { phase: 'waiting', pane: 'zmx:cc-perm' });
  h.d.enqueue(msg('m_busy', 't3', '忙'));
  h.d.enqueue(msg('m_perm', 'perm', '等权限'));
  await h.heard('msg_deferred', 'm_perm');
  assert.deepEqual(h.sent.map((m) => m.reason), ['target_running', 'target_waiting']);
  assert.deepEqual(spawned().filter((c) => c.startsWith('lsof')), [], '投递用不到会话的当前目录');
  fs.rmSync(calls, { force: true });
  await sleep(4300);                     // 两轮重试
  h.d.onHookEvent({ hookEvent: 'PostToolUse', hookState: 'running', tmuxSession: 'cc-t3' });
  await sleep(300);
  assert.deepEqual(spawned(), []);

  zx.type('cc-perm', '');                // agent 退出，窗格退回 shell；没有 hook，phase 停在 waiting
  await sleep(2300);
  assert.deepEqual(h.of('msg_undeliverable'), []);
  h.advance(30_000);
  await until(() => h.of('msg_undeliverable', 'm_perm').length, '半分钟后重新查窗格', 5000);
  assert.equal(h.of('msg_undeliverable', 'm_perm')[0].reason, 'not_agent');
  h.d.stop();
});

test('排队的会话刚退回 shell：新消息不等下一次检查，马上报 not_agent；会话改名后检查时刻跟着走', { skip }, async () => {
  const h = harness();
  h.state.hooks.set('t3', { phase: 'waiting', pane: panes['cc-t3'] });
  h.d.enqueue(msg('m_first', 't3', 'x'));
  await h.heard('msg_deferred', 'm_first');
  h.state.hooks.set('sh', { phase: 'waiting', pane: panes['cc-sh'] });
  h.d.enqueue(msg('m_sh_wait', 'sh', 'x'));
  await h.heard('msg_undeliverable', 'm_sh_wait');
  assert.equal(h.of('msg_undeliverable', 'm_sh_wait')[0].reason, 'not_agent');
  // 改名之后仍认得出是同一个队列
  h.state.hooks.set('t3-new', h.state.hooks.get('t3'));
  h.d.rename('t3', 't3-new');
  assert.equal(h.d._queues.get('t3-new').length, 1);
  h.d.cancel('m_first');
  assert.equal(h.d._queues.size, 0);
  h.d.stop();
});

test('同一轮里前一个会话的粘贴期间，后一个会话没了：粘贴前重新查，报 session_gone，不拿旧清单往里粘', { skip }, async () => {
  for (const name of ['cc-r1', 'cc-r2']) {
    zx.start(name, [process.execPath, FIXTURE], { env: { LINE_AGENT_LOG: path.join(dir, name + '.log') } });
    await until(() => zx.screen(name).includes('就绪'), name + ' 就绪');
  }
  const h = harness((m) => {
    // 正要往第一个会话里写的时候，第二个会话结束
    if (m.type !== 'msg_delivering' || m.messageId !== 'm_r1') return;
    zx.zmx(['kill', 'cc-r2']);
    while (zx.names().includes('cc-r2'));
  });
  for (const id of ['r1', 'r2']) {
    h.state.hooks.set(id, { phase: 'idle', pane: `zmx:cc-${id}` });
    h.state.human.set(id, h.now());
    h.d.enqueue(msg('m_' + id, id, 'x'));
  }
  for (const id of ['m_r1', 'm_r2']) await h.heard('msg_deferred', id);
  h.advance(10_001);
  await h.heard('msg_delivered', 'm_r1');
  await h.heard('msg_undeliverable', 'm_r2');
  assert.deepEqual(h.of('msg_undeliverable').map((m) => [m.messageId, m.reason]), [['m_r2', 'session_gone']]);
  assert.deepEqual(h.of('msg_delivering', 'm_r2'), []);
  assert.deepEqual(h.of('msg_deferred', 'm_r2').map((m) => m.reason), ['human_typing'], '没了就直接说没了，不先报一次写不进去');
  h.d.stop();
});

test('三个会话在同一轮里都空闲：每个都投到，没有谁被当成不在了', { skip }, async () => {
  const names = ['r3', 'r4', 'r5'];
  const h = harness();
  for (const id of names) {
    zx.start('cc-' + id, [process.execPath, FIXTURE], { env: { LINE_AGENT_LOG: path.join(dir, id + '.log') } });
    await until(() => zx.screen('cc-' + id).includes('就绪'), id + ' 就绪');
    h.state.hooks.set(id, { phase: 'idle', pane: `zmx:cc-${id}` });
    h.state.human.set(id, h.now());
    h.d.enqueue(msg('m_' + id, id, 'x'));
  }
  for (const id of names) await h.heard('msg_deferred', 'm_' + id);
  h.advance(10_001);
  await until(() => h.of('msg_delivered').length + h.of('msg_undeliverable').length === 3, '三条都有结果');
  assert.deepEqual(h.of('msg_undeliverable'), []);
  h.d.stop();
});

test('会话清单变了：在忙的会话已经不在，马上报 session_gone，不等半分钟后的下一次检查', { skip }, async () => {
  zx.start('cc-leaves', ['sleep', '600']);
  const h = harness();
  h.state.hooks.set('leaves', { phase: 'running', pane: 'zmx:cc-leaves' });
  h.d.enqueue(msg('m_leaves', 'leaves', 'x'));
  await h.heard('msg_deferred', 'm_leaves');
  zx.zmx(['kill', 'cc-leaves']);
  await until(() => !zx.names().includes('cc-leaves'), '会话结束');
  h.d.onSessionsChanged();
  await h.heard('msg_undeliverable', 'm_leaves');
  assert.equal(h.of('msg_undeliverable', 'm_leaves')[0].reason, 'session_gone');
  h.d.stop();
});

/** zmx 和 ps 都要一秒才回答：查会话的时候别的事照样发生。 */
function slowChildren(t) {
  const bin = fs.mkdtempSync(path.join(dir, 'slow-'));
  const ps = ['/bin/ps', '/usr/bin/ps'].find((p) => fs.existsSync(p));
  for (const [name, real] of [['zmx', zx.real], ['ps', ps]]) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nsleep 1\nexec '${real}' "$@"\n`, { mode: 0o755 });
  }
  const saved = process.env.PATH;
  process.env.PATH = `${bin}:${saved}`;
  t.after(() => { process.env.PATH = saved; });
}

test('查会话的时候情况变了：agent 忙起来、有人打字、消息撤回，都按写入前一刻的算；改了名投到新名字', { skip }, async (t) => {
  slowChildren(t);
  const before = prompts('cc-t3').length;
  for (const [id, change, reason] of [
    ['m_ran', (h) => h.state.hooks.set('t3', { phase: 'running', pane: panes['cc-t3'] }), 'target_running'],
    ['m_typed', (h) => h.state.human.set('t3', h.now()), 'human_typing'],
    ['m_cancelled', (h) => h.d.cancel('m_cancelled'), null],
  ]) {
    const h = harness();
    h.state.hooks.set('t3', { phase: 'idle', pane: panes['cc-t3'] });
    h.d.enqueue(msg(id, 't3', '不该投'));
    await sleep(300);
    change(h);
    if (reason) await h.heard('msg_deferred', id);
    else await sleep(2500);
    h.d.stop();
    assert.deepEqual(h.sent.map((m) => [m.type, m.reason]), reason ? [['msg_deferred', reason]] : [], id);
  }
  assert.equal(prompts('cc-t3').length, before);

  const h = harness();
  h.state.hooks.set('t3', { phase: 'idle', pane: panes['cc-t3'] });
  h.d.enqueue(msg('m_moved', 't3', '跟着改名走'));
  await sleep(300);
  zx.zmx(['set', 'cc-t3', 'hare.name=moved']);
  t.after(() => zx.zmx(['set', 'cc-t3', 'hare.name=cc-t3']));
  h.state.hooks.set('moved', h.state.hooks.get('t3'));
  h.d.rename('t3', 'moved');
  await h.heard('msg_delivered', 'm_moved');
  assert.equal(h.of('msg_delivered', 'm_moved')[0].sessionId, 'moved');
  assert.deepEqual(h.of('msg_undeliverable'), []);
  await until(() => prompts('cc-t3').length === before + 1, '只投一次');
  h.d.stop();
});

test('写进窗格的时候 relay 又发来同一条：不重复投，也不提前说投到了', { skip }, async () => {
  const before = prompts('cc-t1').length;
  let again = null;
  const h = harness((m) => { if (m.type === 'msg_delivering') { again?.(); again = null; } });
  h.state.hooks.set('t1', { phase: 'idle', pane: panes['cc-t1'] });
  again = () => h.d.enqueue(msg('m_twice', 't1', '只要一次'));
  h.d.enqueue(msg('m_twice', 't1', '只要一次'));
  await h.heard('msg_delivered', 'm_twice');
  await sleep(300);
  assert.deepEqual(h.sent.map((m) => m.type), ['msg_delivering', 'msg_delivered']);
  assert.equal(prompts('cc-t1').length, before + 1);
  h.d.stop();
});

test('等权限确认（waiting）/ running / 没 hook：一律不投，窗格里什么都没多', { skip }, async () => {
  const h = harness();
  const before = prompts('cc-t3').length;
  for (const [hook, reason] of [[{ phase: 'waiting', pane: panes['cc-t3'] }, 'target_waiting'],
    [{ phase: 'running', pane: panes['cc-t3'] }, 'target_running'], [null, 'no_hook'], [{ phase: 'unknown' }, 'target_unknown']]) {
    if (hook) h.state.hooks.set('t3', hook); else h.state.hooks.delete('t3');
    h.d.onHookEvent({ hookEvent: 'Notification', tmuxSession: 'cc-t3' });
    h.d.enqueue(msg(`m_${reason}`, 't3', 'x'));
    await h.heard('msg_deferred', `m_${reason}`);
    assert.equal(h.of('msg_deferred', `m_${reason}`)[0].reason, reason);
    h.d.cancel(`m_${reason}`);
  }
  await sleep(300);
  assert.equal(prompts('cc-t3').length, before);
  assert.ok(!h.sent.some((m) => m.type === 'msg_delivering'));
  h.d.stop();
});

test('10 秒内有人从 dashboard 打过字：延后；窗口过了再投', { skip }, async () => {
  const h = harness();
  const before = prompts('cc-t3').length;
  h.state.hooks.set('t3', { phase: 'idle', pane: panes['cc-t3'] });
  h.state.human.set('t3', h.now() - 2000);
  h.d.enqueue(msg('m_typing', 't3', '等人打完字'));
  await h.heard('msg_deferred', 'm_typing');
  assert.equal(h.of('msg_deferred', 'm_typing')[0].reason, 'human_typing');
  h.advance(8001);                       // 注入的时钟越过 10 秒窗口，投递器的 2 秒重试会接住
  await until(() => prompts('cc-t3').length === before + 1, '窗口过后投递', 6000);
  assert.ok(prompts('cc-t3').at(-1).includes('等人打完字'));
  h.d.stop();
});

test('关掉的标签里还有长粘贴在送：按会话在 zmx 里的名字查得到，送完再投', { skip }, async () => {
  const h = harness();
  const before = prompts('cc-t3').length;
  h.state.hooks.set('t3', { phase: 'idle', pane: panes['cc-t3'] });
  h.state.pastes.set('cc-t3', h.now() - 100);
  h.d.enqueue(msg('m_paste', 't3', '等粘贴送完'));
  await h.heard('msg_deferred', 'm_paste');
  assert.equal(h.of('msg_deferred', 'm_paste')[0].reason, 'human_typing');
  h.advance(10_001);
  await until(() => prompts('cc-t3').length === before + 1, '送完后投递', 6000);
  h.d.stop();
});

test('窗格是 shell：undeliverable(not_agent)，shell 里没出现任何字符；会话没了：session_gone', { skip }, async () => {
  const h = harness();
  const before = zx.screen('cc-sh');
  h.state.hooks.set('sh', { phase: 'idle', pane: panes['cc-sh'] });   // 就算 hook 说空闲（agent 退回了 shell）
  h.d.enqueue(msg('m_sh', 'sh', 'echo pwned'));
  await h.heard('msg_undeliverable', 'm_sh');
  assert.deepEqual(h.of('msg_undeliverable', 'm_sh').map((m) => m.reason), ['not_agent']);
  await sleep(300);
  assert.equal(zx.screen('cc-sh'), before);

  h.d.enqueue(msg('m_gone', 'no-such', 'x'));
  await h.heard('msg_undeliverable', 'm_gone');
  assert.deepEqual(h.of('msg_undeliverable', 'm_gone').map((m) => m.reason), ['session_gone']);
  h.d.stop();
});

test('hook 报的窗格已不在这个会话里：退回会话的活动窗格', { skip }, async () => {
  const h = harness();
  const before = prompts('cc-t1').length;
  h.state.hooks.set('t1', { phase: 'idle', pane: panes['cc-t2'] });   // 别的会话的窗格
  h.d.enqueue(msg('m_pane', 't1', '打到 t1 的活动窗格'));
  await until(() => prompts('cc-t1').length === before + 1, '投到 t1');
  assert.ok(!prompts('cc-t2').some((p) => p.includes('打到 t1')));
  h.d.stop();
});

test('目标是 OpenCode（没有自动回复）：投递正文不承诺自动回复，要求显式回复；Claude / Codex 照旧说会自动回复', { skip }, async () => {
  const h = harness();
  const before = prompts('cc-t1').length;
  h.state.hooks.set('t1', { phase: 'idle', pane: panes['cc-t1'], agent: 'opencode' });
  h.d.enqueue(msg('m_ocd', 't1', '问 OpenCode'));
  await until(() => prompts('cc-t1').length === before + 1, '投到 t1');
  const got = prompts('cc-t1').at(-1);
  assert.doesNotMatch(got, /本轮最后一段回答会自动回给对方/);
  assert.match(got, /不会自动回给对方.*请显式回复/);

  // 下一批要等对方进 running（投递器的「投完等 running」门控）；换成 Claude 再投一条
  h.d.onHookEvent({ hookEvent: 'UserPromptSubmit', hookState: 'running', tmuxSession: 'cc-t1' });
  h.state.hooks.set('t1', { phase: 'idle', pane: panes['cc-t1'], agent: 'claude' });
  h.d.enqueue(msg('m_cla', 't1', '问 Claude'));
  await until(() => prompts('cc-t1').length === before + 2, '再投到 t1');
  assert.match(prompts('cc-t1').at(-1), /本轮最后一段回答会自动回给对方/);
  h.d.stop();
});

test('回信推送（msg-push/1）：relay 下发的回信粘进发送会话，带 reply-to 与原消息开头、说明不用再回复；它这一轮的 Stop 照常回 msg_auto_reply（relay 侧丢弃）', { skip }, async () => {
  const h = harness();
  const before = prompts('cc-t2').length;
  h.state.hooks.set('t2', { phase: 'idle', pane: panes['cc-t2'], agent: 'claude' });
  h.d.enqueue(msg('m_rep', 't2', '用 L20', {
    from: { machineId: 'mA', sessionId: 'a1' }, expectReply: false, replyTo: 'm_q', auto: true, replyToText: '训练用哪张卡？',
  }));
  await until(() => prompts('cc-t2').length === before + 1, '回信投到 t2');
  const got = prompts('cc-t2').at(-1);
  assert.ok(got.includes('<hare-message id="m_rep" from="mA/a1" thread="t_1" reply-to="m_q" auto="true">\n（回复你发的 m_q：「训练用哪张卡？」）\n用 L20\n</hare-message>'), got);
  assert.match(got, /收到的回复.*不用再回复/);
  assert.doesNotMatch(got, /本轮最后一段回答会自动回给对方/);
  await h.heard('msg_delivered', 'm_rep');
  assert.equal(h.of('msg_delivered', 'm_rep').length, 1);
  // 粘进去的 id 被 hook 认作这一轮在处理的消息（hop 照算）
  h.d.onHookEvent({ hookEvent: 'UserPromptSubmit', hookState: 'running', tmuxSession: 'cc-t2', inboundMessageIds: ['m_rep'] });
  assert.deepEqual(h.d.turnMessageIds('t2'), ['m_rep']);
  h.d.stop();
});

test('onHumanInput 连续按键去重定时器，rename 迁移且 onDisconnected / stop 全部清理', { skip }, async () => {
  let nowMs = 100_000;
  let nextId = 1;
  const activeTimers = new Map();
  let createdHumanTimers = 0;
  let clearedHumanTimers = 0;
  const state = { hooks: new Map([['t3', { phase: 'idle', pane: panes['cc-t3'] }]]), human: new Map([['t3', nowMs]]) };
  const sent = [];
  const d = createDelivery({
    send: (m) => { sent.push(m); return true; },
    connected: () => true,
    hookOf: (id) => state.hooks.get(id) || null,
    humanInputAt: (id) => state.human.get(id) || 0,
    now: () => nowMs,
    setTimer: (fn, ms) => {
      const id = nextId++;
      const handle = { id, fn, ms, unref() {} };
      activeTimers.set(id, handle);
      if (ms >= 10_000) createdHumanTimers++;
      return handle;
    },
    clearTimer: (handle) => {
      if (handle && activeTimers.delete(handle.id) && handle.ms >= 10_000) clearedHumanTimers++;
    },
  });
  const humanActive = () => [...activeTimers.values()].filter((t) => t.ms >= 10_000);

  d.enqueue(msg('m_key_1', 't3', 'hello'));
  await until(() => sent.at(-1)?.reason === 'human_typing', '有人在打字');
  // 连续敲 5 次键：前 4 个定时器必须被取消，场上始终只有 1 个 10s 定时器
  for (let i = 0; i < 5; i++) {
    nowMs += 100;
    state.human.set('t3', nowMs);
    d.onHumanInput('t3');
  }
  assert.equal(createdHumanTimers, 5);
  assert.equal(clearedHumanTimers, 4);
  assert.equal(humanActive().length, 1);

  // rename 后旧会话定时器取消并迁移到新会话
  state.human.set('t3-new', state.human.get('t3'));
  state.human.delete('t3');
  d.rename('t3', 't3-new');
  assert.equal(humanActive().length, 1);

  // onDisconnected 清理所有待触发的人工输入定时器
  d.onDisconnected();
  assert.equal(humanActive().length, 0);

  // 重新入队 + onHumanInput，再 stop() 必须清理干净
  state.human.set('t3', nowMs);
  d.enqueue(msg('m_key_2', 't3', 'world'));
  d.onHumanInput('t3');
  assert.equal(humanActive().length, 1);
  d.stop();
  assert.equal(activeTimers.size, 0);
});
