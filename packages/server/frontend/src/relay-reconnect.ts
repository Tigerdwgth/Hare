// 页面与 relay 的那条连接：建连、认出已经断掉的、断线后重连。桌面版 Dashboard 与手机版 useRelay 共用。
//
// 重连节奏：1 秒起，每次翻倍，最多 30 秒；连上就回到 1 秒。
//
// 手机锁屏、切后台、换网之后，旧连接常常「看着开着其实已死」：relay 早把它断了，断开的通知没到页面，
// readyState 仍是 OPEN，画面不动，敲的字发进去就没了。relay 的心跳是协议层 ping，页面里看不到，所以这里自己探：
// - 回到前台、网络恢复时发一条一定有回话的消息（list_session_questions），PROBE_TIMEOUT_MS 内没回就判死；
//   停在前台而连接安静超过 QUIET_PROBE_MS 时也探一次（换网不一定有事件）。
// - 探测排在没发完的上传后面：还在往外发就继续等，不能把上传掐断。上传还在等回执时等得更久，
//   交给系统的那几百 KB 页面看不见。
// - 旧 relay 不认这条消息，静默丢掉：只有这条连接回过一次，才探它。
// - 别的消息只说明刚才还通着（切后台前就收在缓冲里的也会这时送到），重新计时，不算回话。
// - 判死不等 close 事件（网断着时它几分钟后才来）：按断开收拾，马上建新的，旧连接迟到的事件一律不理。
//
// 切回前台时，在等退避就立刻重连，卡在握手里的换一条重连。4001 续期还在路上时什么也不做，不抢着拿旧票重连。

import { hasPendingUpload } from './upload-transport';
import { parseWsMessage } from './ws-message';

export const INITIAL_RECONNECT_DELAY = 1000;
export const MAX_RECONNECT_DELAY = 30_000;
/** 握手这么久还没成，按断开处理 */
export const CONNECT_TIMEOUT_MS = 8000;
/** 切回前台时，握手已经卡了这么久就不等了 */
const STALE_CONNECTING_MS = 2000;
export const PROBE_TIMEOUT_MS = 7000;
export const UPLOAD_PROBE_TIMEOUT_MS = 30_000;
export const QUIET_PROBE_MS = 15_000;

/** relay 判登录票失效时的关闭码 */
const UNAUTHORIZED = 4001;

export interface RelayConnectionOptions {
  /** 用最新的票建一条连接 */
  connect(): WebSocket;
  onOpen(socket: WebSocket): void;
  onMessage(event: MessageEvent, socket: WebSocket): void;
  /** 当前连接没了：对方关的、没连上，或者判了死。重连由这里安排 */
  onDown(why: string): void;
  /** 票可能失效（4001，或者没连上就断）：续期之后再重连 */
  renewTicket(): Promise<unknown>;
  /** 下一次自动重连的时刻（毫秒时间戳）；null = 没有在等（正在连 / 已连上 / 续期中） */
  onRetryAt(at: number | null): void;
}

export interface RelayConnection {
  /** 在等重连就立刻连（横幅上的按钮） */
  now(): void;
  dispose(): void;
}

export function openRelayConnection(o: RelayConnectionOptions): RelayConnection {
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let delay = INITIAL_RECONNECT_DELAY;

  /** 当前这条连接；更早的那些不管再来什么事件都不理 */
  let socket: WebSocket | null = null;
  let startedAt = 0;
  let connectTimer: ReturnType<typeof setTimeout> | undefined;
  let lastMessageAt = 0;
  /** 最近一次回话的原文；null = 这条连接还没回过，不能探 */
  let answer: string | null = null;
  let probe: { timer: ReturnType<typeof setTimeout>; since: number; limit: number; unsent: number } | null = null;

  function connect() {
    const mine = o.connect();
    socket = mine;
    startedAt = Date.now();
    answer = null;
    let opened = false;
    const end = (why: string, unauthorized: boolean) => {
      drop(why);
      // 没连上就断：新 relay 在握手阶段就拒绝失效的票（HTTP 401），浏览器只看得到 1006，分不清是票的问题
      // 还是网络 / relay 没起来，一样先续期：续期 401 才登出，断网时续期失败、原票照用。
      if (unauthorized || !opened) void o.renewTicket().then(schedule);
      else schedule();
    };
    connectTimer = setTimeout(() => { end('connect timeout', false); mine.close(); }, CONNECT_TIMEOUT_MS);
    mine.onopen = () => {
      if (socket !== mine) return;
      opened = true;
      clearTimeout(connectTimer);
      delay = INITIAL_RECONNECT_DELAY;
      lastMessageAt = Date.now();
      o.onOpen(mine);
    };
    mine.onmessage = (event) => {
      if (socket !== mine) return;
      lastMessageAt = Date.now();
      if (parseWsMessage(event)?.type === 'session_questions') {
        const repeated = probe !== null && event.data === answer;
        answer = event.data;
        stopProbe();
        if (repeated) return;   // 只是答了探测，内容没变：不让整个页面跟着重渲染
      } else if (probe) waitForAnswer(probe.unsent);
      o.onMessage(event, mine);
    };
    mine.onclose = (event) => {
      if (socket === mine) end(`${event.code} ${event.reason}`, event.code === UNAUTHORIZED);
    };
  }

  /** 当前连接到此为止，页面按断开收拾 */
  function drop(why: string) {
    socket = null;
    clearTimeout(connectTimer);
    stopProbe();
    o.onDown(why);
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

  function stopProbe() {
    if (probe) clearTimeout(probe.timer);
    probe = null;
  }

  function startProbe() {
    if (probe || answer === null || socket?.readyState !== WebSocket.OPEN) return;
    const unsent = socket.bufferedAmount;
    socket.send(JSON.stringify({ type: 'list_session_questions' }));
    waitForAnswer(unsent);
  }

  /** @param unsent 这一轮开始时还有多少字节没发出去 */
  function waitForAnswer(unsent: number) {
    stopProbe();
    const limit = hasPendingUpload(socket!) ? UPLOAD_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS;
    probe = { timer: setTimeout(judge, limit), since: Date.now(), limit, unsent };
  }

  function judge() {
    const { since, limit, unsent } = probe!;
    const left = socket!.bufferedAmount;
    // 电脑睡过去时定时器停着，醒来立刻到点，回话还没来得及收：重新等一轮
    const overslept = Date.now() - since > 2 * limit;
    if (left < unsent || overslept) waitForAnswer(left);
    else replace('no answer');
  }

  function wake() {
    // 切到后台：定时器会被冻住，回来时立刻到点，把好好的连接判死
    if (document.visibilityState === 'hidden') { stopProbe(); return; }
    if (retryTimer) now();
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
  return {
    now,
    dispose() {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      clearInterval(quietTimer);
      clearTimeout(connectTimer);
      stopProbe();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', wake);
      const old = socket;
      socket = null;
      old?.close();
    },
  };
}
