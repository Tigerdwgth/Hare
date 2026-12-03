// tests/claude-interrupt.test.mts
// Claude Code 被 Esc 打断时不触发 hook，只在对话记录里留一条打断记录（lib/claude-interrupt.mts）。
// 端到端部分：真 relay、真 daemon 子进程、私有 zmx 目录；窗格里是 line-agent，按真 Claude 2.1.335 的格式写对话记录。
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';
import { createDaemonRig, sleep, until } from './helpers/daemon-rig.mts';
import type { DaemonRig } from './helpers/daemon-rig.mts';
import { interruptIn } from '../lib/claude-interrupt.mts';

const at = '2026-01-02T10:00:00.123Z';
const user = (content: unknown, extra = {}) => ({ type: 'user', message: { role: 'user', content }, timestamp: '2026-01-02T10:01:00.000Z', ...extra });
const interrupted = (text = '[Request interrupted by user]', extra = {}) => user([{ type: 'text', text }], { timestamp: at, ...extra });
const tail = (...records: object[]) => records.map((r) => `${JSON.stringify(r)}\n`).join('');

describe('interruptIn', () => {
  test('最后一条主对话记录是打断：返回打断的时刻，后面的摘要、快照、元信息、子代理都不算新的一轮', () => {
    for (const text of ['[Request interrupted by user]', '[Request interrupted by user for tool use]']) {
      assert.equal(interruptIn(tail(
        user('干活'), interrupted(text),
        { type: 'system', subtype: 'away_summary' }, { type: 'file-history-snapshot' },
        user('提醒', { isMeta: true }), { type: 'assistant', isSidechain: true, message: { content: [] } },
      )), Date.parse(at));
    }
  });

  test('打断之后又有输入或输出、子代理被打断、没有打断记录：null', () => {
    assert.equal(interruptIn(tail(interrupted(), user('继续'))), null);
    assert.equal(interruptIn(tail(interrupted(), { type: 'assistant', message: { content: [{ type: 'text', text: '好' }] } })), null);
    assert.equal(interruptIn(tail(user('干活'), interrupted('[Request interrupted by user]', { isSidechain: true }))), null);
    assert.equal(interruptIn(tail(user('[Request interrupted by user]'))), null, '人原样打出这句话');
    assert.equal(interruptIn(''), null);
  });

  test('首行被截断、末行没写完：照样认出中间的打断', () => {
    assert.equal(interruptIn(`ype":"user"}\n${tail(interrupted())}{"type":"assis`), Date.parse(at));
  });
});

const zx = createIsolatedZmx('vintr-');
const MACHINE = 'workbox';
const FIXTURE = path.join(import.meta.dirname, 'fixtures', 'line-agent.js');

describe('被打断的会话', { skip: zx ? false : '本机没有 zmx' }, () => {
  let rig: DaemonRig;
  const names = ['tool', 'ask', 'again', 'regret', 'crash'];
  const file = (name: string, ext: string) => path.join(rig.home, '.claude', 'projects', '-workspace', `${name}.${ext}`);
  const submitted = (name: string): string[] => (fs.existsSync(file(name, 'log'))
    ? fs.readFileSync(file(name, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.prompt).map((e) => e.prompt) : []);
  const phase = (name: string) => rig.sessionOf(name)?.phase;
  const status = (name: string) => rig.relay.relay._notifier.byMachine.get(MACHINE)?.get(name)?.phase;
  /** relay 下发一条会话间消息。 */
  const send = (name: string, text: string) => {
    const messageId = `m_${name}_${Math.random().toString(36).slice(2, 8)}`;
    rig.relay.relay.machines.get(MACHINE)!.ws.send(JSON.stringify({
      type: 'msg_deliver', messageId, sessionId: name, text, from: { machineId: MACHINE, sessionId: 'sender' }, threadId: messageId, expectReply: false,
    }));
  };
  const start = async (name: string, prompt: string, expected: string) => {
    zx!.send(`cc-${name}`, `${prompt}\r`);
    await until(() => phase(name) === expected, `${name} 进入 ${expected}`, 15000, () => rig.logSince().slice(-1500));
  };

  before(async () => {
    rig = await createDaemonRig({ machine: MACHINE, prefix: 'vintr-data-', zmx: zx, owned: names });
    rig.writeConfig();
    fs.mkdirSync(path.dirname(file('x', 'log')), { recursive: true });
    for (const name of names) {
      zx!.start(`cc-${name}`, [process.execPath, FIXTURE], {
        env: rig.env({ LINE_AGENT_LOG: file(name, 'log'), LINE_AGENT_TRANSCRIPT: file(name, 'jsonl') }), cols: 120, rows: 30,
      });
    }
    await rig.startDaemon();
    await until(() => names.every((name) => phase(name) === 'idle'), '五个会话启动后空闲');
  });
  after(async () => {
    await rig?.close();
    zx?.kill();
  });

  test('工具执行中被打断：排队的消息送进去', async () => {
    await start('tool', '慢慢做', 'running');
    send('tool', '排队的消息');
    await sleep(3000);
    assert.equal(submitted('tool').length, 1, '在跑的时候不投');
    zx!.send('cc-tool', '\x1b');
    await until(() => submitted('tool').length === 2, '打断后收到排队的消息');
    assert.match(submitted('tool')[1], /排队的消息/);
  });

  test('在权限确认框上按 Esc：从等确认变成空闲，消息送进去', async () => {
    await start('ask', '慢慢做，问权限', 'waiting');
    send('ask', '排队的消息');
    zx!.send('cc-ask', '\x1b');
    await until(() => submitted('ask').length === 2, '打断后收到排队的消息');
  });

  test('打断后没有别的消息：页面显示空闲、不发完成通知；接着提问照常进入运行', async () => {
    await start('again', '慢慢做', 'running');
    await until(() => status('again') === 'working', '页面显示在跑');
    const { lastSent } = rig.relay.relay._notifier;
    lastSent.clear();
    zx!.send('cc-again', '\x1b');
    await until(() => phase('again') === 'idle', '空闲');
    assert.equal(status('again'), 'idle');
    assert.equal([...lastSent.keys()].some((key) => key.includes('again')), false);
    await rig.stopDaemon();
    await rig.startDaemon();
    await until(() => phase('again') === 'idle', 'daemon 重启后仍是空闲');
    await start('again', '慢慢做第二件', 'running');
    await sleep(6000);
    assert.equal(phase('again'), 'running', '上一次的打断不影响新的一轮');
  });

  test('刚发出就反悔（原话退回输入框）、进程没了动静：没有打断记录，不投', async () => {
    await start('regret', '慢慢做，立刻反悔', 'running');
    await start('crash', '慢慢做', 'running');
    send('regret', '排队的消息');
    send('crash', '排队的消息');
    zx!.send('cc-regret', '\x1b');
    await until(() => phase('regret') === 'unknown' && phase('crash') === 'unknown', '静默后变成未知', 30000);
    await sleep(3000);
    assert.equal(submitted('regret').length, 1);
    assert.equal(submitted('crash').length, 1);
  });
});
