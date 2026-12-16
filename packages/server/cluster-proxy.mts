// packages/server/cluster-proxy.mts
// 多入口 relay（docs/multi-relay.md 第 5 节）：不是主的节点把浏览器和开发机的请求原样转给主。
// 转发本身在 lib/http-proxy.mts（开发机自带的入口也用它）；这里只加上 x-hare-cluster-via，
// 主据此知道请求是经哪台入口来的；已经带着它的请求不再转（防止两台互相转成环）。
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import * as proxy from '../../lib/http-proxy.mts';

export { rejectUpgrade, unavailable } from '../../lib/http-proxy.mts';

export const VIA_HEADER = 'x-hare-cluster-via';

export interface ProxyTarget { url: string; selfId: string }

export function isForwarded(req: http.IncomingMessage): boolean {
  return req.headers[VIA_HEADER] !== undefined;
}

/** 把一个 HTTP 请求转给主，主的响应原样回给浏览器。主连不上回 502。 */
export function proxyHttp(target: ProxyTarget, req: http.IncomingMessage, res: http.ServerResponse): void {
  proxy.proxyHttp({ url: target.url, setHeaders: { [VIA_HEADER]: target.selfId } }, req, res);
}

/** WebSocket 升级：连主、把升级请求（加上 via 头）写过去，然后双向对拷。 */
export function proxyUpgrade(target: ProxyTarget, req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
  proxy.proxyUpgrade({ url: target.url, setHeaders: { [VIA_HEADER]: target.selfId } }, req, socket, head);
}
