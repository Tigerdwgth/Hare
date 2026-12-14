// 一个终端面板的字节通道：经 relay，或经开发机直连（direct-terminal.ts）。
// 桌面版 TerminalPanel 与手机版 MobileTerminal 共用。
//
// - open(send)：开发机开了直连就先建直连订阅，然后调用 send 经 relay 发 open_terminal（带上订阅号）；
//   直连不成就照旧经 relay 打开。打开期间换了连接 / 关了面板（reset），这次打开作废。
// - sendInput：有直连走直连，否则走 relay。
// - 直连中途断了：摘掉直连的输出订阅，调用 onDirectLost，面板经 relay 再开一次
//   （relay 重新转发、开发机重新附着时整屏重放，画面不缺）。
// relay 上的输出订阅由面板自己一直挂着：直连期间 relay 不转这个会话的输出，两边不会重复。

import { openDirectSession, type DirectSession } from './direct-terminal';
import { subscribePtyOutput } from './terminal-io';

const OPEN = 1;

export interface TerminalTransportOptions {
  machineId: string;
  sessionId: string;
  getRelayWs: () => WebSocket | null | undefined;
  getTerm: () => unknown;
  getDirectUrls: () => string[] | undefined;
  /** 直连断了（开发机重启、网络切换、relay 收回）：面板要经 relay 重新打开 */
  onDirectLost: () => void;
}

export interface TerminalTransport {
  /** @returns false = relay 没连上，什么也没做 */
  open(send: (extra: { direct?: string }) => void, opts?: { relayOnly?: boolean }): boolean;
  sendInput(data: string): boolean;
  setVisible(visible: boolean): void;
  /** 当前是不是走直连（界面提示与测试用） */
  isDirect(): boolean;
  /** 换连接 / 换会话 / 卸载：作废进行中的打开，退掉直连订阅 */
  reset(): void;
}

type Output = { setPanelVisible(visible: boolean): void; dispose(): void };

export function createTerminalTransport(o: TerminalTransportOptions): TerminalTransport {
  let seq = 0;
  let direct: DirectSession | null = null;
  let output: Output | null = null;
  let visible = true;

  function drop() {
    const current = direct;
    direct = null;
    output?.dispose();
    output = null;
    current?.close();
  }

  function adopt(next: DirectSession | null) {
    drop();
    if (!next) return;
    direct = next;
    output = subscribePtyOutput(next.socket, o.machineId, o.sessionId, o.getTerm) as Output;
    output.setPanelVisible(visible);
    next.onClosed(() => {
      if (direct !== next) return;
      drop();
      o.onDirectLost();
    });
  }

  return {
    open(send, { relayOnly = false } = {}) {
      const ws = o.getRelayWs();
      if (!ws || ws.readyState !== OPEN) return false;
      const mine = ++seq;
      const finish = (next: DirectSession | null) => {
        if (mine !== seq || o.getRelayWs() !== ws || ws.readyState !== OPEN) {
          next?.close();
          return;
        }
        adopt(next);
        send(next ? { direct: next.subId } : {});
      };
      const urls = o.getDirectUrls();
      if (relayOnly || !urls?.length) {
        finish(null);
        return true;
      }
      openDirectSession({ relayWs: ws, machineId: o.machineId, sessionId: o.sessionId, urls })
        .then(finish, () => finish(null));
      return true;
    },
    sendInput(data) {
      if (direct?.send(data)) return true;
      const ws = o.getRelayWs();
      if (!ws || ws.readyState !== OPEN) return false;
      ws.send(JSON.stringify({ type: 'terminal_input', machineId: o.machineId, sessionId: o.sessionId, data }));
      return true;
    },
    setVisible(next) {
      visible = next;
      output?.setPanelVisible(next);
    },
    isDirect: () => direct !== null,
    reset() {
      seq += 1;
      drop();
    },
  };
}
