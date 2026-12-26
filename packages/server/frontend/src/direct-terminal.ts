// 终端直连（docs/direct-terminal.md）在浏览器这一端。
//
// 浏览器和会话所在的开发机都在 tailnet 里时，终端的输出与键盘输入直接走浏览器 ↔ 开发机，
// 不再绕到 relay 再折回来（同一个局域网里两台机器，经 relay 一来一回要两百毫秒，直连几毫秒）。
// 步骤：经 relay 要一张票（relay 判权限）→ 连开发机的直连端口 → 凭票订阅这个会话 → 带着订阅号经 relay 发 open_terminal。
// 任何一步不成（票被拒、连不上、超时）都退回原来的 relay 通道，用户只是没享受到直连，什么也不会坏。
// 订阅中途断了（开发机重启、网络切换、relay 收回）由调用方经 onClosed 得知，重新经 relay 打开。
//
// 同一台开发机的所有终端共用一条直连 WebSocket；没人用了过一会儿再关（切标签不必重连）。
// 连不上的地址记在这台设备上（刷新后也在，退出登录时清掉），打开终端时跳过它、直接走 relay，不等超时。
// 打开之后马上在后台试它（terminal-transport.ts；用上了别的地址时由这里试），一有回话就不再跳过。
//
// 换 Wi-Fi / 合上盖子再打开时，旧的 TCP 连接往往不会马上报断，按键会发进一条死连接里。
// 所以连着的时候每 3 秒发一次应用层 ping（浏览器发不了协议层 ping），发出的 ping 7 秒没有任何回话就认定断了，
// 立刻让订阅它的终端退回 relay，不等浏览器自己发现；浏览器报离线（offline 事件）时也一样。刚发了一大段文字的按长短多等一会儿。
// 输入框发出去的一行后面也跟一个 ping：开发机按顺序处理，回了 pong 就是收到了这一行；先断了就可能没到。
// 直连只用 tailnet 地址，换了网络 Tailscale 重新连上后地址不变，terminal-transport.ts 会隔一阵自己升回直连。

import {
  createChecks, expectReply, LARGE_SEND_BYTES, replyArrived, replyTimeout, type CheckOutcome, type Settle,
} from './awaited-replies';
import { DIRECT_FAILED_KEY } from './machine-prefs';
import { parseWsMessage } from './ws-message';

const TICKET_TIMEOUT_MS = 2000;
const CONNECT_TIMEOUT_MS = 1500;
const SUBSCRIBE_TIMEOUT_MS = 1500;
/** 记住多少个连不上的地址：开发机每次重启端口都会变，旧的不能一直攒着 */
const MAX_FAILED = 20;
const IDLE_CLOSE_MS = 30_000;
const HEARTBEAT_MS = 3000;
const DEAD_AFTER_MS = 7000;
const OPEN = 1;

type Msg = { type?: string; requestId?: string; subId?: string; code?: string; ticket?: string; sessionId?: string };

export interface DirectSession {
  subId: string;
  socket: WebSocket;
  /** 发一段键盘输入（base64）；直连已经断了返回 false，调用方改走 relay。给了 settle 就确认送到没有 */
  send(data: string, settle?: Settle): boolean;
  /** 主动不用了（关标签、换会话、relay 重连）：退订并释放共用的连接 */
  close(): void;
  /** 订阅被断开（连接断了 / relay 收回）时调用一次；主动 close() 不触发 */
  onClosed(cb: () => void): void;
}

export interface OpenDirectOptions {
  relayWs: WebSocket;
  machineId: string;
  sessionId: string;
  urls: string[];
  /** 页面协议：https 页面只能连 wss://（浏览器禁止混合内容） */
  pageProtocol?: string;
  createSocket?: (url: string) => WebSocket;
  /** 后台重试：连不上过的地址也试 */
  retrying?: boolean;
}

interface Link {
  url: string;
  socket: WebSocket;
  ready: Promise<boolean>;
  users: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  heartbeat: ReturnType<typeof setInterval> | null;
  /** 还没等到回话的那个 ping 是什么时候发的；收到任何东西就清掉 */
  pingSentAt: number | null;
  /** 每个 ping 一次查问，pong 是回话 */
  checks: ReturnType<typeof createChecks>;
  /** 认定断了（心跳超时、离线、连接关闭）：之后不再复用，订阅它的终端各自退回 relay */
  dead: boolean;
  onDead: Set<() => void>;
}

const links = new Map<string, Link>();

/** 上次没连上的地址，最近的在最后。每次现读：几个标签页共用，退出登录就没了 */
const failedUrls = (): string[] => JSON.parse(localStorage.getItem(DIRECT_FAILED_KEY) ?? '[]');

function noteResult(url: string, reached: boolean): void {
  if (!reached && !navigator.onLine) return;   // 整个网络都断了，不是这个地址的问题
  const before = failedUrls();
  if (reached && !before.includes(url)) return;
  const others = before.filter(u => u !== url);
  try {
    localStorage.setItem(DIRECT_FAILED_KEY, JSON.stringify(reached ? others : [...others, url].slice(-MAX_FAILED)));
  } catch { /* 存储满了：记不住，下次打开再等一遍 */ }
}

/** 这个页面能连的那些地址：https 页面只能连 wss://。 */
export function usableDirectUrls(urls: readonly string[], pageProtocol = globalThis.location?.protocol): string[] {
  return urls.filter(u => (pageProtocol === 'https:' ? u.startsWith('wss://') : /^wss?:\/\//.test(u)));
}

/** 打开终端时会不会跳过其中的哪个地址 */
export function skipsAddress(urls: readonly string[]): boolean {
  const failed = failedUrls();
  return usableDirectUrls(urls).some(u => failed.includes(u));
}

// http 页面上没有 crypto.randomUUID（只在安全上下文里有），这里只要在本页内不重复
let seq = 0;
const requestId = () => `direct-${Date.now().toString(36)}-${(++seq).toString(36)}`;

/** 等 socket 上第一条满足 match 的消息；超时或连接断了返回 null。 */
function waitFor(socket: WebSocket, match: (msg: Msg) => boolean, timeoutMs: number): Promise<Msg | null> {
  return new Promise(resolve => {
    const done = (value: Msg | null) => {
      clearTimeout(timer);
      socket.removeEventListener('message', onMessage);
      socket.removeEventListener('close', onClose);
      resolve(value);
    };
    const onMessage = (event: Event) => {
      const msg = parseWsMessage(event) as Msg | null;
      if (msg && match(msg)) done(msg);
    };
    const onClose = () => done(null);
    const timer = setTimeout(() => done(null), timeoutMs);
    socket.addEventListener('message', onMessage);
    socket.addEventListener('close', onClose);
  });
}

/** 认定这条连接断了：不再复用，通知订阅它的终端，关掉 socket（关闭事件可能很久以后才来，不等它）。 */
function kill(link: Link, outcome: CheckOutcome = 'lost'): void {
  if (link.dead) return;
  link.dead = true;
  if (link.heartbeat) clearInterval(link.heartbeat);
  if (link.idleTimer) clearTimeout(link.idleTimer);
  if (links.get(link.url) === link) links.delete(link.url);
  for (const cb of [...link.onDead]) cb();
  link.checks.end(outcome);
  link.socket.close();
}

function ping(link: Link): Settle[] {
  link.pingSentAt ??= Date.now();
  link.socket.send(JSON.stringify({ type: 'ping' }));
  return link.checks.ask();
}

let offlineWatch = false;
/** 浏览器报离线：所有直连立刻作废（终端退回 relay，relay 那条连接有自己的重连）。 */
function watchOffline(): void {
  if (offlineWatch || typeof window === 'undefined') return;
  offlineWatch = true;
  window.addEventListener('offline', () => { for (const link of [...links.values()]) kill(link); });
}

function acquire(url: string, createSocket: (url: string) => WebSocket): Link {
  const link = links.get(url);
  if (link && !link.dead && link.socket.readyState <= OPEN) {
    if (link.idleTimer) { clearTimeout(link.idleTimer); link.idleTimer = null; }
    link.users += 1;
    return link;
  }
  watchOffline();
  const socket = createSocket(url);
  const created: Link = {
    url, socket, ready: Promise.resolve(false), users: 1, idleTimer: null, heartbeat: null, pingSentAt: null, checks: createChecks(),
    dead: false, onDead: new Set(),
  };
  created.ready = new Promise<boolean>(resolve => {
    const timer = setTimeout(() => { resolve(false); kill(created); }, CONNECT_TIMEOUT_MS);
    socket.addEventListener('open', () => {
      clearTimeout(timer);
      created.heartbeat = setInterval(() => {
        // 只按「发出去的 ping 多久没回」判死，不按「多久没收到东西」：后台标签页的定时器会被浏览器
        // 拖到一分钟一次，两次 tick 之间本来就收不到 pong，按后者算会把好好的连接判死、终端掉回 relay
        if (created.pingSentAt !== null) {
          if (Date.now() - created.pingSentAt > (replyTimeout(socket) || DEAD_AFTER_MS)) kill(created);
        } else if (socket.readyState === OPEN) ping(created);
      }, HEARTBEAT_MS);
      resolve(true);
    }, { once: true });
    socket.addEventListener('close', () => { clearTimeout(timer); resolve(false); }, { once: true });
  });
  // 收到任何东西都说明连接活着（输出、回执、pong）
  socket.addEventListener('message', event => {
    created.pingSentAt = null;
    if ((parseWsMessage(event) as Msg | null)?.type === 'pong') created.checks.answer();
  });
  socket.addEventListener('close', () => kill(created), { once: true });
  links.set(url, created);
  return created;
}

function release(url: string, link: Link): void {
  link.users -= 1;
  if (link.users > 0 || link.idleTimer) return;
  link.idleTimer = setTimeout(() => {
    link.idleTimer = null;
    if (link.users > 0) return;
    kill(link, 'left');
  }, IDLE_CLOSE_MS);
}

/** 跳过了的地址现在有没有回话，记下来给下次打开用 */
async function check(url: string, createSocket: (url: string) => WebSocket): Promise<void> {
  const link = acquire(url, createSocket);
  let answer: Msg | null = null;
  if (await link.ready) {
    ping(link);
    answer = await waitFor(link.socket, m => m.type === 'pong', SUBSCRIBE_TIMEOUT_MS);
  }
  release(url, link);
  noteResult(url, !!answer);
}

/**
 * 给这个终端建一条直连订阅。返回 null = 这次用不了直连（调用方照旧经 relay 打开）。
 * 拿到订阅之后，调用方要在 open_terminal 里带上 subId，relay 才会停止转发这个会话的输出。
 */
export async function openDirectSession({
  relayWs, machineId, sessionId, urls, pageProtocol, createSocket = url => new WebSocket(url), retrying = false,
}: OpenDirectOptions): Promise<DirectSession | null> {
  const skipped = retrying ? [] : failedUrls();
  const usable = usableDirectUrls(urls, pageProtocol);
  const candidates = usable.filter(u => !skipped.includes(u));
  if (!candidates.length || relayWs.readyState !== OPEN) return null;

  const id = requestId();
  const reply = waitFor(relayWs, m => m.type === 'direct_ticket' && m.requestId === id, TICKET_TIMEOUT_MS);
  relayWs.send(JSON.stringify({ type: 'direct_ticket', machineId, sessionId, requestId: id }));
  const granted = await reply;
  if (!granted?.ticket || !granted.subId) return null;
  const { ticket, subId } = granted;

  for (const url of candidates) {
    const link = acquire(url, createSocket);
    if (!(await link.ready) || link.socket.readyState !== OPEN) {
      release(url, link);
      noteResult(url, false);
      continue;
    }
    const socket = link.socket;
    const answer = waitFor(socket, m => (m.type === 'subscribed' || m.type === 'subscribe_error') && m.subId === subId, SUBSCRIBE_TIMEOUT_MS);
    socket.send(JSON.stringify({ type: 'subscribe', subId, ticket }));
    const result = await answer;
    // 票被拒不是这个地址的问题（比如签票之后 relay 重启换了钥匙）；连上了却不回话才算
    noteResult(url, !!result);
    if (result?.type !== 'subscribed') {
      release(url, link);
      return null;
    }
    for (const other of usable) if (skipped.includes(other)) void check(other, createSocket);
    return attachSession(url, link, subId);
  }
  return null;
}

function attachSession(url: string, link: Link, subId: string): DirectSession {
  const { socket } = link;
  let active = true;
  const callbacks: (() => void)[] = [];
  /** 发出去还没确认的行 */
  const unconfirmed = new Set<Settle>();
  const settleLine = (settle: Settle, outcome: CheckOutcome) => {
    if (unconfirmed.delete(settle)) settle(outcome);
  };
  const end = (notify: boolean) => {
    if (!active) return;
    active = false;
    socket.removeEventListener('message', onMessage);
    link.onDead.delete(onDead);
    release(url, link);
    if (!notify) return;   // 自己不用了：连接还在，行有没有送到照旧等 pong
    for (const cb of callbacks) cb();
    for (const settle of [...unconfirmed]) settleLine(settle, 'lost');
  };
  const onMessage = (event: Event) => {
    const msg = parseWsMessage(event) as Msg | null;
    if (msg?.type === 'direct_closed' && msg.subId === subId) end(true);
  };
  const onDead = () => end(true);
  socket.addEventListener('message', onMessage);
  link.onDead.add(onDead);
  return {
    subId,
    socket,
    send(data, settle) {
      if (!active || link.dead || socket.readyState !== OPEN) return false;
      socket.send(JSON.stringify({ type: 'terminal_input', subId, data }));
      if (settle) {
        unconfirmed.add(settle);
        const id = requestId();
        if (socket.bufferedAmount > LARGE_SEND_BYTES) expectReply(socket, id, socket.bufferedAmount);
        ping(link).push(outcome => {
          replyArrived(socket, { requestId: id });
          settleLine(settle, outcome);
        });
      }
      return true;
    },
    close() {
      if (!active) return;
      if (socket.readyState === OPEN) socket.send(JSON.stringify({ type: 'unsubscribe', subId }));
      end(false);
    },
    onClosed(cb) { callbacks.push(cb); },
  };
}

/** 测试用：清掉共用连接。 */
export function resetDirectLinks(): void {
  for (const link of [...links.values()]) {
    link.onDead.clear();
    kill(link);
  }
  links.clear();
}
