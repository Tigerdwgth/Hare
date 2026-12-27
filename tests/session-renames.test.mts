// tests/session-renames.test.mts
// 改名之前触发、改名之后才被 daemon 消费的 hook 事件（lib/session-renames.mts）。
//
// 前半是纯函数；后半走真链路：私有 zmx 会话、进程内的真 WsClient + 真 PtyManager（实际更新会话别名）、
// 真对话绑定台账、真 drainHookEvents 消费 IPC 目录里的 evt 文件（与 hooks/status.js 的 worker 写的同一格式）。
// 复现的是 CI 上 zmx-e2e「改名与停止」偶发超时的那一次：Stop 的 worker 在改名之前取到旧名，改名之后才落盘被消费，
// 台账把条目建回旧名下、删掉新名下的那条（同一对话只留一处），从此新名下没有绑定。
// 本文件改了 HOME / HARE_HOME / IPC 目录，所以单独成文件（node --test 每个文件一个进程）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSessionRenames } from '../lib/session-renames.mts';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';
import * as zmx from '../lib/terminal/zmx-backend.mts';
import { agentBindings } from './helpers/legacy.mts';
import type { BindingLedger } from './helpers/legacy.mts';

test('改名之前触发的事件换成新名；之后触发的（后来新建的同名会话）不换；没记过的名字原样', () => {
  let t = 1000;
  const renames = createSessionRenames({ now: () => t });
  renames.record('cc-a', 'build');
  assert.equal(renames.current('cc-a', 999), 'build');
  assert.equal(renames.current('cc-a', 1000), 'cc-a', '与改名同一毫秒不算之前');
  assert.equal(renames.current('cc-a', 1001), 'cc-a');
  assert.equal(renames.current('other', 1), 'other');
  assert.equal(renames.current('cc-a', Number(undefined)), 'cc-a', '没有触发时刻的事件不换名');
  t = 2000;
  renames.record('cc-a', 'cc-a');   // 名字没变：不记
  assert.equal(renames.current('cc-a', 1500), 'cc-a');
});

test('连续改名顺着链走到现在的名字；改回原名不兜圈子', () => {
  let t = 100;
  const renames = createSessionRenames({ now: () => t });
  renames.record('a', 'b');
  t = 200;
  renames.record('b', 'c');
  assert.equal(renames.current('a', 50), 'c');
  assert.equal(renames.current('a', 150), 'a', '第一次改名之后触发：那是后来新建的 a');
  assert.equal(renames.current('b', 150), 'c');

  t = 300;
  renames.record('c', 'a');          // a → b → c → a
  assert.equal(renames.current('a', 50), 'a');
  assert.equal(renames.current('b', 150), 'a');
  assert.equal(renames.current('c', 250), 'a');
});

test('改名记录只留 keepMs：过期的在下一次记录时清掉', () => {
  let t = 0;
  const renames = createSessionRenames({ now: () => t, keepMs: 1000 });
  renames.record('a', 'b');
  t = 5000;
  renames.record('x', 'y');
  assert.equal(renames.current('a', -1), 'a');
  assert.equal(renames.current('x', 4999), 'y');
});

// ── 真链路 ──
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-renames-')));
process.env.HOME = path.join(TMP, 'home');
process.env.HARE_HOME = path.join(TMP, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(TMP, 'ipc');
for (const d of [process.env.HOME, process.env.HARE_HOME, process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR]) fs.mkdirSync(d, { recursive: true });
const iso = createIsolatedZmx('hare-rn-');
if (iso) iso.useInProcess();
const skip = !iso ? '本机没有 zmx' : false;
const IPC = process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR;

// lib/ws-client.js 加载时就按 os.homedir() 算路径：上面的 process.env 设好之后才动态加载，这里只取类型
type WsClientClass = typeof import('../lib/ws-client.js').WsClient;
let client: InstanceType<WsClientClass>;
let ledger: BindingLedger;
let drainHookEvents: (dir: string, wsClient: InstanceType<WsClientClass>) => void;

let seq = 0;
/** 写一份 hooks/status.js 的 worker 落盘的那种 evt 文件。 */
let physical = 'cc-old';
function hookEvt(evt: { hookEvent: string; hookState: string; sessionId: string; tmuxSession: string; timestamp: number }): void {
  const file = path.join(IPC, `evt-${evt.timestamp}-${process.pid}-${seq++}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...evt, tmuxPane: 'zmx:' + physical, agent: 'claude', cwd: TMP, machineId: 'renames-test' }));
}

before(async () => {
  if (skip) return;
  iso!.start(physical, ['sleep', '600'], { labels: ['hare.name=cc-old'] });
  const { WsClient } = (await import('../lib/ws-client.js')).default;
  const { PtyManager } = (await import('../lib/pty-manager.js')).default;
  ({ drainHookEvents } = (await import('../lib/daemon.js')).default);
  ledger = agentBindings().createBindingLedger({ file: path.join(TMP, 'agent-bindings.json') });
  client = new WsClient({ url: 'ws://127.0.0.1:1/ws', machineToken: 't', machineId: 'renames-test', ptyManager: new PtyManager(), agentBindings: ledger });
});

after(() => {
  iso?.kill();   // 只是 -S 指定的这个私有 server
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('Stop 在改名之前触发、改名之后才消费：台账和红绿灯都落在新名下，旧名下不留条目', { skip }, async () => {
  const conv = 'c0ffee00-0000-4000-8000-000000000001';
  hookEvt({ hookEvent: 'UserPromptSubmit', hookState: 'running', sessionId: conv, tmuxSession: 'cc-old', timestamp: Date.now() - 2 });
  drainHookEvents(IPC, client);
  assert.equal(ledger.get('cc-old')?.conversationId, conv);

  // worker 已经取好旧名（cc-old）、还没落盘
  const stopFiredAt = Date.now() - 1;
  await client._handleMessage(JSON.stringify({ type: 'rename_session', sessionId: 'old', newName: 'renamed' }));
  assert.equal(zmx.findByName('renamed', await zmx.list())?.real, 'cc-old');
  assert.equal(ledger.get('renamed')?.conversationId, conv, '改名时台账条目迁到新名');
  assert.equal(client.hookInfo('renamed')?.phase, 'running', '改名即保留状态');
  assert.equal(client.hookInfo('old'), null, '旧名别名释放');
  assert.equal(client._hookStates.get(conv)?.tmux, 'renamed');

  hookEvt({ hookEvent: 'Stop', hookState: 'done', sessionId: conv, tmuxSession: 'cc-old', timestamp: stopFiredAt });
  drainHookEvents(IPC, client);
  assert.equal(ledger.get('renamed')?.conversationId, conv, '迟到的 Stop 没把条目搬回旧名');
  assert.equal(ledger.get('cc-old'), null);
  assert.equal(client._hookStates.get('renamed')?.state, 'done', '红绿灯记在新名下');
});

test('改名之后新建的同名会话：它的事件照旧记在旧名下，不被当成改名前的', { skip }, () => {
  physical = 'new-worker';
  iso!.start(physical, ['sleep', '600'], { labels: ['hare.name=cc-old'] });
  const conv = 'c0ffee00-0000-4000-8000-000000000002';
  hookEvt({ hookEvent: 'UserPromptSubmit', hookState: 'running', sessionId: conv, tmuxSession: 'cc-old', timestamp: Date.now() + 1 });
  drainHookEvents(IPC, client);
  assert.equal(ledger.get('cc-old')?.conversationId, conv);
  assert.equal(ledger.get('renamed')?.conversationId, 'c0ffee00-0000-4000-8000-000000000001', '改过名的那个会话不受影响');
});
