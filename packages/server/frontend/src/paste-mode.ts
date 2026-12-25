// 输入框里的几行字怎么发，要看程序开没开 bracketed paste（terminal-io.js 的 formatTextBlock）：猜错了，每个换行都成了回车，
// 一段话被拆成几条提交。刚打开的终端还不知道：开发机从头重放历史，这个开关排在历史后面才到，
// 直连不通时光是等打开就要一两秒。所以几行字先扣在输入框里，知道了再发。
import type { Terminal } from '@xterm/xterm';
import type { CheckOutcome, Settle } from './awaited-replies';

/** 重放开始这么久还没开，就是程序不用它 */
export const REPLAY_MS = 2000;

export function createPasteMode() {
  let known = false;
  let waiting: Settle[] = [];
  let stop = () => {};
  const settle = (outcome: CheckOutcome) => {
    const lines = waiting;
    waiting = [];
    for (const line of lines) line(outcome);
  };
  return {
    /** 清屏之前调：历史要从头重放 */
    beforeClear(term: Terminal) {
      stop();
      known = false;
      const learn = () => { stop(); known = true; settle('answered'); };
      const timer = setTimeout(learn, REPLAY_MS);
      const parsed = term.onWriteParsed(() => { if (term.modes.bracketedPasteMode) learn(); });
      stop = () => { clearTimeout(timer); parsed.dispose(); };
    },
    /** 还不知道：返回 true，有了结局调一次 line */
    whenKnown: (line: Settle) => !known && !!waiting.push(line),
    /** 连接没了，扣着的不等了 */
    disconnected: () => settle('lost'),
    dispose: () => stop(),
  };
}
