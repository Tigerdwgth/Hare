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
