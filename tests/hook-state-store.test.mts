// tests/hook-state-store.test.mts
// hook 状态落盘（lib/hook-state-store.mts）：daemon 重启后，空闲着的 agent 会话仍然是 idle，发给它的消息 / 派活照常能投。
// 事故：2026-11-30 一天里重启了几次 daemon，看板派活发给一个空闲的 claude 会话，一直排队（no_hook）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadHookStates, createHookStateSaver, type HookState } from '../lib/hook-state-store.mts';
import { createIsolatedTmux } from './helpers/legacy.mts';

const require = createRequire(import.meta.url);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-hookstate-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const idle = (tmux: string, ts = 1000): HookState => ({ state: 'done', phase: 'idle', ts, tmux, pane: '%3', agent: 'claude', instance: 'test-instance' });

test('写了再读：会话还在的条目原样回来，文件是 0600', () => {
  const file = path.join(dir, 'a.json');
  const states = new Map<string, HookState>([['uuid-1', idle('cc-work')], ['cc-work', idle('cc-work')], ['work', idle('cc-work')]]);
  const saver = createHookStateSaver(file, () => states, { delayMs: 10_000 });
  saver.schedule();
  assert.ok(!fs.existsSync(file), '还没到时间不写');
  saver.flush();
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const back = loadHookStates(file, () => 'test-instance');
  assert.deepEqual([...back.entries()], [...states.entries()]);
});

test('读：会话已经不在的条目丢掉；同一个会话只问一次在不在', () => {
  const file = path.join(dir, 'b.json');
  const states = new Map<string, HookState>([['u1', idle('cc-alive')], ['cc-alive', idle('cc-alive')], ['u2', idle('cc-gone')], ['cc-gone', idle('cc-gone')]]);
  const saver = createHookStateSaver(file, () => states);
  saver.schedule();
  saver.flush();
  const asked: string[] = [];
  const back = loadHookStates(file, (name) => { asked.push(name); return name === 'cc-alive' ? 'test-instance' : undefined; });
  assert.deepEqual([...back.keys()].sort(), ['cc-alive', 'u1']);
  assert.deepEqual(asked.sort(), ['cc-alive', 'cc-gone']);
});

test('不在终端会话里的状态（没有 tmux 字段）不落盘', () => {
  const file = path.join(dir, 'c.json');
  const states = new Map<string, HookState>([['batch-job', { state: 'running', phase: 'running', ts: 5 }], ['u1', idle('cc-a')]]);
  const saver = createHookStateSaver(file, () => states);
  saver.schedule();
  saver.flush();
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).states), ['u1']);
});

test('文件不存在、内容坏了、版本不认识、条目形状不对：都按没有处理，不抛', () => {
  assert.equal(loadHookStates(path.join(dir, 'missing.json')).size, 0);
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{"version":1,"states":{"u1":');
  assert.equal(loadHookStates(bad).size, 0);
  fs.writeFileSync(bad, JSON.stringify({ version: 99, states: { u1: idle('cc-a') } }));
  assert.equal(loadHookStates(bad).size, 0);
  fs.writeFileSync(bad, JSON.stringify({ version: 2, states: { ok: idle('cc-a'), noTs: { state: 'done', phase: 'idle', tmux: 'cc-a' }, weird: { state: 'paused', phase: 'idle', ts: 1, tmux: 'cc-a' }, nul: null } }));
  assert.deepEqual([...loadHookStates(bad, () => 'test-instance').keys()], ['ok']);
});

test('短时间内多次变化合成一次写', async () => {
  const file = path.join(dir, 'd.json');
  const states = new Map<string, HookState>();
  let reads = 0;
  const saver = createHookStateSaver(file, () => { reads += 1; return states; }, { delayMs: 30 });
  for (let i = 0; i < 20; i++) { states.set(`u${i}`, idle('cc-a', i)); saver.schedule(); }
  await sleep(120);
  assert.equal(reads, 1);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).states).length, 20);
});

const iso = createIsolatedTmux('hare-hookstate-tmux-');

test('WsClient：hook 报过 idle 的会话，换一个新的 WsClient（= daemon 重启）之后仍然是 idle；会话没了的不带回来；晚到的旧事件盖不掉', { skip: iso ? false : 'tmux 不可用' }, () => {
  const tmux = iso as NonNullable<typeof iso>;
  const file = path.join(dir, 'ws.json');
  const alive = `cc-hs-alive-${process.pid}`;
  const gone = `cc-hs-gone-${process.pid}`;
  try {
    tmux.tmux(['new-session', '-d', '-s', alive, 'sleep 600'], { stdio: 'ignore' });
    tmux.tmux(['new-session', '-d', '-s', gone, 'sleep 600'], { stdio: 'ignore' });
    tmux.useInProcess();
    const { WsClient } = require('../lib/ws-client.js') as { WsClient: new (opts: object) => {
      updateHookState(id: string, state: string, tmux: string, at: number, extra: object): void;
      hookInfo(id: string): { phase: string; pane: string | null; agent: string | null } | null;
      disconnect(): void;
    } };
    const make = () => new WsClient({ url: 'ws://127.0.0.1:9/ws', machineToken: 't', machineId: 'workbox', ptyManager: {}, hookStateFile: file });

    const first = make();
    assert.equal(first.hookInfo(alive.slice(3)), null, '没收到过 hook');
    first.updateHookState('conv-alive', 'done', alive, 2000, { hookEvent: 'Stop', pane: '%1', agent: 'claude' });
    first.updateHookState('conv-gone', 'done', gone, 2000, { hookEvent: 'Stop', pane: '%2', agent: 'codex' });
    first.disconnect();   // daemon 退出前落盘

    tmux.tmux(['kill-session', '-t', `=${gone}`], { stdio: 'ignore' });
    tmux.tmux(['new-session', '-d', '-s', gone, 'sleep 600'], { stdio: 'ignore' });

    const second = make();
    // 列表里的 sessionId 三种写法（对话 ID、会话名、去掉 cc- 的名字）都要认得
    for (const key of ['conv-alive', alive, alive.slice(3)]) {
      assert.deepEqual(second.hookInfo(key), { phase: 'idle', pane: '%1', agent: 'claude' }, key);
    }
    assert.equal(second.hookInfo('conv-gone'), null, '会话没了的不带回来');
    assert.equal(second.hookInfo(gone.slice(3)), null);

    // daemon 不在时积压的事件：比文件里新的覆盖，旧的不覆盖
    second.updateHookState('conv-alive', 'running', alive, 1500, { hookEvent: 'UserPromptSubmit' });
    assert.equal(second.hookInfo(alive)?.phase, 'idle', '比落盘时刻还早的事件盖不掉');
    second.updateHookState('conv-alive', 'running', alive, 2500, { hookEvent: 'UserPromptSubmit' });
    assert.equal(second.hookInfo(alive)?.phase, 'running');
    second.disconnect();
  } finally {
    tmux.kill();
  }
});

test('moving an idle agent to a second pane persists its delivery address', { skip: iso ? false : 'tmux 不可用' }, async () => {
  const tmux = createIsolatedTmux('hs-pane-')!;
  tmux.useInProcess();
  try {
    assert.equal(tmux.tmux(['new-session', '-ds', 'work', '-c', dir, 'sleep 600']).status, 0);
    const firstPane = tmux.paneOf('work');
    const secondPane = tmux.tmux(['split-window', '-t', firstPane, '-dP', '-F', '#{pane_id}', 'sleep 600']).stdout.trim();
    const { WsClient } = require('../lib/ws-client.js');
    const file = path.join(dir, 'pane.json');
    const make = () => new WsClient({ machineId: 'workbox', hookStateFile: file });
    const first = make();
    first.updateHookState('conv', 'done', 'work', 2000, { hookEvent: 'Stop', pane: firstPane, agent: 'codex' });
    first.disconnect();
    const second = make();
    second.updateHookState('conv', 'done', 'work', 3000, { hookEvent: 'Stop', pane: secondPane, agent: 'codex' });
    second.disconnect();
    const third = make();
    assert.equal(third.hookInfo('work').pane, secondPane);
    assert.deepEqual(third._messagingFields({ sessionId: 'work' }, 3000).statusHook, { hookEvent: 'Stop', timestamp: 3000 });
    third.updateHookState('conv', 'done', 'work', 4000, { hookEvent: 'PreToolUse', notificationType: 'ask_user', pane: secondPane });
    assert.deepEqual(third._messagingFields({ sessionId: 'work' }, 4000).statusHook,
      { hookEvent: 'PreToolUse', notificationType: 'ask_user', timestamp: 4000 });
    third.disconnect();
  } finally {
    tmux.kill();
  }
});
