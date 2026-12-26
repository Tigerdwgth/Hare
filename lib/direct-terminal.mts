// lib/direct-terminal.mts
// 终端直连（docs/direct-terminal.md）在开发机这一端：daemon 在本机的 tailnet 地址上开一个 WebSocket 端口，
// 浏览器凭 relay 签的票（lib/direct-ticket.mts）订阅某个会话，终端输出直接推给它、它敲的键直接写进会话。
//
// 只有「输出」和「键盘输入」这两条热路径走这里。开终端、关终端、尺寸协商、权限判断仍然全在 relay：
// 浏览器照旧经 relay 发 open_terminal（带上订阅编号），relay 照旧给 daemon 发 pty_open、只是不再把这个浏览器的 pty_data 转给它；
// 观众走了 / 权限没了，relay 发 direct_close 让这里断开那条订阅。所以这里不需要知道用户是谁。
//
// 协议（JSON 文本帧）：
//   浏览器 → 这里  subscribe {subId, ticket} · unsubscribe {subId} · terminal_input {subId, data(base64)} · ping
//   这里 → 浏览器  subscribed {subId, sessionId} · subscribe_error {subId, code} · direct_closed {subId, code} · pong
//                  （浏览器发不了协议层 ping，换 Wi-Fi 后的死连接要靠这对应用层心跳尽快认出来，见 direct-terminal.ts）
//                  pty_data {machineId, sessionId, data(base64)}（与 relay 转发的同形，前端同一套代码接收）

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import type { AddressInfo, Socket } from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { verifyTicket, isDirectUrl, TICKET_TTL_MS } from './direct-ticket.mts';

export interface DirectTerminalConfig {
  /** false = 不开直连端口。默认开（只在本机有 tailnet 地址时） */
  enabled?: boolean;
  /** 监听地址。默认本机的 tailnet IPv4（100.64.0.0/10）；没有就不开 */
  host?: string;
  /** 端口。默认 0 = 系统分配（同一台物理机上跑两个 daemon 时不会撞） */
  port?: number;
  /** 报给 relay、让浏览器去连的地址。默认按监听地址与实际端口拼出来 */
  advertise?: string[];
  /** 页面是 https 时浏览器只能连 wss://：给了证书就用 TLS，地址用 hostname（证书上的名字） */
  tls?: { cert: string; key: string; hostname: string };
}

/** 单条浏览器消息的上限：一次粘贴几十 KB 的文本很常见，1 MB 足够，又不至于被一帧撑爆内存。 */
const MAX_PAYLOAD = 1024 * 1024;
/**
 * 心跳：这么久没回 pong、也没有收到任何字节的连接直接断掉（浏览器睡眠、断网后不会自己说再见）。
 * 慢网络发一大段文字时 pong 排在它后面，插不进一条消息的中间：字节还在来就不算断。
 */
const HEARTBEAT_MS = 20_000;
/** 一条连接里积着没发出去的字节超过这么多就断开（对端不读）；页面断了直连会退回 relay，从那里拿到新的屏幕。 */
const MAX_BUFFERED = 8 * 1024 * 1024;
/** 连上来这么久还没有凭票订阅成功过的连接断掉。页面是先拿到票才连的，连上就订阅。 */
const FIRST_SUBSCRIBE_MS = 10_000;
/**
 * 用过 / 被收回的订阅号记多久：票自签发起 TICKET_TTL_MS 内有效，收回总在签发之后，
 * 从收回时起再记两倍时长，两端时钟差几十秒也不会让旧票重新进场。
 */
const SPENT_TTL_MS = 2 * TICKET_TTL_MS;

/** 本机的 tailnet IPv4（Tailscale 的 100.64.0.0/10 地址）。 */
export function tailnetAddress(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string | null {
  for (const list of Object.values(ifaces)) {
    for (const addr of list || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      const [a, b] = addr.address.split('.').map(Number) as [number, number];
      if (a === 100 && b >= 64 && b <= 127) return addr.address;
    }
  }
  return null;
}

interface Subscription {
  subId: string;
  sessionId: string;
  socket: WebSocket;
}

interface ServerOptions {
  machineId: string;
  /** 把浏览器敲的字节写进会话（base64 原样给）；会话这边没开着就什么也不做 */
  write: (sessionId: string, base64: string) => void;
  now?: () => number;
  /** 多久没有订阅成功过就断开（测试用短的） */
  firstSubscribeMs?: number;
  heartbeatMs?: number;
}

interface IncomingMessage {
  type?: unknown;
  subId?: unknown;
  ticket?: unknown;
  data?: unknown;
}

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;

export class DirectTerminalServer {
  readonly #machineId: string;
  readonly #write: (sessionId: string, base64: string) => void;
  readonly #now: () => number;
  readonly #firstSubscribeMs: number;
  readonly #heartbeatMs: number;
  /** 当前与上一把签名密钥：daemon 重连 relay 时换钥匙，换的那一瞬间刚签出去的票仍然认 */
  #keys: string[] = [];
  /** relay 进程的编号：变了说明 relay 重启过，它记着的订阅全没了，这里的也一并作废 */
  #relayInstance: string | null = null;
  readonly #subs = new Map<string, Subscription>();
  readonly #bySession = new Map<string, Set<Subscription>>();
  /**
   * 票是一次性的：订阅号第一次订阅成功后记下是哪条连接，别的连接再拿这张票一律不认；
   * relay 收回（direct_close，可能比 subscribe 先到）的记成 null，谁来都不认。到期由心跳清掉。
   */
  readonly #spent = new Map<string, { socket: WebSocket | null; until: number }>();
  #server: http.Server | https.Server | null = null;
  #wss: WebSocketServer | null = null;
  #heartbeat: NodeJS.Timeout | null = null;
  readonly #alive = new WeakSet<WebSocket>();
  /** 每条连接底下的 TCP（TLS）连接，和上次心跳时它收到过多少字节 */
  readonly #received = new WeakMap<WebSocket, { net: Socket; bytes: number }>();
  /** 还没订阅成功过的连接 → 到点断开它的定时器。订阅过一次就摘掉：页面退订后会留着连接 30 秒等下一个终端 */
  readonly #unproven = new Map<WebSocket, NodeJS.Timeout>();
  urls: string[] = [];
  /** 实际监听的端口（配置里可以不写，由系统分配） */
  port = 0;

  constructor({ machineId, write, now = Date.now, firstSubscribeMs = FIRST_SUBSCRIBE_MS, heartbeatMs = HEARTBEAT_MS }: ServerOptions) {
    this.#machineId = machineId;
    this.#write = write;
    this.#now = now;
    this.#firstSubscribeMs = firstSubscribeMs;
    this.#heartbeatMs = heartbeatMs;
  }

  /** 开始监听；返回报给 relay 的地址。没有可监听的地址（本机不在 tailnet 里）返回空数组、什么也不开。 */
  async listen(cfg: DirectTerminalConfig = {}): Promise<string[]> {
    const host = cfg.host || tailnetAddress();
    if (!host) return [];
    const server = cfg.tls
      ? https.createServer({ cert: fs.readFileSync(cfg.tls.cert), key: fs.readFileSync(cfg.tls.key) })
      : http.createServer();
    server.on('request', (_req, res) => { res.writeHead(426, { 'content-type': 'text/plain' }).end('websocket only'); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.port ?? 0, host, () => { server.off('error', reject); resolve(); });
    });
    // 听上了才建：WebSocketServer 会把 server 的 error 再发一遍，那一份没人接，端口被占就会带走整个 daemon
    const wss = new WebSocketServer({ server, maxPayload: MAX_PAYLOAD, perMessageDeflate: false });
    wss.on('connection', (socket, req) => this.#accept(socket, req.socket));
    this.#server = server;
    this.#wss = wss;
    const { port } = server.address() as AddressInfo;
    this.port = port;
    const urlHost = cfg.tls ? cfg.tls.hostname : (host.includes(':') ? `[${host}]` : host);
    const urls = cfg.advertise?.length ? cfg.advertise : [`${cfg.tls ? 'wss' : 'ws'}://${urlHost}:${port}/`];
    this.urls = urls.filter(isDirectUrl);
    this.#heartbeat = setInterval(() => this.#beat(), this.#heartbeatMs);
    this.#heartbeat.unref();
    return this.urls;
  }

  /** relay 下发的签名密钥。relay 换了进程（instance 变了）：之前的订阅一律断开，浏览器会重新要票。 */
  setKey(key: string, instance: string): void {
    if (this.#relayInstance !== null && instance !== this.#relayInstance) this.#closeAll('relay_restarted');
    this.#relayInstance = instance;
    this.#keys = [key, ...this.#keys.filter(k => k !== key)].slice(0, 2);
  }

  /** 会话的一段输出（base64，已经过 pty-output-batcher 合批），推给订阅了它的浏览器。 */
  output(sessionId: string, base64: string): void {
    const subs = this.#bySession.get(sessionId);
    if (!subs?.size || !base64) return;
    const payload = JSON.stringify({ type: 'pty_data', machineId: this.#machineId, sessionId, data: base64 });
    for (const sub of subs) this.#send(sub.socket, payload);
  }

  /** relay 收回一条订阅（观众关了标签、断线、权限没了）。 */
  close(subId: string, code = 'closed'): void {
    this.#spent.set(subId, { socket: null, until: this.#now() + SPENT_TTL_MS });
    const sub = this.#subs.get(subId);
    if (!sub) return;
    this.#drop(sub);
    this.#reply(sub.socket, { type: 'direct_closed', subId, code });
  }

  /** 这个会话现在有几条直连订阅（测试与诊断用）。 */
  subscriberCount(sessionId: string): number {
    return this.#bySession.get(sessionId)?.size ?? 0;
  }

  async stop(): Promise<void> {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = null;
    for (const client of this.#wss?.clients ?? []) client.terminate();
    this.#subs.clear();
    this.#bySession.clear();
    this.#spent.clear();
    await new Promise<void>(resolve => { this.#wss ? this.#wss.close(() => resolve()) : resolve(); });
    await new Promise<void>(resolve => { this.#server ? this.#server.close(() => resolve()) : resolve(); });
    this.#wss = null;
    this.#server = null;
  }

  #accept(socket: WebSocket, net: Socket): void {
    this.#alive.add(socket);
    this.#received.set(socket, { net, bytes: net.bytesRead });
    this.#unproven.set(socket, setTimeout(() => socket.terminate(), this.#firstSubscribeMs));
    socket.on('pong', () => this.#alive.add(socket));
    socket.on('message', (raw, isBinary) => {
      if (isBinary) return;
      let msg: IncomingMessage | null = null;
      try { msg = JSON.parse(raw.toString()) as IncomingMessage; } catch { return; }
      if (msg && typeof msg === 'object') this.#handle(socket, msg);
    });
    socket.on('close', () => {
      this.#proven(socket);
      for (const sub of [...this.#subs.values()]) if (sub.socket === socket) this.#drop(sub);
    });
    socket.on('error', () => {});
  }

  #proven(socket: WebSocket): void {
    clearTimeout(this.#unproven.get(socket));
    this.#unproven.delete(socket);
  }

  #handle(socket: WebSocket, msg: IncomingMessage): void {
    if (msg.type === 'ping') {
      this.#alive.add(socket);
      this.#reply(socket, { type: 'pong' });
      return;
    }
    if (!isId(msg.subId)) return;
    const subId = msg.subId;
    if (msg.type === 'subscribe') {
      const ticket = this.#keys.map(key => verifyTicket(key, msg.ticket, this.#now())).find(Boolean);
      const spent = this.#spent.get(subId);
      const taken = this.#subs.get(subId);
      if (!ticket || ticket.machineId !== this.#machineId || ticket.subId !== subId
        || (spent && spent.socket !== socket) || (taken && taken.socket !== socket)) {
        this.#reply(socket, { type: 'subscribe_error', subId, code: 'ticket_invalid' });
        return;
      }
      this.#proven(socket);
      if (taken) this.#drop(taken);
      this.#spent.set(subId, { socket, until: this.#now() + SPENT_TTL_MS });
      const sub: Subscription = { subId, sessionId: ticket.sessionId, socket };
      this.#subs.set(subId, sub);
      let set = this.#bySession.get(sub.sessionId);
      if (!set) this.#bySession.set(sub.sessionId, set = new Set());
      set.add(sub);
      this.#reply(socket, { type: 'subscribed', subId, sessionId: sub.sessionId });
    } else if (msg.type === 'unsubscribe') {
      const sub = this.#subs.get(subId);
      if (sub?.socket === socket) this.#drop(sub);
    } else if (msg.type === 'terminal_input') {
      const sub = this.#subs.get(subId);
      if (sub?.socket !== socket || typeof msg.data !== 'string' || !msg.data) return;
      this.#write(sub.sessionId, msg.data);
    }
  }

  #drop(sub: Subscription): void {
    if (this.#subs.get(sub.subId) === sub) this.#subs.delete(sub.subId);
    const set = this.#bySession.get(sub.sessionId);
    set?.delete(sub);
    if (set && !set.size) this.#bySession.delete(sub.sessionId);
  }

  #closeAll(code: string): void {
    for (const sub of [...this.#subs.values()]) this.close(sub.subId, code);
  }

  #reply(socket: WebSocket, msg: object): void {
    this.#send(socket, JSON.stringify(msg));
  }

  #send(socket: WebSocket, payload: string): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > MAX_BUFFERED) socket.terminate();
    else socket.send(payload);
  }

  #beat(): void {
    const now = this.#now();
    for (const [subId, { until }] of this.#spent) if (until < now) this.#spent.delete(subId);
    for (const client of this.#wss?.clients ?? []) {
      const received = this.#received.get(client)!, { bytesRead } = received.net;
      if (!this.#alive.has(client) && bytesRead === received.bytes) { client.terminate(); continue; }
      received.bytes = bytesRead;
      this.#alive.delete(client);
      client.ping();
    }
  }
}
