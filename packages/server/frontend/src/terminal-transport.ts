// 一个终端面板的字节通道：经 relay，或经开发机直连（direct-terminal.ts）。
// 桌面版 TerminalPanel 与手机版 MobileTerminal 共用。
//
// - open(send)：开发机开了直连就先建直连订阅，然后调用 send 经 relay 发 open_terminal（带上订阅号）；
//   直连不成就照旧经 relay 打开。打开期间换了连接 / 关了面板（reset），这次打开作废。
// - sendInput：有直连走直连，否则走 relay。
//   输入框的一行给了 settle：从同一条路上确认它送到没有（relay-reconnect.ts、direct-terminal.ts）；
//   relay 收到了、开发机却已经不在，relay 会回一句 terminal_input_lost。
// - 直连中途断了：摘掉直连的输出订阅，调用 onDirectLost，面板经 relay 再开一次
//   （relay 重新转发、开发机重新附着时整屏重放，画面不缺）。
// - 走着 relay 而开发机报了直连地址：隔一阵（10 秒起，翻倍到 5 分钟）调用 retryDirect，
//   面板量好尺寸后用 open(send, { upgradeOnly: true }) 再试一次直连。试成了带订阅号重新打开，
//   试不成什么也不发（不会多一次经 relay 的重开、整屏重放）。
//   开发机重启后直连端口会变，标签页又常常一开好几天：不升回去的话，掉过一次的终端会一直绕 relay。
//   面板重新可见、直连地址变了（kick）、网络恢复、页面回到前台时立刻试一次。
//   打开时跳过上次没连上的地址（不等超时）；因此走了 relay 的，打开之后马上在后台试一次，好了就升上去。
// relay 上的输出订阅由面板自己一直挂着：直连期间 relay 不转这个会话的输出，两边不会重复。升到直连的那一刻还在路上的是
// 上一次打开的重放（以清屏开头），可能比直连的重放到得晚：直连开着时经 relay 到的一律不要，不然会把刚放完的盖掉。

import { expectReply, LARGE_SEND_BYTES, replyArrived, type CheckOutcome, type Settle } from './awaited-replies';
import { openDirectSession, skipsAddress, type DirectSession } from './direct-terminal';
import { relayCheck } from './relay-reconnect';
import { subscribePtyOutput } from './terminal-io';
import { parseWsMessage } from './ws-message';

const OPEN = 1;
/** 走 relay 时再试直连的间隔：第一次 10 秒后，之后翻倍，最长 5 分钟 */
export const RETRY_DELAYS_MS = [10_000, 20_000, 40_000, 80_000, 160_000, 300_000];

export interface TerminalTransportOptions {
  machineId: string;
  sessionId: string;
  getRelayWs: () => WebSocket | null | undefined;
  getTerm: () => unknown;
  getDirectUrls: () => string[] | undefined;
  /** 直连断了（开发机重启、网络切换、relay 收回）：面板要经 relay 重新打开 */
  onDirectLost: () => void;
  /** 该再试一次直连了：面板量好尺寸后调 open(send, { upgradeOnly: true })；量不到（隐藏）就不调，下一轮再说 */
  retryDirect?: () => void;
  setTimer?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface OpenOptions {
  /** 只经 relay 打开（直连刚断，不再等一轮要票） */
  relayOnly?: boolean;
  /** 只在直连成功时才发 open_terminal（从 relay 升回直连）；已经是直连或正在打开时什么也不做 */
  upgradeOnly?: boolean;
}

export interface TerminalTransport {
  /** @returns false = relay 没连上（或 upgradeOnly 时这次不试），什么也没做 */
  open(send: (extra: { direct?: string }) => void, opts?: OpenOptions): boolean;
  sendInput(data: string, settle?: Settle): boolean;
  /**
   * relay 连接刚醒来、还没确认通不通：返回 true，有了结局调一次 settle，这之前别发。
   * 走直连时不等：那是另一条连接。
   */
  whenConfirmed(settle: Settle): boolean;
  setVisible(visible: boolean): void;
  /** 当前是不是走直连（界面提示与测试用） */
  isDirect(): boolean;
  /** 走着 relay 时马上再试一次直连（直连地址变了、面板重新可见） */
  kick(): void;
  /** 换连接 / 换会话 / 卸载：作废进行中的打开，退掉直连订阅，停掉重试 */
  reset(): void;
}

type Output = { setPanelVisible(visible: boolean): void; dispose(): void };

let lines = 0;

/** 确认经 relay 发的一行，只调一次 settle */
function confirmLine(ws: WebSocket, requestId: string, settle: Settle) {
  let waiting = true;
  const end = (outcome: CheckOutcome) => {
    if (!waiting) return;
    waiting = false;
    ws.removeEventListener('message', onMessage);
    replyArrived(ws, { requestId });
    settle(outcome);
  };
  const onMessage = (event: Event) => {
    const msg = parseWsMessage(event);
    if (msg?.type === 'terminal_input_lost' && msg.requestId === requestId) end('lost');
  };
  ws.addEventListener('message', onMessage);
  if (ws.bufferedAmount > LARGE_SEND_BYTES) expectReply(ws, requestId, ws.bufferedAmount);
  relayCheck(ws)?.confirm(end);
}

export function createTerminalTransport(o: TerminalTransportOptions): TerminalTransport {
  const setTimer = o.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = o.clearTimer ?? (t => clearTimeout(t));
  let seq = 0;
  let opening = false;
  let onRelay = false;
  let direct: DirectSession | null = null;
  let output: Output | null = null;
  let visible = true;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryStep = 0;

  function stopRetry() {
    if (retryTimer) clearTimer(retryTimer);
    retryTimer = null;
    window.removeEventListener('online', wake);
    document.removeEventListener('visibilitychange', wake);
  }

  function wake() {
    if (visible && document.visibilityState !== 'hidden') kick();
  }

  function scheduleRetry(delay = RETRY_DELAYS_MS[Math.min(retryStep, RETRY_DELAYS_MS.length - 1)]) {
    stopRetry();
    if (!o.retryDirect || !onRelay || !o.getDirectUrls()?.length) return;
    retryTimer = setTimer(() => {
      retryTimer = null;
      retryStep += 1;
      // 先排好下一轮：面板这次量不到尺寸、没来试，也不会就此停掉
      scheduleRetry();
      o.retryDirect?.();
    }, delay);
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
  }

  function drop() {
    const current = direct;
    direct = null;
    output?.dispose();
    output = null;
    current?.close();
  }

  function adopt(next: DirectSession | null) {
    drop();
    onRelay = !next;
    if (!next) {
      scheduleRetry();
      return;
    }
    stopRetry();
    retryStep = 0;
    direct = next;
    output = subscribePtyOutput(next.socket, o.machineId, o.sessionId, o.getTerm) as Output;
    output.setPanelVisible(visible);
    next.onClosed(() => {
      if (direct !== next) return;
      drop();
      o.onDirectLost();
    });
  }

  function kick() {
    if (!onRelay || direct || opening) return;
    retryStep = 0;
    scheduleRetry(0);
  }

  return {
    open(send, { relayOnly = false, upgradeOnly = false } = {}) {
      const ws = o.getRelayWs();
      if (!ws || ws.readyState !== OPEN) return false;
      const urls = o.getDirectUrls();
      // 升级只在「已经经 relay 开着、没有别的打开在路上」时做：不然会作废那次打开，终端就没人开了
      if (upgradeOnly && (!onRelay || opening || direct || !urls?.length)) return false;
      const mine = ++seq;
      opening = true;
      const finish = (next: DirectSession | null) => {
        if (mine === seq) opening = false;
        if (mine !== seq || o.getRelayWs() !== ws || ws.readyState !== OPEN) {
          next?.close();
          return;
        }
        if (upgradeOnly && !next) {
          // 这次没试成：还在 relay 上，什么也不发，按退避等下一轮
          scheduleRetry();
          return;
        }
        adopt(next);
        send(next ? { direct: next.subId } : {});
      };
      if (relayOnly || !urls?.length) {
        finish(null);
        return true;
      }
      const skipped = !upgradeOnly && skipsAddress(urls);
      openDirectSession({ relayWs: ws, machineId: o.machineId, sessionId: o.sessionId, urls, retrying: upgradeOnly })
        .then(finish, () => finish(null))
        .then(() => { if (skipped) kick(); });
      return true;
    },
    sendInput(data, settle) {
      if (direct?.send(data, settle)) return true;
      const ws = o.getRelayWs();
      if (!ws || ws.readyState !== OPEN) return false;
      const requestId = settle && `line-${++lines}`;
      ws.send(JSON.stringify({ type: 'terminal_input', machineId: o.machineId, sessionId: o.sessionId, data, requestId }));
      if (requestId) confirmLine(ws, requestId, settle);
      return true;
    },
    whenConfirmed(settle) {
      const ws = o.getRelayWs();
      return !direct && !!ws && !!relayCheck(ws)?.whenConfirmed(settle);
    },
    setVisible(next) {
      const shown = next && !visible;
      visible = next;
      output?.setPanelVisible(next);
      if (shown) kick();
    },
    isDirect: () => direct !== null,
    kick,
    reset() {
      seq += 1;
      opening = false;
      onRelay = false;
      retryStep = 0;
      stopRetry();
      drop();
    },
  };
}
