// 每条 relay 连接上还没收到的大件：发出去的上传在等回执，要来的文件、目录还没到。
// 一条 WebSocket 消息收全之前页面看不到任何动静，后面的消息也都排着，所以探测死连接时要等得更久（relay-reconnect.ts）。
// 请求方自己等到超时、组件卸载都不算完：那条消息可能正收到一半。只有回话到了才勾掉。

const awaited = new WeakMap<object, Set<unknown>>();

/** @param id 请求里的 requestId 或 uploadId，回话原样带回 */
export function expectReply(socket: object, id: string): void {
  const ids = awaited.get(socket);
  if (ids) ids.add(id);
  else awaited.set(socket, new Set([id]));
}

export function replyArrived(socket: object, msg: { requestId?: unknown; uploadId?: unknown }): void {
  awaited.get(socket)?.delete(msg.requestId ?? msg.uploadId);
}

export function awaitsReply(socket: object): boolean {
  return !!awaited.get(socket)?.size;
}

/** 查问的结局。lost：没等到回话连接就断了；left：是页面自己断开的（省电、退出登录），不能当成没送到 */
export type CheckOutcome = 'answered' | 'lost' | 'left';

/** 一条连接上的查问。回话不带编号，但两头都按先后处理：第 n 句回话答的就是第 n 次查问，也说明排在它前面的都收到了。 */
export function createChecks() {
  let asked = 0, answered = 0;
  let waiting: { check: number; settle: (outcome: CheckOutcome) => void }[] = [];
  function settle(upTo: number, outcome: CheckOutcome) {
    const due = waiting.filter(({ check }) => check <= upTo);
    waiting = waiting.filter(({ check }) => check > upTo);
    for (const entry of due) entry.settle(outcome);
  }
  return {
    /** @returns 这次查问的编号 */
    ask: () => ++asked,
    last: () => asked,
    /** 第 check 次（不给就是最近一次）还没有回话 */
    pending: (check = asked) => answered < check,
    /** 最近一次查问有结局时调一次 */
    wait(callback: (outcome: CheckOutcome) => void) { waiting.push({ check: asked, settle: callback }); },
    answer() {
      if (answered === asked) return;   // 别处问的，不是答这里的
      answered += 1;
      settle(answered, 'answered');
    },
    end(outcome: CheckOutcome) { settle(asked, outcome); },
  };
}
