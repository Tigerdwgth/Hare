// 断线输入缓冲（src/pending-input.ts）：「哪些不是人敲的字」的判定（重连后补发会让程序以为用户刚点了哪里），
// 以及断线时备用屏滚轮的拦截。
import { describe, test, expect } from 'vitest';
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { pendingCharCount, isTerminalReport, usePendingInput, PENDING_INPUT_LIMIT } from '../src/pending-input';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('isTerminalReport', () => {
  test('焦点进出、SGR 鼠标、X10 鼠标都算上报', () => {
    expect(isTerminalReport('\x1b[I')).toBe(true);
    expect(isTerminalReport('\x1b[O')).toBe(true);
    expect(isTerminalReport('\x1b[<0;12;5M')).toBe(true);
    expect(isTerminalReport('\x1b[<64;1;1m')).toBe(true);
    expect(isTerminalReport('\x1b[M !!')).toBe(true);
  });

  test('人敲的字、方向键、粘贴的一大段都不算', () => {
    expect(isTerminalReport('ls')).toBe(false);
    expect(isTerminalReport('\x1b[A')).toBe(false);
    expect(isTerminalReport('\x1b[200~echo hi\x1b[201~')).toBe(false);
    expect(isTerminalReport('\x1b')).toBe(false);
  });

  test('上限 4KB', () => {
    expect(PENDING_INPUT_LIMIT).toBe(4096);
  });
});

describe('allowWheel：断线时备用屏里的滚轮不放行（xterm 会把它换成方向键）', () => {
  test('真 xterm：主屏随便滚；备用屏只在能发的时候放行', async () => {
    const term = new Terminal({ allowProposedApi: true });
    let ready = false;
    type Allow = (t: typeof term) => boolean;
    const probe: { allow?: Allow } = {};
    const keep = (allow: Allow) => { probe.allow = allow; };
    function Probe({ onAllow }: { onAllow: (allow: Allow) => void }) {
      const { allowWheel } = usePendingInput(() => true, () => ready, false);
      useLayoutEffect(() => { onAllow(allowWheel); }, [onAllow, allowWheel]);
      return null;
    }
    const root = createRoot(document.createElement('div'));
    act(() => root.render(<Probe onAllow={keep} />));
    expect(probe.allow!(term)).toBe(true);
    await new Promise<void>(resolve => term.write('\x1b[?1049h', resolve));
    expect(term.buffer.active.type).toBe('alternate');
    expect(probe.allow!(term)).toBe(false);
    ready = true;
    expect(probe.allow!(term)).toBe(true);
    act(() => root.unmount());
    term.dispose();
  });
});

test('暂存了几个字：退格抵掉前一个，方向键和回车不算，粘贴只算内容', () => {
  expect(pendingCharCount([])).toBe(0);
  expect(pendingCharCount(['你', '好', 'a'])).toBe(3);
  expect(pendingCharCount(['你好', '\x7f', '\x1b[D', '\r'])).toBe(1);
  expect(pendingCharCount(['\x7f', '\x7f', 'a'])).toBe(1);
  expect(pendingCharCount(['\x1b[200~git status\x1b[201~'])).toBe(10);
});
