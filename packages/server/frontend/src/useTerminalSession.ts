// 一个终端面板与 relay / 开发机之间的接线：打开、尺寸、输入、上传、直连。
// 桌面版 TerminalPanel 与手机版 MobileTerminal 共用；xterm 的创建、手势、提示条和布局留在各自的组件里。
//
// 组件要在创建 xterm 的效应**之前**调用它：卸载时效应按声明顺序清理，上传通道、直连先收，xterm 最后收。
// 订阅输出与第一次打开是另一个钩子 useTerminalOutput：要在创建 xterm 的效应**之后**调用，量尺寸时 xterm 才在。

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';
import type { Settle } from './awaited-replies';
import { getLaunchCommand } from './launch-config';
import { usePendingInput } from './pending-input';
import { createPasteMode } from './paste-mode';
import { encodeInput, measureTerminalSize, subscribePtyOutput } from './terminal-io';
import { createReplayKeeper } from './terminal-place';
import { createTerminalTransport, type OpenOptions } from './terminal-transport';
import { createUploadTransport, type UploadTransport } from './upload-transport';
import { useCommittedCallback } from './useCommittedCallback';

export interface TerminalSize { cols: number; rows: number }

const never = () => false;
const CLEAR_TERMINAL = '\x1bc';

export interface TerminalSessionOptions {
  machineId: string;
  sessionId: string;
  ws: WebSocket | null | undefined;
  /** 开发机的直连地址；没开直连时是 undefined */
  directUrls?: string[];
  command?: string[];
  cwd?: string;
  /** 新建的会话归入的项目文件夹，只随第一次打开发出 */
  folderId?: string;
  /** 连接开着、开发机在线、会话还在 */
  connected: boolean;
  ended: boolean;
  machineOffline: boolean;
  containerRef: RefObject<HTMLElement | null>;
  termRef: RefObject<Terminal | null>;
  fitRef: RefObject<FitAddon | null>;
  /** 此刻不该占着尺寸（手机整页切到了后台）：量不到尺寸，刚打开的也马上撤销 */
  sizeWithheld?: () => boolean;
  /** 上传开始时没连上，最多等多久（默认不等，当场报没连上） */
  uploadWaitMs?: number;
  /** 文字发出之前调一次；typed = 在终端里敲的，否则来自输入框和按钮 */
  onSend?: (text: string, typed: boolean) => void;
}

export function useTerminalSession({
  machineId, sessionId, ws, directUrls, command, cwd, folderId, connected, ended, machineOffline,
  containerRef, termRef, fitRef, sizeWithheld = never, uploadWaitMs, onSend,
}: TerminalSessionOptions) {
  const wsRef = useRef(ws);
  useEffect(() => { wsRef.current = ws; }, [ws]);
  // 本连接是否已经为该会话开过 PTY。ws 重连后 relay 侧的观众身份随连接销毁，需要重开。
  const openedRef = useRef(false);
  // open_terminal 是否真的已经在本连接上发出（有直连地址时要等直连握手，比 openedRef 晚两三秒）。
  // 断线期间暂存的按键要等它发出之后才能补发，否则开发机还没重新附着，字就丢了
  const openSentRef = useRef(false);
  // relay 手里这个观众的尺寸（open / resize 报上去的，release 之后没有）。容器变化后量出来还是它就不必再发
  const sentSizeRef = useRef<TerminalSize | null>(null);

  // 重新打开后开发机从头重放一遍，连同整份回滚历史。它自己只替还在看的观众先清屏，最后一个观众走后再附着时不清，
  // 历史就在这个 xterm 里叠成两份。所以每次重新打开都由这里清一次，而且等到重放的第一批字节到了才清：
  // 会话已经结束、开发机离线时没有重放，提前清掉就把最后一屏弄丢了。
  // 走 ESC c 而不是 term.reset()：旧连接剩下的输出可能还排在 xterm 的写入队列里，要清在它们后面。
  const clearFirstRef = useRef(false);
  const [replay] = useState(createReplayKeeper);
  const [pasteMode] = useState(createPasteMode);
  const outputTerm = useCallback(() => {
    const term = termRef.current;
    if (clearFirstRef.current && term) {
      clearFirstRef.current = false;
      replay.expect(term);
      pasteMode.beforeClear(term);
      term.write(CLEAR_TERMINAL);
    }
    return term;
  }, [termRef, replay, pasteMode]);
  const expectReplay = useCallback(() => {
    clearFirstRef.current = true;
    pasteMode.reopening(termRef.current);
  }, [termRef, pasteMode]);
  useEffect(() => replay.dispose, [replay]);
  useEffect(() => pasteMode.dispose, [pasteMode]);
  useEffect(() => { if (!connected) pasteMode.disconnected(); }, [connected, pasteMode]);
  function scrollToBottom() {
    replay.toEnd();
    termRef.current?.scrollToBottom();
  }
  // 开发机回来后由 relay 替所有观众重新打开，这个页面不会再发 open_terminal
  useEffect(() => {
    if (!machineOffline) return undefined;
    return expectReplay;   // 回来时才算：掉线那一刻可能还有旧输出没写完
  }, [machineOffline, expectReplay]);

  // 字节通道（terminal-transport.ts）：开发机开了直连就走直连，否则走 relay；直连断了经 relay 重开
  const directUrlsRef = useRef(directUrls);
  useEffect(() => { directUrlsRef.current = directUrls; }, [directUrls]);
  const directLostRef = useRef(() => {});
  const retryDirectRef = useRef(() => {});
  // eslint-disable-next-line react-hooks/refs -- 这些 ref 只在回调里读，不在渲染时读
  const [transport] = useState(() => createTerminalTransport({
    machineId, sessionId,
    getRelayWs: () => wsRef.current,
    getTerm: outputTerm,
    getDirectUrls: () => directUrlsRef.current,
    onDirectLost: () => directLostRef.current(),
    retryDirect: () => retryDirectRef.current(),
  }));

  // 上传通道（读文件、发送、回执配对、断线处理，见 upload-transport.ts）。终端里粘贴 / 拖入、相册选图、
  // 输入框的附件、自动存的诊断都走它。放在效应里建：StrictMode 下效应会先清理一次再重跑，清理时 dispose 掉的那个不能再用。
  const uploadRef = useRef<UploadTransport | null>(null);
  useEffect(() => {
    const uploads = createUploadTransport(() => wsRef.current, { waitMs: uploadWaitMs });
    uploadRef.current = uploads;
    return () => uploads.dispose();
  }, [uploadWaitMs]);
  useEffect(() => {
    if (!ws) return undefined;
    const ready = () => uploadRef.current!.connected();
    if (ws.readyState === WebSocket.OPEN) ready();
    else ws.addEventListener('open', ready, { once: true });
    return () => ws.removeEventListener('open', ready);
  }, [ws]);

  function write(text: string, typed: boolean, settle?: Settle) {
    if (!connected || wsRef.current?.readyState !== WebSocket.OPEN) return false;
    onSend?.(text, typed);
    // 从输入框、按键条发了东西，就不再选着字：接着按 Ctrl+C 是打断程序，不是再复制一遍。
    // 在终端里打字时 xterm 自己会取消；它替程序回的话（有没有焦点、光标在哪）也走 typed，那不是人打的，选区要留着
    if (!typed && termRef.current?.hasSelection()) termRef.current.clearSelection();
    return transport.sendInput(encodeInput(text), settle);
  }
  /** 输入框的一行现在还不能发：返回 true，有了结局调一次 settle */
  const whenSendable = (text: string, settle: Settle) =>
    transport.whenConfirmed(settle) || (text.includes('\n') && pasteMode.whenKnown(settle));
  const sendText = useCommittedCallback((text: string, settle?: Settle) => write(text, false, settle));

  // 终端里的按键：没连上时先暂存，连回来、终端重新打开后按原顺序补发（pending-input.ts）
  const pendingInput = usePendingInput(text => write(text, true), () => connected && openSentRef.current, ended);
  const flushPendingInput = pendingInput.flush;
  useEffect(() => { if (connected) flushPendingInput(); }, [connected, flushPendingInput]);

  // 量一次当前容器能容纳的尺寸（判据与下限见 terminal-io.js）
  function measureSize(): TerminalSize | null {
    if (sizeWithheld()) return null;
    return measureTerminalSize(containerRef.current, termRef.current, fitRef.current);
  }

  // declare = 「本观众重新宣告尺寸」，relay 收到会绕过「尺寸没变就不下发」的去重强制下发。
  function sendResize(size: TerminalSize, { declare = false } = {}) {
    const socket = wsRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return;
    sentSizeRef.current = size;
    socket.send(JSON.stringify({
      type: 'terminal_resize', machineId, sessionId, ...size,
      ...(declare ? { declare: true } : {}),
    }));
  }

  // 切到后台：撤销本连接对该会话的尺寸声明（不等于关闭，观众身份保留）。
  // 权威尺寸 = 所有观众的最小值，隐藏面板留着的旧尺寸会变成一个降不下来的天花板：
  // 另开一个 dashboard 页签之后，当前页签怎么放大都顶不过它。
  function releaseSize() {
    const socket = wsRef.current;
    sentSizeRef.current = null;
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: 'release_size', machineId, sessionId }));
  }

  // Open the PTY after the terminal has measured its grid.
  // 开发机开了直连就先建直连订阅（几毫秒；不成就退回 relay，最多多等两三秒），再带着订阅号经 relay 打开。
  const launchFolderRef = useRef(folderId);
  function sendOpenTerminal(size: TerminalSize, options: OpenOptions = {}) {
    const folder = launchFolderRef.current;
    const started = transport.open(extra => {
      wsRef.current!.send(JSON.stringify({
        type: 'open_terminal', create: false, machineId, sessionId, ...size,
        command: getLaunchCommand(command),
        cwd: cwd || undefined,
        ...(folder ? { folderId: folder } : {}),
        ...extra,
      }));
      openSentRef.current = true;
      expectReplay();
      sentSizeRef.current = size;
      if (sizeWithheld()) releaseSize();   // 等直连的那一会儿切到了后台：这个尺寸是之前量的
      pendingInput.flush();
    }, options);
    if (!started) return;
    launchFolderRef.current = undefined;
    openedRef.current = true;
  }

  // 直连断了：经 relay 再开一次；量不到尺寸（后台标签）就等下次显示时再开
  useEffect(() => {
    directLostRef.current = () => {
      if (!openedRef.current) return;
      const size = measureSize();
      if (size) sendOpenTerminal(size, { relayOnly: true });
      else openedRef.current = false;
    };
  });
  // 走着 relay、开发机有直连地址：隔一阵升回直连（试不成什么也不发）；量不到尺寸（隐藏）就等下一轮
  useEffect(() => {
    retryDirectRef.current = () => {
      if (!openedRef.current) return;
      const size = measureSize();
      if (size) sendOpenTerminal(size, { upgradeOnly: true });
    };
  });
  // 开发机换了直连地址（daemon 重启后端口会变）：走着 relay 的终端马上再试
  // （按内容比：machine_list 每推一次都是新数组，按引用比会每次渲染都重试）
  const directUrlsKey = directUrls?.join(' ') ?? '';
  useEffect(() => { transport.kick(); }, [directUrlsKey, transport]);

  // 关 tab：退掉本连接的观众身份，relay 不再推这个会话的输出。最后一个观众走了 relay 才断 PTY，zmx 会话继续运行。
  // 没开过（后台挂载从没显示过）就没有观众身份可退。
  function closeViewer() {
    const socket = wsRef.current;
    if (!openedRef.current || socket?.readyState !== WebSocket.OPEN) return;
    openedRef.current = false;
    socket.send(JSON.stringify({ type: 'close_terminal', machineId, sessionId }));
  }

  // 新连接上的 relay 不认识旧连接的观众身份：下次量到尺寸时要重新打开
  function forgetOpen() {
    openedRef.current = false;
    openSentRef.current = false;
    pasteMode.reopening(termRef.current);
  }

  /** 不看了但面板还留着：退掉观众身份、停收输出。再显示时像第一次那样重新打开 */
  function detach() {
    closeViewer();
    transport.reset();
    forgetOpen();
  }

  const isOpened = () => openedRef.current;
  // 尺寸和已经报上去的一样就不必再发
  const isSizeSent = (size: TerminalSize) => size.cols === sentSizeRef.current?.cols && size.rows === sentSizeRef.current.rows;

  return {
    transport, uploadRef, pendingInput, sendText, whenSendable, isOpened, isSizeSent, forgetOpen, detach, outputTerm, scrollToBottom,
    measureSize, sendOpenTerminal, sendResize, releaseSize, closeViewer,
  };
}

/** 收这个会话的输出，连上了就打开它；重连也在这里重新打开。 */
export function useTerminalOutput(
  { outputTerm, forgetOpen, measureSize, sendOpenTerminal, transport }: ReturnType<typeof useTerminalSession>,
  { ws, machineId, sessionId, visible }: Pick<TerminalSessionOptions, 'ws' | 'machineId' | 'sessionId'> & { visible: boolean },
) {
  const outputRef = useRef<ReturnType<typeof subscribePtyOutput> | null>(null);
  // 先注册 listener 再发 open_terminal，否则 zmx 刚 attach 时发的终端初始化与整屏重绘会丢，终端只剩一个光标在闪
  useEffect(() => {
    if (!ws) return undefined;
    const output = subscribePtyOutput(ws, machineId, sessionId, outputTerm, () => !transport.isDirect());
    outputRef.current = output;
    forgetOpen();
    // 隐藏的面板量不到尺寸就**不开**，绝不拿猜的默认值去开：它真正显示出来时带真实尺寸开
    const open = () => {
      const size = measureSize();
      if (size) sendOpenTerminal(size);
    };
    if (ws.readyState === WebSocket.OPEN) open();
    else ws.addEventListener('open', open, { once: true });
    return () => {
      output.dispose();
      outputRef.current = null;
      ws.removeEventListener('open', open);
      transport.reset();   // 还在等直连的那次打开作废，直连订阅退掉
    };
  }, [machineId, sessionId, ws]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    outputRef.current?.setPanelVisible(visible);
    transport.setVisible(visible);
  }, [machineId, sessionId, ws, visible]); // eslint-disable-line react-hooks/exhaustive-deps
}
