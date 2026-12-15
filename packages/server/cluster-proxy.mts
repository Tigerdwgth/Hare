// packages/server/cluster-proxy.mts
// 多入口 relay（docs/multi-relay.md 第 5 节）：不是主的节点把浏览器和开发机的请求原样转给主。
//
// HTTP 逐个请求转发；WebSocket 在升级请求到达时直接和主建一条 TCP（或 TLS）连接，把升级请求原样写过去，
// 之后两边字节对拷 —— 握手、鉴权、心跳、关闭帧都由主和对端自己处理，这里不解析任何一帧。
// 带上 x-hare-cluster-via，主据此知道请求是经哪台入口来的；已经带着它的请求不再转（防止两台互相转成环）。
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';

export const VIA_HEADER = 'x-hare-cluster-via';
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

export interface ProxyTarget { url: string; selfId: string }

function forwardHeaders(req: http.IncomingMessage, selfId: string): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k) && v !== undefined) out[k] = v;
  }
  out[VIA_HEADER] = selfId;
  return out;
}

export function isForwarded(req: http.IncomingMessage): boolean {
  return req.headers[VIA_HEADER] !== undefined;
}

/** 把一个 HTTP 请求转给主，主的响应原样回给浏览器。主连不上回 502。 */
export function proxyHttp(target: ProxyTarget, req: http.IncomingMessage, res: http.ServerResponse): void {
  const base = new URL(target.url);
  const lib = base.protocol === 'https:' ? https : http;
  const upstream = lib.request({
    protocol: base.protocol, hostname: base.hostname, port: base.port, method: req.method, path: req.url,
    headers: forwardHeaders(req, target.selfId),
  }, (up) => {
    const headers: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(up.headers)) if (!HOP_BY_HOP.has(k) && v !== undefined) headers[k] = v;
    res.writeHead(up.statusCode || 502, headers);
    up.pipe(res);
    up.on('error', () => res.destroy());
  });
  upstream.on('error', () => {
    if (!res.headersSent) unavailable(res, 502);
    else res.destroy();
  });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

/** 没有主可转（正在选主 / 主刚失联）：502 / 503，前端和 daemon 都会自己重试。 */
export function unavailable(res: http.ServerResponse, status = 503): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '2' });
  res.end(JSON.stringify({ code: 'relay_switching', error: '正在切换 relay，稍等几秒会自动连上' }));
}

export function rejectUpgrade(socket: Duplex, status = 503): void {
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nRetry-After: 2\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** WebSocket 升级：连主、把升级请求（加上 via 头）写过去，然后双向对拷。 */
export function proxyUpgrade(target: ProxyTarget, req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
  const base = new URL(target.url);
  const secure = base.protocol === 'https:';
  const port = Number(base.port) || (secure ? 443 : 80);
  const upstream: net.Socket = secure
    ? tls.connect({ host: base.hostname, port, servername: net.isIP(base.hostname) ? undefined : base.hostname })
    : net.connect({ host: base.hostname, port });
  const lines = [`${req.method} ${req.url} HTTP/1.1`];
  const raw = req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    if ((raw[i] as string).toLowerCase() !== VIA_HEADER) lines.push(`${raw[i]}: ${raw[i + 1]}`);
  }
  lines.push(`${VIA_HEADER}: ${target.selfId}`);
  const fail = () => { upstream.destroy(); socket.destroy(); };
  upstream.once(secure ? 'secureConnect' : 'connect', () => {
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => {
    if (socket.writable && upstream.bytesRead === 0) rejectUpgrade(socket, 502);
    else socket.destroy();
  });
  socket.on('error', fail);
  upstream.on('close', () => socket.destroy());
  socket.on('close', () => upstream.destroy());
}
