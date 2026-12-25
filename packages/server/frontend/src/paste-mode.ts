// 输入框里的几行字怎么发，要看程序开没开 bracketed paste（terminal-io.js 的 formatTextBlock）：猜错了，每个换行都成了回车，
// 一段话被拆成几条提交。刚打开的终端还不知道：开发机从头重放历史，这个开关排在历史后面才到，
// 直连不通时光是等打开就要一两秒。所以几行字先扣在输入框里，知道了再发。
import type { Terminal } from '@xterm/xterm';
import type { CheckOutcome, Settle } from './awaited-replies';

/** 输出停了这么久还没开，就是程序不用它。慢网络上历史要分几秒才放完，所以不从重放开始算 */
export const QUIET_MS = 2000;
/** 程序一直在输出，或者什么也没来：到这时就不再等 */
export const LONGEST_MS = 10_000;

export function createPasteMode() {
  let known = false;
  let waiting: Settle[] = [];
  let stop = () => {};
  const settle = (outcome: CheckOutcome) => {
    const lines = waiting;
    waiting = [];
    for (const line of lines) line(outcome);
  };
  const learn = () => { stop(); known = true; settle('answered'); };
  function wait() {
    stop();
    known = false;
    const longest = setTimeout(learn, LONGEST_MS);
    stop = () => clearTimeout(longest);
  }
  return {
    /** 要重新打开了，历史会再放一遍。上次只放了一半的，看到的「没开」不算数 */
    reopening(term: Terminal | null) { if (!term?.modes.bracketedPasteMode) wait(); },
    /** 清屏之前调：历史从这里开始重放 */
    beforeClear(term: Terminal) {
      wait();
      const longest = stop;
      let quiet: ReturnType<typeof setTimeout>;
      const parsed = term.onWriteParsed(() => {
        clearTimeout(quiet);
        if (term.modes.bracketedPasteMode) learn();
        else quiet = setTimeout(learn, QUIET_MS);
      });
      stop = () => { longest(); clearTimeout(quiet); parsed.dispose(); };
    },
    /** 还不知道：返回 true，有了结局调一次 line */
    whenKnown: (line: Settle) => !known && !!waiting.push(line),
    /** 连接没了，扣着的不等了 */
    disconnected: () => settle('lost'),
    dispose: () => stop(),
  };
}
