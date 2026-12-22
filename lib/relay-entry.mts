// lib/relay-entry.mts
// 开发机自带的 Dashboard 入口（docs/multi-relay.md 第 7 节）：daemon 在本机的 tailnet 地址上开一个 HTTP 端口
// （默认 7383），浏览器打开 http://<这台机器>:7383 就是完整的 Dashboard —— 页面、接口、WebSocket 全部原样转给
// daemon 此刻连着的那台 relay（集群里任意一台都行：不是主的会再转给主）。
//
// 入口不存任何数据、不需要集群密钥：登录、权限全在 relay。它只是「哪台开发机能连上 relay，哪台就能当入口」。
// 本机自己就跑着 relay 节点时（它本来就是入口）不开，免得和 relay 抢端口。
import http from 'node:http';
import os from 'node:os';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type tls from 'node:tls';
import { tailnetAddress } from './direct-terminal.mts';
import { listenLoopback, redirectToHttps } from './https-entry.mts';
import { proxyHttp, proxyUpgrade, rejectUpgrade, unavailable } from './http-proxy.mts';

export interface RelayEntryConfig {
  /** false = 不开入口。默认开（只在本机有 tailnet 地址时） */
  enabled?: boolean;
  /** 监听地址。默认本机的 tailnet IPv4；没有就不开 */
  host?: string;
  /** 端口。默认 7383：不用 3000 —— Linux 上占着「tailnet IP:3000」会让开发服务器绑不上 0.0.0.0:3000 */
  port?: number;
}

export const DEFAULT_ENTRY_PORT = 7383;

/** ws(s)://主机:端口/路径 → http(s)://主机:端口；不合法返回 null。 */
export function httpOrigin(wsUrl: string | null | undefined): string | null {
  if (!wsUrl) return null;
  let u: URL;
  try { u = new URL(wsUrl); } catch { return null; }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return null;
  return `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`;
}

/** 本机所有网卡地址（含 127.0.0.1 / ::1）。 */
export function localAddresses(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): Set<string> {
  const out = new Set<string>(['localhost']);
  for (const list of Object.values(ifaces)) for (const a of list || []) out.add(a.address);
  return out;
}

/** relay 地址（ws(s):// 或 http(s)://）里有没有一台就在本机：有的话本机已经是入口，不必再开。 */
export function runsRelayLocally(relayUrls: readonly string[], local: Set<string> = localAddresses()): boolean {
  return relayUrls.some((raw) => {
    try {
      const host = new URL(raw).hostname.replace(/^\[|\]$/g, '');
      return local.has(host);
    } catch { return false; }
  });
}

export interface RelayEntryOptions {
  /** Tailcat 入口在转发前接管自己的共享连接。 */
  upgrade?: (req: http.IncomingMessage, socket: Duplex, head: Buffer) => boolean;
  /** 现在该转给哪台 relay（http(s)://主机:端口）；null = 还没有（请求回 503，浏览器自己重试） */
  target: () => string | null;
  /** https relay 的证书选项（与 daemon 连 relay 用同一份，lib/relay-http.mts） */
  tls?: tls.ConnectionOptions;
  /** 配了就把 http 打开的页面跳到这个 https 来源（lib/https-entry.mts） */
  httpsPage?: string | null;
}

export class RelayEntry {
  readonly #opts: RelayEntryOptions;
  #server: http.Server | null = null;
  #loopback: http.Server | null = null;
  /** 正在对拷的 WebSocket：入口关掉时一起断开 */
  readonly #sockets = new Set<Duplex>();
  url: string | null = null;

  constructor(opts: RelayEntryOptions) {
    this.#opts = opts;
  }

  /** 开始监听，返回入口地址。本机不在 tailnet 里（又没指定 host）返回 null、什么也不开。 */
  async listen(cfg: RelayEntryConfig = {}): Promise<string | null> {
    const host = cfg.host || tailnetAddress();
    if (!host) return null;
    const server = this.#create();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.port ?? DEFAULT_ENTRY_PORT, host, () => { server.off('error', reject); resolve(); });
    });
    this.#server = server;
    const { port } = server.address() as AddressInfo;
    this.#loopback = listenLoopback(this.#opts.httpsPage ?? null, host, () => this.#create(), console.error);
    this.url = `http://${host.includes(':') ? `[${host}]` : host}:${port}/`;
    return this.url;
  }

  #create(): http.Server {
    const server = http.createServer((req, res) => {
      if (redirectToHttps(this.#opts.httpsPage ?? null, req, res)) return;
      const url = this.#target();
      if (url) proxyHttp({ url, tls: this.#opts.tls }, req, res);
      else unavailable(res);
    });
    server.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      if (this.#opts.upgrade?.(req, socket, head)) return;
      const url = this.#target();
      if (!url) { rejectUpgrade(socket); return; }
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
      proxyUpgrade({ url, tls: this.#opts.tls }, req, socket, head);
    });
    return server;
  }

  /** 集群里任意一台 relay 都能接（不是主的会转给主），所以 daemon 换了 relay 时已经连着的 WebSocket 不用断。 */
  #target(): string | null {
    return this.#opts.target();
  }

  close(): void {
    for (const s of this.#sockets) s.destroy();
    this.#sockets.clear();
    this.#server?.close();
    this.#loopback?.close();
    this.#server = this.#loopback = null;
  }
}
