// 每条连接上还没收到的大件：发出去的上传、一大段文字在等回执，要来的文件、目录还没到。
// 一条 WebSocket 消息收全之前页面看不到任何动静，后面的消息也都排着，所以探测死连接时要等得更久（relay-reconnect.ts）。
// 请求方自己等到超时、组件卸载都不算完：那条消息可能正收到一半。只有回话到了才勾掉。

/** 有大件时，连接这么久没有动静才判死 */
export const BUSY_TIMEOUT_MS = 30_000;
/** 没发完的不到这么多，一转眼就交给系统了，不算大件 */
export const LARGE_SEND_BYTES = 64 * 1024;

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

/**
 * 查问的结局。lost：没等到回话连接就断了；left：是页面自己断开的（省电、退出登录），
 * 或者这条连接问不出来，不能当成没送到
 */
export type CheckOutcome = 'answered' | 'lost' | 'left';

export type Settle = (outcome: CheckOutcome) => void;

/** 一条连接上的查问。回话不带编号，但两头都按先后处理：第 n 句回话答的就是第 n 次查问，也说明排在它前面的都收到了。 */
export function createChecks() {
  /** 还没回话的，先问的在前；每次查问就是等它结局的那些人 */
  let asked: Settle[][] = [];
  return {
    ask() {
      const waiting: Settle[] = [];
      asked.push(waiting);
      return waiting;
    },
    pending: () => asked,
    /** @returns false = 没有在等的，这句是别处问来的 */
    answer() {
      const waiting = asked.shift();
      waiting?.forEach(settle => settle('answered'));
      return !!waiting;
    },
    end(outcome: CheckOutcome) {
      const lost = asked;
      asked = [];
      for (const settle of lost.flat()) settle(outcome);
    },
  };
}
