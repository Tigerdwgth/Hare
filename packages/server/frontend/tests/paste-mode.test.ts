// 刚打开的终端还不知道程序开没开 bracketed paste：几行字等历史重放到了再发。真 xterm（不画出来），真定时器。
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { createPasteMode, LONGEST_MS, QUIET_MS } from '../src/paste-mode';

const ON = '\x1b[?2004h';
const sleep = (ms: number) => new Promise(resolve => { setTimeout(resolve, ms); });
let term: Terminal, mode: ReturnType<typeof createPasteMode>, seen: string[];
const write = (data: string) => new Promise<void>(done => { term.write(data, done); });
const hold = (name: string) => mode.whenKnown(outcome => seen.push(`${name} ${outcome} ${term.modes.bracketedPasteMode}`));

beforeEach(() => { term = new Terminal({ allowProposedApi: true }); mode = createPasteMode(); seen = []; });
afterEach(() => { mode.dispose(); term.dispose(); });

test('打开之前、历史还在重放时先等着；开关一到就放行，之后不用等', async () => {
  expect(hold('一')).toBe(true);
  mode.beforeClear(term);
  await write('\x1bc' + 'history\r\n'.repeat(50));
  expect(hold('二')).toBe(true);
  expect(seen).toEqual([]);
  await write(ON);
  expect(seen).toEqual(['一 answered true', '二 answered true']);
  expect(hold('三')).toBe(false);
});

test('重连后又重放一遍：重新等到开关再来', async () => {
  mode.beforeClear(term);
  await write('\x1bc' + ON);
  expect(hold('放完了')).toBe(false);
  mode.beforeClear(term);
  await write('\x1bc');
  expect(hold('又在放')).toBe(true);
  await write('history\r\n' + ON);
  expect(seen).toEqual(['又在放 answered true']);
});

test('慢网络上历史分几秒才放完：一直等到开关来', async () => {
  mode.beforeClear(term);
  await write('\x1bc');
  hold('行');
  for (let i = 0; i < 6; i++) { await write('history\r\n'); await sleep(500); }
  expect(seen).toEqual([]);
  await write(ON);
  expect(seen).toEqual(['行 answered true']);
});

test('放到一半连接没了：再打开之前仍然不知道', async () => {
  mode.beforeClear(term);
  await write('\x1bchistory\r\n');
  mode.disconnected();
  await sleep(QUIET_MS + 200);
  mode.reopening(term);
  expect(hold('行')).toBe(true);
  mode.beforeClear(term);
  await write('\x1bchistory\r\n' + ON);
  mode.reopening(term);
  expect(hold('下一行')).toBe(false);
  expect(seen).toEqual(['行 answered true']);
});

test('程序不用它：输出停了一会儿就按没开的发，一直在输出也不会一直等', async () => {
  mode.beforeClear(term);
  await write('\x1bc$ ');
  hold('行');
  await sleep(QUIET_MS - 300);
  expect(seen).toEqual([]);
  await sleep(400);
  expect(seen).toEqual(['行 answered false']);

  mode.beforeClear(term);
  hold('下一行');
  const started = Date.now();
  while (seen.length < 2) { await write('tick\r\n'); await sleep(200); }
  expect(seen[1]).toBe('下一行 answered false');
  expect(Date.now() - started).toBeGreaterThan(LONGEST_MS - 300);
}, 20_000);

test('打开之后什么也没来：也不会一直扣着', () => {
  vi.useFakeTimers();
  mode.reopening(term);
  hold('行');
  vi.advanceTimersByTime(LONGEST_MS - 1);
  expect(seen).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(seen).toEqual(['行 answered false']);
  vi.useRealTimers();
});

test('等的时候连接没了：不发，只说一次', async () => {
  hold('行');
  mode.disconnected();
  mode.beforeClear(term);
  await write('\x1bc' + ON);
  expect(seen).toEqual(['行 lost false']);
});
