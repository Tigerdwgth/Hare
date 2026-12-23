// 断线期间在终端里敲的字：先存进一个小缓冲区，连回来、终端在新连接上重新打开之后按原顺序发出去。
// 桌面版 TerminalPanel 与手机版 MobileTerminal（「⌨ 直连」模式）共用。
//
// - 只接 xterm 的按键输入（term.onData）。输入框、粘贴、工具条照旧：发不出去就返回 false，文字留在原处。
// - xterm 自己生成的上报（焦点进出、鼠标点击 / 滚轮）不进缓冲：重连后补发它们，程序会以为用户刚点了哪里。
// - 上限 PENDING_INPUT_LIMIT 字节（UTF-8）。放不下时这一段和之后的输入都丢掉，直到缓冲发完 ——
//   宁可整段不发，也不能发出中间缺了一截的命令。
// - 会话已经结束就不存，存着的也丢掉：同名会话再建回来时是另一段对话，不能把旧的按键敲进去。
// - 顺序：缓冲里还有东西时，新敲的字排在后面，不会抢在旧的前面发出去。
// - 全屏程序（备用屏、没开鼠标上报）里滚轮会被 xterm 换成方向键从 term.onData 发出来，和真按键分不出来。
//   发不出去时由 allowWheel 挡掉这种滚轮（attachCustomWheelEventHandler），免得重连后把一串方向键补发进去。

import { useCallback, useLayoutEffect, useRef, useState } from 'react';

export const PENDING_INPUT_LIMIT = 4096;

/** 'empty' 没有积压；'queued' 有字在等连接；'full' 缓冲满了，之后的输入被丢掉 */
export type PendingInputState = 'empty' | 'queued' | 'full';

// 焦点上报 ESC[I / ESC[O；SGR 鼠标 ESC[<b;x;yM|m；X10 鼠标 ESC[M 加三个字节
// eslint-disable-next-line no-control-regex
const TERMINAL_REPORT = /^\x1b\[(?:[IO]|<\d+;\d+;\d+[Mm]|M[\s\S]{3})$/;

/** xterm 替程序生成的上报，而不是人敲的字 */
export function isTerminalReport(data: string): boolean {
  return TERMINAL_REPORT.test(data);
}

const encoder = new TextEncoder();

/** 存下的按键最后留下几个字（退格抵掉前一个，方向键、回车不算）。提示里写出来，免得看不到回显又打一遍 */
export function pendingCharCount(queue: readonly string[]): number {
  let count = 0;
  for (const text of queue) {
    if (text.startsWith('\x1b') && !text.startsWith('\x1b[200~')) continue;
    for (const ch of text.replace(/\x1b\[20[01]~/g, '')) {   // eslint-disable-line no-control-regex
      if (ch === '\x7f') count = Math.max(0, count - 1);
      else if (ch >= ' ') count += 1;
    }
  }
  return count;
}

/**
 * @param send 把一段输入发进 PTY，发不出去返回 false
 * @param isReady 现在能不能发：连接开着、开发机在线，而且这个终端已经在当前连接上重新打开（open_terminal 已发出）
 * @param ended 会话已经结束（或看不见了），不是在等重连
 * @returns input：xterm 的按键都交给它；flush：「可以发了」的时刻（连上、open_terminal 刚发出）调一次；
 *   allowWheel：xterm 的 attachCustomWheelEventHandler；state、count（存下几个字）：给提示用
 */
export function usePendingInput(send: (text: string) => boolean, isReady: () => boolean, ended: boolean) {
  const latest = useRef({ send, isReady, ended });
  useLayoutEffect(() => { latest.current = { send, isReady, ended }; });
  const queue = useRef<string[]>([]);
  const bytes = useRef(0);
  const full = useRef(false);
  const [state, setState] = useState<PendingInputState>('empty');
  const [count, setCount] = useState(0);

  if (ended && state !== 'empty') { setState('empty'); setCount(0); }
  useLayoutEffect(() => {
    if (!ended) return;
    queue.current = [];
    bytes.current = 0;
    full.current = false;
  }, [ended]);

  const flush = useCallback(() => {
    const { send: write, isReady: ready } = latest.current;
    if (!queue.current.length || !ready()) return;
    while (queue.current.length && write(queue.current[0])) queue.current.shift();
    if (queue.current.length) return;
    bytes.current = 0;
    full.current = false;
    setState('empty');
    setCount(0);
  }, []);

  const input = useCallback((text: string) => {
    const { send: write, isReady: ready } = latest.current;
    if (!queue.current.length && ready() && write(text)) return;
    if (latest.current.ended || isTerminalReport(text) || full.current) return;
    const size = encoder.encode(text).length;
    if (bytes.current + size > PENDING_INPUT_LIMIT) {
      full.current = true;
      setState('full');
      return;
    }
    queue.current.push(text);
    bytes.current += size;
    setState('queued');
    setCount(pendingCharCount(queue.current));
    flush();
  }, [flush]);

  const allowWheel = useCallback((term: { buffer: { active: { type: string } } }) => (
    latest.current.isReady() || term.buffer.active.type !== 'alternate'
  ), []);

  return { input, flush, allowWheel, state, count };
}
