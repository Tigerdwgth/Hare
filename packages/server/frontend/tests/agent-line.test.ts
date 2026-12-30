// What Codex accepts was found out with the real program (0.179, full screen and --no-alt-screen): letters that come
// fast count as a paste, and Enter right after them only starts a new line; Ctrl+C ends it when it is idle.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { agentLine, continueLine, EMPTY_BOX, sendAgentCommand } from '../src/agent-line';
import { INTERRUPT_DELAY_MS } from '../src/slash-commands';

const pasted = (text: string) => `\x1b[200~${text}\x1b[201~`;

describe('a line for an agent', () => {
  test('Codex gets every line as a paste, also before the page knows that it takes them', () => {
    for (const known of [true, false]) {
      expect(agentLine('看一下测试', known, 'codex')).toBe(pasted('看一下测试'));
      expect(agentLine('/status', known, 'codex')).toBe(pasted('/status'));
      expect(agentLine('a\nb', known, 'codex')).toBe(pasted('a\rb'));
    }
    expect(agentLine('a\x1b[201~\x03', true, 'codex')).toBe(pasted('a\x03'));
    expect(continueLine('codex')).toBe(`${pasted('继续')}\r`);
  });

  test('others get one line as typed', () => {
    for (const harness of ['claude', 'agy', 'shell', undefined]) {
      expect(agentLine('ls -la', true, harness)).toBe('ls -la');
      expect(agentLine('a\nb', true, harness)).toBe(pasted('a\rb'));
      expect(agentLine('a\nb', false, harness)).toBe('a\rb');
      expect(continueLine(harness)).toBe('继续\r');
    }
  });
});

describe('a command for an agent', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const sentTo = (harness: string) => {
    const sent: string[] = [];
    sendAgentCommand(text => sent.push(text), '/clear', harness);
    const first = [...sent];
    vi.advanceTimersByTime(INTERRUPT_DELAY_MS);
    return { first, sent };
  };

  test('Codex never gets Ctrl+C: Esc, then its unsent words go, then the command', () => {
    expect(sentTo('codex')).toEqual({ first: ['\x1b'], sent: ['\x1b', `${EMPTY_BOX}${pasted('/clear')}\r`] });
  });

  test('Claude Code gets Ctrl+C and the command', () => {
    expect(sentTo('claude')).toEqual({ first: ['\x03'], sent: ['\x03', '/clear\r'] });
  });
});
