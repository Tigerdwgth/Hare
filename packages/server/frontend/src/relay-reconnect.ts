// 页面与 relay 的那条连接：建连、认出已经断掉的、断线后重连。由 useRelay.js 打开。
//
// 重连节奏：1 秒起，每次翻倍，最多 30 秒；连上就回到 1 秒。
//
// 手机锁屏、切后台、换网之后，旧连接常常「看着开着其实已死」：relay 早把它断了，断开的通知没到页面，
// readyState 仍是 OPEN，画面不动，敲的字发进去就没了。relay 的心跳是协议层 ping，页面里看不到，所以这里自己探：
// - 回到前台、网络恢复时发一条一定有回话的消息（list_session_questions），PROBE_TIMEOUT_MS 内没回就判死；
//   停在前台而连接安静超过 QUIET_PROBE_MS 时也探一次（换网不一定有事件）。
// - 探测排在没发完的上传后面：还在往外发就继续等，不能把上传掐断。
// - 上传还在等回执、要来的文件还没到、刚发了一大段文字时等得更久（awaited-replies.ts）：交给系统的那几百 KB、
//   正收到一半的消息，页面都看不见。
// - 旧 relay 不认这条消息，静默丢掉：relay 在开头的 whoami 里报了它认得，或者这条连接回过一次，才探它。
// - 别的消息只说明刚才还通着（切后台前就收在缓冲里的也会这时送到），重新计时，不算回话。
// - 判死不等 close 事件（网断着时它几分钟后才来）：按断开收拾，马上建新的，旧连接迟到的事件一律不理。
//
// 输入框发出去的一行也用它确认送到没有（relayCheck）：行的后面跟一次探测，回了话说明 relay 收到了这一行；
// 回话之前连接断了，那一行就可能没到。刚醒来那次探测还没回话时，输入框的行先不发。
//
// 切回前台时，在等退避就立刻重连，卡在握手里的换一条重连。续期还在路上时不抢着拿旧票重连，
// 只把退避放回 1 秒：续完马上连，不用再等完断网时攒下的那 30 秒。

import { flushSync } from 'react-dom';
import { createChecks, LARGE_SEND_BYTES, replyArrived, replyTimeout, type CheckOutcome, type Settle } from './awaited-replies';
import { sessionListArrived } from './lazy-chunk';
import { loadHideOthers } from './machine-prefs';
import { nativeApp } from './native/app';
import { parseWsMessage } from './ws-message';

export const INITIAL_RECONNECT_DELAY = 1000;
export const MAX_RECONNECT_DELAY = 30_000;
/** 握手这么久还没成，按断开处理 */
export const CONNECT_TIMEOUT_MS = 8000;
/** 切回前台时，握手已经卡了这么久就不等了 */
const STALE_CONNECTING_MS = 2000;
export const PROBE_TIMEOUT_MS = 7000;
export const QUIET_PROBE_MS = 15_000;

/** relay 判登录票失效时的关闭码 */
const UNAUTHORIZED = 4001;

export interface RelayConnectionOptions {
  /** 登录票。每次建连现读：续期会换票，页面那边换了也写在这里 */
  ticketRef: { current: string };
  /** 换了一条连接（还在握手）；null = 主动断开了（pause） */
  onSocket(socket: WebSocket | null): void;
  onOpen(socket: WebSocket): void;
  /** 解析好的消息。终端输出（pty_data）不经过这里，各终端自己在连接上听 */
  onMessage(msg: { type: string }, socket: WebSocket): void;
  /** 当前连接没了：对方关的、没连上，或者判了死。重连由这里安排 */
  onDown(): void;
  /**
   * 票可能失效（4001，或者没连上就断）：续期之后再重连。票失效不等于登录失效，多半只是改过密码。
   * 换到了给新票，没换成（断网等）给 null、原票照用；登录真被撤销时页面退出登录，这里随之 dispose。
   */
  renewTicket(): Promise<string | null>;
  /** 下一次自动重连的时刻（毫秒时间戳）；null = 没有在等（正在连 / 已连上 / 续期中） */
  onRetryAt(at: number | null): void;
}

export interface RelayConnection {
  /** 在等重连就立刻连（横幅上的按钮） */
  now(): void;
  /** 断开并且不再自动重连，页面再显示时马上连。续期正在路上时不断，返回 false */
  pause(): boolean;
  dispose(): void;
}

/** 终端只拿得到连接本身，凭它问这条连接还通不通 */
interface RelayCheck {
  /** 刚醒来、换了网或者安静太久，正在确认这条连接还在不在：返回 true，有结局时调一次 settle */
  whenConfirmed(settle: Settle): boolean;
  /** 确认刚发出去的那些送到了没有。这条连接从没回过话（旧 relay）就问不出来，当场给 left */
  confirm(settle: Settle): void;
}
const relayChecks = new WeakMap<WebSocket, RelayCheck>();
export const relayCheck = (socket: WebSocket) => relayChecks.get(socket);

const openListeners = new Set<() => void>();
/** 每次和 relay 连上就叫一声；返回退订函数 */
export function onRelayOpen(listener: () => void): () => void {
  openListeners.add(listener);
  return () => { openListeners.delete(listener); };
}

function createSocket(ticket: string): WebSocket {
  const basePath = location.pathname.replace(/\/m(\/.*)?$/, '').replace(/\/+$/, '');
  const endpoint = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${basePath}/ws`;
  // 日志里只打地址不打查询串：票就在查询串里（浏览器的 WebSocket 设不了请求头），
  // 打出来等于把 30 天有效的登录票留在控制台、截图和用户贴过来的排障日志里
  console.log('[relay] WebSocket connecting to:', endpoint);
  // ownOnly 随握手带上（原因见 relay.js 的浏览器连接处）。直接读偏好：切开关时同步写了它，桌面和手机也用同一份
  const socket = new WebSocket(`${endpoint}?token=${encodeURIComponent(ticket)}&ownOnly=${loadHideOthers() ? '1' : '0'}&capability=session-delta%2F1&capability=task-summary%2F1`);
  socket.onerror = event => console.error('[relay] WebSocket error:', event);
  return socket;
}

export function openRelayConnection(o: RelayConnectionOptions): RelayConnection {
  let disposed = false;
  let paused = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let delay = INITIAL_RECONNECT_DELAY;

  /** 当前这条连接；更早的那些不管再来什么事件都不理 */
  let socket: WebSocket | null = null;
  let startedAt = 0;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let lastMessageAt = 0;
  /** 最近一次回话的原文；null = 这条连接还没回过 */
  let answer: string | null = null;
  /** relay 会回话，可以探。刚连上、一次都还没回就断了的，也要认得出来 */
  let answers = false;
  let probe: { timer: ReturnType<typeof setTimeout>; since: number; limit: number; unsent: number } | null = null;
  let checks = createChecks();
  /** 醒来时的那次探测；它没回话之前不能当连接还在 */
  let wakeCheck: Settle[] = [];

  function connect() {
    const mine = createSocket(o.ticketRef.current);
    socket = mine;
    o.onSocket(mine);
    startedAt = Date.now();
    answer = null;
    answers = false;
    checks = createChecks();
    relayChecks.set(mine, {
      whenConfirmed: settle => checks.pending().includes(wakeCheck) && !!wakeCheck.push(settle),
      confirm(settle) { if (answer === null) settle('left'); else ask().push(settle); },
    });
    let opened = false;
    const end = (why: string, unauthorized: boolean) => {
      drop(why);
      // 没连上就断：新 relay 在握手阶段就拒绝失效的票（HTTP 401），浏览器只看得到 1006，分不清是票的问题
      // 还是网络 / relay 没起来，一样先续期：续期 401 才登出，断网时续期失败、原票照用。
      if (unauthorized || !opened) {
        void o.renewTicket().then((fresh) => {
          if (fresh) o.ticketRef.current = fresh;
          schedule();
        });
      }
      else schedule();
    };
    connectTimer = setTimeout(() => { end('connect timeout', false); mine.close(); }, CONNECT_TIMEOUT_MS);
    mine.onopen = () => {
      if (socket !== mine) return;
      opened = true;
      clearTimeout(connectTimer);
      delay = INITIAL_RECONNECT_DELAY;
      lastMessageAt = Date.now();
      console.log('[relay] WebSocket connected');
      o.onOpen(mine);
      for (const listener of [...openListeners]) listener();
    };
    mine.onmessage = (event) => {
      if (socket !== mine) return;
      lastMessageAt = Date.now();
      const msg = parseWsMessage(event);
      if (msg) replyArrived(mine, msg);
      if (msg?.type === 'whoami' && msg.features?.includes('project-page/1')) answers = true;   // 有项目页的 relay 都认得
      if (msg?.type === 'session_questions') {
        answers = true;
        // 第一句答的是页面自己连上就问的那次（useSessionMessages.js），不是答探测
        const repeated = answer !== null && checks.answer() && event.data === answer;
        answer = event.data;
        stopProbe();
        if (checks.pending().length) waitForAnswer(mine.bufferedAmount);
        if (repeated) return;   // 只是答了探测，内容没变：不让整个页面跟着重渲染
      } else if (probe) waitForAnswer(probe.unsent);
      // 改名的回执当场重画：行上早就显示新名，等 React 排队重画的话，这一刻点它会按旧名开标签，
      // 而改标签的更新已经排在前面了，那个标签会一直停在「会话已结束」。
      if (msg?.type === 'session_renamed') flushSync(() => o.onMessage(msg, mine));
      else if (msg && msg.type !== 'pty_data') o.onMessage(msg, mine);
      // 一台开发机都没有的账号等不到会话列表
      if (msg?.type === 'active_sessions' || (msg?.type === 'machine_list' && !msg.machines.length)) sessionListArrived();
    };
    mine.onclose = (event) => {
      if (socket === mine) end(`${event.code} ${event.reason}`, event.code === UNAUTHORIZED);
    };
  }

  /** 当前连接到此为止，页面按断开收拾 */
  function drop(why: string, outcome: CheckOutcome = 'lost') {
    socket = null;
    clearTimeout(connectTimer);
    stopProbe();
    console.log('[relay] WebSocket closed:', why);
    o.onDown();
    checks.end(outcome);
  }

  /** 不等它自己断开，马上换一条 */
  function replace(why: string) {
    const old = socket!;
    drop(why);
    old.close();   // 上传、新建会话在等它的 close 事件结案
    delay = INITIAL_RECONNECT_DELAY;
    connect();
  }

  function schedule() {
    if (disposed) return;
    const wait = delay;
    delay = Math.min(delay * 2, MAX_RECONNECT_DELAY);
    retryTimer = setTimeout(retry, wait);
    o.onRetryAt(Date.now() + wait);
  }

  function retry() {
    retryTimer = null;
    o.onRetryAt(null);
    connect();
  }

  function now() {
    if (!retryTimer) return;
    clearTimeout(retryTimer);
    delay = INITIAL_RECONNECT_DELAY;
    retry();
  }

  function pause() {
    const old = socket;
    if (old) {
      drop('paused', 'left');
      old.close();
    } else if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
      o.onRetryAt(null);
    } else return paused;
    paused = true;
    o.onSocket(null);
    return true;
  }

  function stopProbe() {
    if (probe) clearTimeout(probe.timer);
    probe = null;
  }

  function startProbe() {
    if (!answers || socket?.readyState !== WebSocket.OPEN) return;
    // 等着的若是跟在一行后面的那次查问，不算：它的回话可能在睡着、断网之前就已经在路上了
    if (!checks.pending().includes(wakeCheck)) wakeCheck = ask();
  }

  function ask() {
    const unsent = socket!.bufferedAmount;
    socket!.send(JSON.stringify({ type: 'list_session_questions' }));
    if (!probe) waitForAnswer(unsent);   // 已经在等回话：从最早没回的那次算起
    return checks.ask();
  }

  /** @param unsent 这一轮开始时还有多少字节没发出去 */
  function waitForAnswer(unsent: number) {
    stopProbe();
    const limit = replyTimeout(socket!) || PROBE_TIMEOUT_MS;
    probe = { timer: setTimeout(judge, limit), since: Date.now(), limit, unsent };
  }

  function judge() {
    const { since, limit, unsent } = probe!;
    const left = socket!.bufferedAmount;
    // 电脑睡过去时定时器停着，醒来立刻到点，回话还没来得及收：重新等一轮
    const overslept = Date.now() - since > 2 * limit;
    // 剩得不多的不算「还在往外发」：不然刚发一行就断线，要等两轮才认出来
    const sending = unsent > LARGE_SEND_BYTES && left < unsent;
    if (sending || overslept) waitForAnswer(left);
    else replace('no answer');
  }

  function wake() {
    // 切到后台：定时器会被冻住，回来时立刻到点，把好好的连接判死
    if (document.visibilityState === 'hidden') {
      stopProbe();
      wakeCheck = [];
      return;
    }
    if (!socket) delay = INITIAL_RECONNECT_DELAY;
    if (paused) {
      paused = false;
      connect();
    } else if (retryTimer) now();
    else if (socket?.readyState === WebSocket.CONNECTING) {
      if (Date.now() - startedAt > STALE_CONNECTING_MS) replace('connecting too long');
    } else startProbe();
  }
  const quietTimer = setInterval(() => {
    if (document.visibilityState !== 'hidden' && Date.now() - lastMessageAt >= QUIET_PROBE_MS) startProbe();
  }, QUIET_PROBE_MS);
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  window.addEventListener('pageshow', wake);

  connect();
  const stopSaving = nativeApp?.savePower({ pause });
  return {
    now,
    pause,
    dispose() {
      disposed = true;
      stopSaving?.();
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      clearInterval(quietTimer);
      clearTimeout(connectTimer);
      stopProbe();
      checks.end('left');
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', wake);
      const old = socket;
      socket = null;
      old?.close();
    },
  };
}
