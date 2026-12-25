// 每条连接上还没收到的大件：发出去的上传、一大段文字在等回执，要来的文件、目录还没到。
// 一条 WebSocket 消息收全之前页面看不到任何动静，后面的消息也都排着，所以探测死连接时要等得更久（relay-reconnect.ts）。
// 请求方自己等到超时、组件卸载都不算完：那条消息可能正收到一半。只有回话到了才勾掉。

/** 有大件时，连接这么久没有动静才判死 */
export const BUSY_TIMEOUT_MS = 30_000;
/** 没发完的不到这么多，一转眼就交给系统了，不算大件 */
export const LARGE_SEND_BYTES = 64 * 1024;
/** 慢网络按每毫秒发出这么多算（8 KB/s）。bufferedAmount 看不出进度：几百 KB 一交给系统它就是 0，其实还在路上 */
const SLOW_BYTES_PER_MS = 8;

/** 每个回执最多等多久 */
const awaited = new WeakMap<object, Map<unknown, number>>();

/**
 * @param id 请求里的 requestId 或 uploadId，回话原样带回
 * @param bytes 一大段文字连同排在它前面的有多少：按慢网络发完要多久，就多等多久；最多多等两分钟，relay 自己也只等 150 秒
 */
export function expectReply(socket: object, id: string, bytes = 0): void {
  const ids = awaited.get(socket) ?? new Map<unknown, number>();
  awaited.set(socket, ids.set(id, BUSY_TIMEOUT_MS + Math.min(bytes / SLOW_BYTES_PER_MS, 120_000)));
}

export function replyArrived(socket: object, msg: { requestId?: unknown; uploadId?: unknown }): void {
  awaited.get(socket)?.delete(msg.requestId ?? msg.uploadId);
}

/** 有大件时这条连接最多安静多久；没有就是 0 */
export const replyTimeout = (socket: object) => Math.max(0, ...awaited.get(socket)?.values() ?? []);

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
