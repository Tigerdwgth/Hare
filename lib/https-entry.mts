// lib/https-entry.mts
// 强制 https（docs/multi-relay.md 第 5 节）：配了 server.httpsEntry（或 HARE_HTTPS_ENTRY）的入口，浏览器用 http 打开页面时跳到
// 对应的 https 地址，路径和查询串原样带过去。relay（packages/server/index.js）和开发机自带的入口（lib/relay-entry.mts）共用。
//
// https 由 `tailscale serve` 终止，它转进来时带 X-Forwarded-Proto: https。只跳「浏览器打开页面」：
// 开发机的 WebSocket、hare 命令行、集群同步仍用 http 地址（都在 tailnet 里，链路本身是加密的），跳了它们会断。
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { TLSSocket } from 'node:tls';

/** 配置里的 https 来源；空 = 没配。带路径、不是 https 都算配错，启动时就报出来。 */
export function httpsOrigin(value: unknown, name: string): string | null {
  if (value === '' || value === undefined) return null;
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || url.protocol !== 'https:' || url.href !== url.origin + '/') {
    throw new Error(`${name} must be an HTTPS origin, e.g. https://relay.example.com`);
  }
  return url.origin;
}

export function httpsEntry(server: { httpsEntry?: unknown }): string | null {
  return httpsOrigin(process.env.HARE_HTTPS_ENTRY ?? server.httpsEntry, 'HARE_HTTPS_ENTRY / server.httpsEntry');
}

/**
 * 只监听 tailnet 地址的入口，再在 127.0.0.1 上听一份给 `tailscale serve` 转：macOS 上它转不到本机自己的 tailnet 地址。
 * 端口和 https 地址的一样，不用入口自己的端口：回环上的 3000 留给这台机器上的开发服务器。
 * 已经包含回环（0.0.0.0 / 127.0.0.1）的不用。听不上只记日志，http 入口照常。
 */
export function listenLoopback(origin: string | null, host: string, create: () => Server, log: (line: string) => void): Server | null {
  if (!origin || ['0.0.0.0', '::', '127.0.0.1', 'localhost'].includes(host)) return null;
  const port = Number(new URL(origin).port || 443);
  const server = create();
  server.on('error', (e) => log(`https 入口 ${origin} 用的 127.0.0.1:${port} 听不上：${e.message}`));
  return server.listen(port, '127.0.0.1');
}

/** http 打开的页面跳到 https；跳了返回 true。 */
export function redirectToHttps(origin: string | null, req: IncomingMessage, res: ServerResponse): boolean {
  if (!origin || (req.method !== 'GET' && req.method !== 'HEAD')) return false;
  if ((req.socket as TLSSocket).encrypted || req.headers['x-forwarded-proto'] === 'https') return false;
  if (!req.url?.startsWith('/') || req.url.startsWith('/api/') || !req.headers.accept?.includes('text/html')) return false;
  // 不用 301：浏览器会一直记着，以后想退回 http 就退不回来
  res.writeHead(302, { location: origin + req.url, 'cache-control': 'no-store' }).end();
  return true;
}
