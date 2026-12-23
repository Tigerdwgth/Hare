// packages/server/notify-stream.mts
// 只收通知的连接（docs/notifications.md 第 7 节）：手机 App 不打开页面时，靠它知道哪些会话在等人。
//
// GET /api/notify/ws，登录票只认 Authorization 头，不认查询串（地址会进日志）。它不是浏览器连接：不进 relay.browsers，
// 收不到会话列表，不触发开发机重扫，也发不了任何请求。relay 只往下发三种消息：
//   notify_snapshot  这个用户此刻该处理的会话，每次都是完整清单。断线期间错过多少都不要紧，重连后第一条就是现状
//   notify_test      设置页里的「发一条试试」
//   notify_alive     跟着每次 ping 发一条。客户端的 WebSocket 库多半不把协议层的 ping 告诉应用，靠它知道连接还活着
import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { rejectUpgrade } from '../../lib/http-proxy.mts';
import auth from './auth.js';
import delivery from './notify-delivery.js';
import store from './notify-store.js';
import pins from './session-pins.js';

export const NOTIFY_STREAM_FEATURE = 'notify-stream/1';
/** 和 relay 的其他 WebSocket 一样按结尾认：前面可能有代理加的前缀。 */
export const NOTIFY_STREAM_PATH = '/api/notify/ws';

/** 一次改动往往连着来好几条消息，攒这么久再算一次清单。固定窗口：一直有改动时也照样每隔这么久发一次。 */
const COALESCE_MS = 250;
/** 每人最多几条连接，与推送设备数的上限一致。手机换网络会留下几条还没判死的旧连接，所以超了关掉最早的，不拒绝新的。 */
const MAX_PER_USER = 10;
/** 客户端没有要发的东西，收到的一律不看。 */
const MAX_FRAME = 1024;
/** 积着没发出去的字节超过这么多就断开（对端不读）。清单同一时间最多积一份，见 #deliver。 */
const MAX_BACKLOG = 1024 * 1024;

type Kind = 'permission' | 'ask' | 'done';
interface Pending { machineId: string; sessionId: string; kind: Kind; at: number; cwd: string }

/** 用到的 relay 能力（relay.js 的 RelayServer）。 */
interface Host {
  _heartbeat: { notifyPingMs: number; notifyPongMs: number };
  _pendingFor(username: string, kinds: Record<Kind, boolean>): Pending[];
  _workerSpawns: { marked(machineId: string, sessionId: string): boolean };
  _startHeartbeat(ws: WebSocket, label: string, opts: { pingMs: number; pongMs: number; onPing: () => void }): void;
  _stopHeartbeat(ws: WebSocket): void;
  _evict(ws: WebSocket, code: number, reason: string): void;
  traffic: { track(socket: Duplex, owner: 'users', key: string): void; delivered(type: string, bytes: number, user: string): void };
}

interface Ticket { username: string; tv?: number; exp: number }

interface Connection {
  ws: WebSocket;
  ticket: Ticket;
  /** 上一份发出去的清单 */
  sent: string | null;
  /** 最新的清单。上一份还没写进 TCP 时先放在这里，只留最新一份 */
  next: string;
  sending: boolean;
}

export class NotifyStreams {
  readonly #host: Host;
  readonly #wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: MAX_FRAME });
  /** 用户名 → 连接，先连的在前 */
  readonly #byUser = new Map<string, Set<Connection>>();
  #timer: NodeJS.Timeout | null = null;

  constructor(host: Host) {
    this.#host = host;
  }

  /** 这个用户连着几条。 */
  count(username: string): number {
    return this.#byUser.get(username)?.size ?? 0;
  }

  upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const [, token] = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '') ?? [];
    const ticket = token ? auth.verifyToken(token) as Ticket | null : null;
    if (!ticket) {
      rejectUpgrade(socket, 401);
      return;
    }
    this.#wss.handleUpgrade(req, socket, head, ws => this.#accept(ws, req, ticket));
  }

  /** 清单可能变了：会话状态、提问、已读、改名、归属、种类开关、「不上浮」、语言。没有连接时什么都不做。 */
  changed(): void {
    if (this.#timer || !this.#byUser.size) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      for (const username of this.#byUser.keys()) void this.#refresh(username);
    }, COALESCE_MS);
    this.#timer.unref();
  }

  /** 「发一条试试」。返回发给了几条连接。 */
  async sendTest(username: string): Promise<number> {
    const text = delivery.describe({ kind: 'test' }, await delivery.userLocale(username));
    const payload = JSON.stringify({ type: 'notify_test', ...text });
    let sent = 0;
    for (const c of this.#connections(username)) if (this.#send(c, 'notify_test', payload)) sent += 1;
    return sent;
  }

  /** 这个用户的登录票作废了（改密码）。 */
  disconnect(username: string): void {
    for (const c of this.#connections(username)) this.#close(c, 4001, 'Unauthorized');
  }

  closeAll(code: number, reason: string): void {
    for (const username of [...this.#byUser.keys()]) for (const c of this.#connections(username)) c.ws.close(code, reason);
  }

  #connections(username: string): Connection[] {
    return [...this.#byUser.get(username) ?? []];
  }

  #accept(ws: WebSocket, req: http.IncomingMessage, ticket: Ticket): void {
    ws.on('error', e => console.warn(`[notify] App 连接异常已断开: ${(e as NodeJS.ErrnoException).code || e.message}`));
    const { username } = ticket;
    const c: Connection = { ws, ticket, sent: null, next: '', sending: false };
    const mine = this.#byUser.get(username) ?? new Set();
    this.#byUser.set(username, mine.add(c));
    ws.on('close', () => this.#remove(c));
    this.#host.traffic.track(req.socket, 'users', username);
    const { notifyPingMs: pingMs, notifyPongMs: pongMs } = this.#host._heartbeat;
    this.#host._startHeartbeat(ws, `app(${username})`, {
      pingMs, pongMs, onPing: () => { this.#send(c, 'notify_alive', '{"type":"notify_alive"}'); },
    });
    const [oldest] = mine;
    if (oldest && mine.size > MAX_PER_USER) this.#close(oldest, 4000, 'superseded by newer connections');
    void this.#refresh(username);
  }

  /** 先摘掉再断开：之后算出来的清单不会再发给它。 */
  #close(c: Connection, code: number, reason: string): void {
    this.#remove(c);
    this.#host._evict(c.ws, code, reason);
  }

  #remove(c: Connection): void {
    this.#host._stopHeartbeat(c.ws);
    const mine = this.#byUser.get(c.ticket.username);
    mine?.delete(c);
    if (!mine?.size) this.#byUser.delete(c.ticket.username);
  }

  /** 重算这个用户的清单，发给还没收到这一份的连接。语言要查库，先取；之后算清单和发出去在同一轮里，归属刚变也不会发出旧的。 */
  async #refresh(username: string): Promise<void> {
    try {
      const locale = await delivery.userLocale(username);
      const payload = this.#snapshot(username, locale);
      for (const c of this.#connections(username)) this.#deliver(c, payload);
    } catch (error) {
      console.error(`[notify] ${username} 的通知清单算不出来：`, error);
      for (const c of this.#connections(username)) this.#close(c, 1011, 'internal error');
    }
  }

  #snapshot(username: string, locale: string): string {
    const items = this.#host._pendingFor(username, store.get(username).kinds)
      .filter(p => !pins.hiddenFromNeedsYou(username, p.machineId, p.sessionId))
      .map(({ cwd, ...item }) => {
        const autoSpawned = this.#host._workerSpawns.marked(item.machineId, item.sessionId);
        return { ...item, ...delivery.describe({ ...item, cwd, autoSpawned }, locale) };
      });
    return JSON.stringify({ type: 'notify_snapshot', heartbeatMs: this.#host._heartbeat.notifyPingMs, items });
  }

  #deliver(c: Connection, payload: string): void {
    c.next = payload;
    if (c.sending || payload === c.sent) return;
    c.sending = this.#send(c, 'notify_snapshot', payload, () => {
      c.sending = false;
      this.#deliver(c, c.next);
    });
    c.sent = payload;
  }

  /** 每次发之前都核对登录票：改密码的断开通知要等 HTTP 响应送完才来，票也会自己到期。 */
  #send(c: Connection, type: string, payload: string, done?: () => void): boolean {
    if (c.ws.readyState !== c.ws.OPEN) return false;
    const { username, tv = 0, exp } = c.ticket;
    if (auth.tokenVersionOf(username) !== tv || exp * 1000 <= Date.now()) {
      this.#close(c, 4001, 'Unauthorized');
      return false;
    }
    if (c.ws.bufferedAmount > MAX_BACKLOG) {
      console.warn(`[notify] App 连接（${username}）积压超过上限，断开连接`);
      c.ws.terminate();
      return false;
    }
    c.ws.send(payload, done);
    this.#host.traffic.delivered(type, Buffer.byteLength(payload), username);
    return true;
  }
}
