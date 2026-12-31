// lib/http-proxy.mts
// 把一个 HTTP 请求 / WebSocket 升级原样转给另一台 relay。两处在用：
//   - relay 集群里不是主的节点转给主（packages/server/cluster-proxy.mts，加上 x-hare-cluster-via）；
//   - 开发机 daemon 自带的 Dashboard 入口转给 relay（lib/relay-entry.mts，docs/multi-relay.md 第 7 节）。
//
// HTTP 逐个请求转发；WebSocket 在升级请求到达时直接和目标建一条 TCP（或 TLS）连接，把升级请求原样写过去，
// 之后两边字节对拷 —— 握手、鉴权、心跳、关闭帧都由目标和对端自己处理，这里不解析任何一帧。
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';

/** 转发时带上转给的是哪个地址：relay 据此知道自己的地址，经别处打开的页面的网址不是它（packages/server/index.js 签发邀请码）。 */
export const RELAY_HEADER = 'x-hare-relay';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
/**
 * 请求这一侧留着 transfer-encoding：请求体到哪里为止全靠它。Node 只给 POST、PUT 这些自己补分块，GET、DELETE 的请求体会裸着写进
 * 通往目标的长连接，被当成下一个请求来答，此后这条连接上别人的回答全部错开一位。
 */
const REQUEST_ONLY = 'transfer-encoding';

export interface ProxyOptions {
  /** 目标：http(s)://主机:端口 */
  url: string;
  /** 额外设置的请求头（同名的原请求头被替换）。键用小写。 */
  setHeaders?: Record<string, string>;
  /** https 目标的证书选项（自签 / 内网 CA，见 lib/relay-http.mts 的 relayTlsOptions） */
  tls?: tls.ConnectionOptions;
}

/** 地址里的主机。IPv6 去掉方括号：连接时要的是裸地址。 */
export const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '');

function forwardHeaders(req: http.IncomingMessage, setHeaders: Record<string, string>): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if ((k === REQUEST_ONLY || !HOP_BY_HOP.has(k)) && v !== undefined) out[k] = v;
  }
  return { ...out, ...setHeaders };
}

/** 转发途中没有可用的 relay（正在选主 / 目标连不上）：502 / 503，前端和 daemon 都会自己重试。 */
export function unavailable(res: http.ServerResponse, status = 503): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '2' });
  res.end(JSON.stringify({ code: 'relay_switching', error: '正在切换 relay，稍等几秒会自动连上' }));
}

/**
 * 拒绝一个 WebSocket 升级：回一个空的 HTTP 应答，发完就关（5xx 带 Retry-After）。
 * upgrade 事件里拿到的 socket 没有 error 监听，对端这时候断开会让整个进程退出，所以先挂上一个。
 */
export function rejectUpgrade(socket: Duplex, status = 503): void {
  socket.on('error', () => {});
  socket.once('finish', () => socket.destroy());
  const retry = status >= 500 ? 'Retry-After: 2\r\n' : '';
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n${retry}Connection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** 把一个 HTTP 请求转给目标，目标的响应原样回给浏览器。目标连不上回 502。 */
export function proxyHttp(target: ProxyOptions, req: http.IncomingMessage, res: http.ServerResponse): void {
  const base = new URL(target.url);
  const secure = base.protocol === 'https:';
  const host = hostOf(base);
  const upstream = (secure ? https : http).request({
    protocol: base.protocol, hostname: host, port: base.port, method: req.method, path: req.url,
    headers: forwardHeaders(req, { [RELAY_HEADER]: base.origin, ...target.setHeaders }),
    // 证书按目标的名字核对。不给的话 Node 用转过去的 Host 头，那是浏览器打开的名字；目标是 IP 时要给空串
    ...(secure ? { servername: net.isIP(host) ? '' : host, ...target.tls } : {}),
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

/** WebSocket 升级：连目标、把升级请求（按 setHeaders 改过头）写过去，然后双向对拷。 */
export function proxyUpgrade(target: ProxyOptions, req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
  const base = new URL(target.url);
  const secure = base.protocol === 'https:';
  const host = hostOf(base);
  const port = Number(base.port) || (secure ? 443 : 80);
  const upstream: net.Socket = secure
    ? tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ...target.tls })
    : net.connect({ host, port });
  const set = target.setHeaders || {};
  const lines = [`${req.method} ${req.url} HTTP/1.1`];
  const raw = req.rawHeaders;
  for (let i = 0; i < raw.length; i += 2) {
    if (!((raw[i] as string).toLowerCase() in set)) lines.push(`${raw[i]}: ${raw[i + 1]}`);
  }
  for (const [k, v] of Object.entries(set)) lines.push(`${k}: ${v}`);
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
