import { memo, useEffect, useRef, useState } from 'react';
import ReconnectBanner, { SessionEndedBanner } from '../ReconnectBanner';
import { useCommittedCallback } from '../useCommittedCallback';
import MountWhenShown from '../MountWhenShown';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { getLaunchCommand } from '../launch-config';
import { openTerminal } from '../open-terminal';
import {
  encodeInput, measureTerminalSize, subscribePtyOutput, installWebFontRefit, formatTextBlock, RESIZE_SETTLE_MS,
} from '../terminal-io';
import { attachTerminalTouchScroll } from '../terminal-touch-scroll';
import { buildClickSequence, clientXYToCell } from '../terminal-mouse-click';
import { useTerminalDocuments } from '../terminal-show-links';
import { attachImeCursorSync, attachImeCommitInput, isImeProcessKeydown } from '../terminal-ime';
import { copyTextToClipboard } from '../clipboard';
import { selectionAsCommand, selectionText } from '../terminal-command-copy';
import { sendSlashCommand } from '../slash-commands';
import { attachUploadHandlers, inferFileName, quotePath } from '../terminal-upload';
import { createUploadTransport } from '../upload-transport';
import { createTerminalTransport } from '../terminal-transport';
import TerminalComposer from '../TerminalComposer';
import { createDraftStore } from '../composer-drafts';
import MobileKeyBar from './MobileKeyBar';
import { readPermissionOptions } from './permission-options';
import { useT } from '../i18n/react';
import { t as tNow } from '../i18n';
import { describeServerMessage } from '../i18n/server-errors';
import { useTheme, xtermTheme } from '../theme';
import PendingInputNotice from '../PendingInputNotice';
import { usePendingInput } from '../pending-input';

// 手机版终端。协议部分（open/resize/release、写入合批、字节编码）与桌面版共用
// src/terminal-io.js；手势部分复用 terminal-touch-scroll / terminal-mouse-click；
// 输入框复用 TerminalComposer。这里只负责「手机上的接线与布局」。
//
// 与桌面版 TerminalPanel 的差别（都是手机专有需求，不是简化）：
//  · 输入默认走 composer，xterm 的 helper textarea 被 readonly + inputMode=none 压住
//    （不压的话它一获焦就弹键盘且收不回去）；需要逐键交互（y/n、vim）时用「⌨ 直连」打开它。
//  · 直连模式下中文输入法的候选框要跟着光标走 —— 见 terminal-ime.js（全屏 TUI 光标不动，
//    xterm 自己不会同步 textarea 位置，候选框会被画到屏幕外）。
//  · 触屏没有「拖选」，长按整行选中并复制代替它。
//  · 相册选图走 <input type="file">：手机上没有拖拽，粘贴也不顺手。
//
// 界面文字：渲染里用 useT() 的 t；提示条（notify）的文字用 tNow —— 它们多半在首次挂载时
// 注册的 xterm 手势回调里触发，那个闭包里的 t 停在挂载那一刻的语言上。

const TAP_MAX_MS = 300;        // 超过这个时长不再算「点一下」
const TAP_MAX_MOVE_PX = 10;    // 位移超过这个距离算滑动，不是点击
const LONG_PRESS_MS = 500;     // 长按选中整行的阈值

const pageHidden = () => document.visibilityState === 'hidden';

// memo：会话列表一变 MobileShell 就整体重渲染，而终端面板的 props 那时并没有变
export default memo(MobileTerminalTab);

function MobileTerminalTab(props) {
  return <MountWhenShown visible={props.visible}><MobileTerminal {...props} /></MountWhenShown>;
}

function MobileTerminal({ machineId, sessionId, ws, command, cwd, harness = undefined, supportsSkills = false, folderId = undefined, directUrls = undefined, visible, permissionPending, connected = ws?.readyState === WebSocket.OPEN, machineOffline = false, ended = false, drafts = undefined, onClose }) {
  const t = useT();
  const documents = useTerminalDocuments({ machineId, sessionId }, message => notify(message, true));
  // 终端区永远是深底；强调色（光标、选区、发送按钮、提示条）取 term* 令牌，跟着用户选的强调色变
  const T = useTheme();
  const containerRef = useRef(null);
  const termRef = useRef(null);
  // 换了强调色：已经建好的 xterm 换光标与选区色
  useEffect(() => { if (termRef.current) termRef.current.options.theme = xtermTheme(T); }, [T]);
  const fitRef = useRef(null);
  const outputRef = useRef(null);
  const wsRef = useRef(ws);
  useEffect(() => { wsRef.current = ws; }, [ws]);
  // 字节通道（terminal-transport.ts，与桌面版同一份）：开发机开了直连就走直连，否则走 relay
  const directUrlsRef = useRef(directUrls);
  useEffect(() => { directUrlsRef.current = directUrls; }, [directUrls]);
  const directLostRef = useRef(() => {});
  const retryDirectRef = useRef(() => {});
  const [transport] = useState(() => createTerminalTransport({
    machineId, sessionId,
    getRelayWs: () => wsRef.current,
    getTerm: () => termRef.current,
    getDirectUrls: () => directUrlsRef.current,
    onDirectLost: () => directLostRef.current(),
    retryDirect: () => retryDirectRef.current(),
  }));
  // 本连接是否已经为该会话开过 PTY。ws 重连后 relay 侧的观众身份随连接销毁，需要重开。
  const openedRef = useRef(false);
  // open_terminal 是否真的已经在本连接上发出（与桌面版 TerminalPanel 同理）：断线期间暂存的按键等它发出后才补发
  const openSentRef = useRef(false);
  // relay 手里这个观众的尺寸（open / resize 报上去的，release 之后没有）。容器变化后量出来还是它就不必再发
  const sentSizeRef = useRef(null);
  const composerRef = useRef(null);
  const [draft] = useState(() => (drafts ?? createDraftStore()).of(machineId, sessionId));
  const fileInputRef = useRef(null);
  // 上传通道（读文件、发送、回执配对、断线处理，与桌面版共用，见 upload-transport.ts）。
  // 在效应里建：StrictMode 下效应会先清理一次再重跑，清理时 dispose 掉的那个不能再用。
  const uploadRef = useRef(null);
  useEffect(() => {
    const transport = createUploadTransport(() => wsRef.current);
    uploadRef.current = transport;
    return () => transport.dispose();
  }, []);
  const noticeTimerRef = useRef(null);

  const [notice, setNotice] = useState(null);                  // { text, error }
  // 浏览器拒绝自动复制时，把内容摊出来让用户自己长按拷贝
  const [copyFallback, setCopyFallback] = useState(null);      // 要手动拷贝的文本
  const [pasteFallback, setPasteFallback] = useState(null);    // null=不显示；字符串=手动粘贴框里的内容
  const [dragActive, setDragActive] = useState(false);
  const [directKeyboard, setDirectKeyboard] = useState(false);
  const [permissionOptions, setPermissionOptions] = useState([]);

  /** 选中的文字，屏幕折开的行拼回去（terminal-command-copy.js）。 */
  const readSelection = useCommittedCallback(() => selectionText(termRef.current, harness));
  const sendText = useCommittedCallback(text => {
    if (!connected || wsRef.current?.readyState !== WebSocket.OPEN) return false;
    return transport.sendInput(encodeInput(text));
  });

  // 「⌨ 直连」模式下终端里的按键：没连上时先暂存，连回来、终端重新打开后按原顺序补发（pending-input.ts）
  const pendingInput = usePendingInput(sendText, () => connected && openSentRef.current, ended);
  const flushPendingInput = pendingInput.flush;
  useEffect(() => { if (connected) flushPendingInput(); }, [connected, flushPendingInput]);

  // 发送文字前将浏览器终端滚动到底部。
  function sendToProgram(text) {
    scrollToBottom();
    return sendText(text);
  }

  // zmx history is replayed into the browser terminal.
  function scrollToBottom() {
    termRef.current?.scrollToBottom();
  }

  // 一条自动消失的提示。错误留久一点，够看清为什么没传上去。
  function notify(text, isError = false) {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    setNotice({ text, error: isError });
    noticeTimerRef.current = setTimeout(() => setNotice(null), isError ? 4000 : 2000);
  }

  // 手机端复制不回焦终端：focus 会把输入法顶出来。
  // 失败必须有出口：HTTP 页面没有 navigator.clipboard，只能靠 execCommand，
  // 而浏览器随时可能拒绝（iOS 尤其挑剔）。原来失败时一声不吭，用户看到的就是
  // 「点了没反应」，连是没选中还是被挡了都分不出来 —— 现在兜到手动拷贝面板。
  function copy(text, okText) {
    copyTextToClipboard(text, {
      onSuccess: () => notify(okText),
      onFailure: (t) => setCopyFallback(t),
    });
  }

  // 粘贴。和复制是一体两面：HTTP（非 secure context）页面上 navigator.clipboard 根本不存在，
  // 存在也可能被浏览器当场拒绝 —— 两种都必须有出口，否则又是「点了没反应」
  // （2026-09-22 复制那次栽的就是这个，见 LESSONS_LEARNED）。
  // 兜底是弹一个真 textarea 让用户自己长按粘贴，这条路 100% 有效。
  function paste() {
    if (!navigator.clipboard?.readText) { setPasteFallback(''); return; }
    navigator.clipboard.readText()
      .then((text) => {
        if (!termRef.current) return;
        if (!text) { notify(tNow('mobile.clipboardEmpty')); return; }
        sendPasted(text);
      })
      .catch(() => { if (termRef.current) setPasteFallback(''); });
  }

  // 粘贴进来的一段文字和输入框同一套规则：多行按 bracketed paste 发（见 terminal-io.js 的
  // formatTextBlock），否则每个换行都等于按一次回车，Claude Code 会先把第一行提交出去。
  function sendPasted(text) {
    const term = termRef.current;
    if (!term) return;
    if (sendToProgram(formatTextBlock(text, term.modes.bracketedPasteMode))) {
      setPasteFallback(null);
      notify(tNow('mobile.pastedToTerminal'));
    } else {
      setPasteFallback(text);
      notify(tNow('mobile.notConnectedRetry'), true);
    }
  }

  // 整页切到后台时也当量不到：手机的窄尺寸已经撤销了（见下面的 visible 效应），这期间键盘收起、字体到货、
  // 重连、直连断开都不能再把它报上去，否则电脑上开着的同一个会话又被压窄。回到前台时补报、补开。
  function measureSize() {
    if (pageHidden()) return null;
    return measureTerminalSize(containerRef.current, termRef.current, fitRef.current);
  }

  function sendResize(size, { declare = false } = {}) {
    const socket = wsRef.current;
    if (socket?.readyState !== WebSocket.OPEN) return;
    sentSizeRef.current = size;
    socket.send(JSON.stringify({
      type: 'terminal_resize', machineId, sessionId, ...size,
      ...(declare ? { declare: true } : {}),
    }));
  }

  // Open the PTY after the terminal has measured its grid.
  const launchFolderRef = useRef(folderId);
  function sendOpenTerminal(size, { relayOnly = false, upgradeOnly = false } = {}) {
    const folder = launchFolderRef.current;
    const started = transport.open(extra => {
      wsRef.current.send(JSON.stringify({
        type: 'open_terminal', machineId, sessionId, create: false,
        cols: size.cols, rows: size.rows,
        command: getLaunchCommand(command),
        cwd: cwd || undefined,
        ...(folder ? { folderId: folder } : {}),
        ...extra,
      }));
      openSentRef.current = true;
      sentSizeRef.current = size;
      if (pageHidden()) releaseSize();   // 等直连的那一会儿切到了后台：这个尺寸是之前量的
      pendingInput.flush();
    }, { relayOnly, upgradeOnly });
    if (!started) return;
    launchFolderRef.current = undefined;
    openedRef.current = true;
  }
  // 直连断了：经 relay 再开一次；量不到尺寸（隐藏的面板）就等下次显示时再开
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

  // 切走时撤销本连接的尺寸声明：权威尺寸取所有观众的最小值，
  // 隐藏面板留着的旧尺寸会变成一个降不下来的天花板。
  function releaseSize() {
    const socket = wsRef.current;
    sentSizeRef.current = null;
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: 'release_size', machineId, sessionId }));
  }

  // 关标签：退掉观众身份，relay 不再推这个会话的输出（同桌面版 TerminalPanel）
  function closeViewer() {
    const socket = wsRef.current;
    if (!openedRef.current || socket?.readyState !== WebSocket.OPEN) return;
    openedRef.current = false;
    socket.send(JSON.stringify({ type: 'close_terminal', machineId, sessionId }));
  }

  // 粘贴/拖入/相册选出的文件 → 开发机落盘 → 回执里的路径敲进终端（尾随空格，方便接着打字）。
  // 为什么不直接把字节塞进 PTY：claude 跑在开发机上，只能读它自己的本地路径
  // （完整来龙去脉见 terminal-upload.js 顶部）。手机上读一张大图要好几百毫秒、选图时页面还可能被
  // 系统相册切到后台，期间 ws 常会重连 —— 连接现取、回执前断线都由上传通道处理。
  function uploadFiles(files) {
    for (const file of files) {
      const name = inferFileName(file);
      notify(tNow('mobile.uploading', { name }));
      uploadRef.current.upload({
        file, name, machineId, sessionId,
        onResult: (result) => {
          // result.error 可能是开发机回执里的原文（file_uploaded.error），也可能是上传通道自己的说明
          if (!result.ok) { notify(tNow('mobile.uploadFailed', { name, error: describeServerMessage(result) }), true); return; }
          sendToProgram(`${quotePath(result.path)} `);
          notify(tNow('mobile.inserted', { name }));
        },
      });
    }
  }

  // ── 创建 xterm 与全部手势接线（只在首次挂载时做一次）──
  useEffect(() => {
    if (termRef.current) return undefined;
    const term = new Terminal({
      theme: xtermTheme(T),
      cursorBlink: true,
      // 手机屏窄，13px 能多放几列
      fontSize: 13,
      fontFamily: '"JetBrains Mono", monospace',
      scrollback: 2000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    openTerminal(term, containerRef.current);
    fitAddon.fit();
    termRef.current = term;
    fitRef.current = fitAddon;

    // xterm 的隐藏 textarea 一获焦就弹输入法且压不住 —— 它的启用/禁用统一由下面那个
    // directKeyboard 效应负责（挂载后立刻会以 false 跑一次，把它压住），这里不要再压一遍。

    // 直连模式下键盘输入 → PTY（composer 模式下 textarea 是 readonly，这里收不到东西）
    // 断线时备用屏里的滚轮不能变成方向键进缓冲（pending-input.ts）
    term.attachCustomWheelEventHandler(() => pendingInput.allowWheel(term));
    term.onData((data) => pendingInput.input(data));

    const mouseActive = () => term.modes.mouseTrackingMode !== 'none';
    const cellSize = () => {
      const dim = term._core?._renderService?.dimensions?.css?.cell;
      return { w: dim?.width || 8, h: dim?.height || 18 };
    };

    const disposeTouchScroll = attachTerminalTouchScroll(term, containerRef.current, sendText);
    let tapStartTime = 0;
    let tapStartX = 0;
    let tapStartY = 0;
    let longPressTimer = 0;
    let longPressFired = false;

    const cancelLongPress = () => {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = 0; }
    };

    // 长按整行 = 选中，松手复制。触屏没有拖选（xterm 的选区服务只接鼠标事件，
    // 且鼠标上报一开就被 disable），selectLines 是手机上唯一能选中文本的公开入口。
    //
    // 为什么「选中」在定时器里、「复制」留到 touchend：HTTP 页面拿不到
    // navigator.clipboard，复制要回退 document.execCommand，而它**必须在用户手势的
    // 调用栈里**才生效。touchend 是真手势，定时器不是。
    const selectLineAt = (clientY) => {
      const rect = containerRef.current.querySelector('.xterm-rows').getBoundingClientRect();
      const { h } = cellSize();
      const viewportRow = Math.max(0, Math.min(term.buffer.active.length - term.buffer.active.viewportY - 1, Math.floor((clientY - rect.top) / h)));
      const absolute = term.buffer.active.viewportY + viewportRow;
      term.selectLines(absolute, absolute);
    };

    const onTouchStart = (e) => {
      tapStartTime = Date.now();
      tapStartX = e.touches[0].clientX;
      tapStartY = e.touches[0].clientY;
      longPressFired = false;
      cancelLongPress();
      const y = e.touches[0].clientY;
      longPressTimer = setTimeout(() => {
        longPressTimer = 0;
        longPressFired = true;
        selectLineAt(y);
      }, LONG_PRESS_MS);
    };

    const onTouchMove = (e) => {
      const cur = e.touches[0];
      // 手指挪开了就不是长按了：还没触发的取消掉，已经触发的也放弃复制
      //（用户改主意去滚动了，松手时不该弹「已复制」）
      if (Math.abs(cur.clientX - tapStartX) > TAP_MAX_MOVE_PX
        || Math.abs(cur.clientY - tapStartY) > TAP_MAX_MOVE_PX) {
        cancelLongPress();
        longPressFired = false;
      }
    };

    const onTouchEnd = (e) => {
      cancelLongPress();
      if (longPressFired) {
        // 长按已经把整行选中了，松手这一下（真用户手势）负责复制
        const text = readSelection();
        if (text && text.trim()) copy(text, tNow('mobile.copiedLine'));
        else notify(tNow('mobile.emptyLine'));
        return;
      }
      if (Date.now() - tapStartTime > TAP_MAX_MS) return;
      const ct = e.changedTouches[0];
      if (Math.abs(ct.clientX - tapStartX) > TAP_MAX_MOVE_PX) return;
      if (Math.abs(ct.clientY - tapStartY) > TAP_MAX_MOVE_PX) return;
      if (term.hasSelection()) { term.clearSelection(); return; }

      const rect = containerRef.current.getBoundingClientRect();
      const { w, h } = cellSize();
      const screen = term.element.querySelector('.xterm-screen').getBoundingClientRect();
      documents.tap(term, Math.floor((ct.clientX - screen.left) / w) + 1, Math.floor((ct.clientY - screen.top) / h) + 1, () => moveCursor(ct, rect, w, h));
    };
    const moveCursor = (ct, rect, w, h) => {
      if (mouseActive()) {
        // 不 term.focus()，否则输入法会被顶出来。
        const { col, row } = clientXYToCell(ct.clientX, ct.clientY, rect, w, h, term.cols, term.rows);
        sendText(buildClickSequence(col, row));
        return;
      }
      // 未开启应用鼠标上报时：同一行内点击 = 用左右方向键把光标挪过去
      const targetCol = Math.max(0, Math.floor((ct.clientX - rect.left - 4) / w));
      const targetRow = Math.floor((ct.clientY - rect.top - 4) / h);
      const buf = term.buffer.active;
      if (targetRow !== buf.cursorY) return;
      const diff = targetCol - buf.cursorX;
      if (diff === 0) return;
      const arrow = diff > 0 ? '\x1b[C' : '\x1b[D';
      sendText(arrow.repeat(Math.min(Math.abs(diff), 200)));
    };

    // ── 尺寸 ──
    // ResizeObserver 在移动端会被极频繁触发（地址栏收放、键盘弹出），必须等它停稳 +
    // 变化检测，否则 write→resize→fit→write 会转成死循环，表现为花屏。
    let resizeTimer = 0;
    const ro = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const size = measureSize();
        if (!size) return;
        // 重连那一刻键盘和提问区把终端挤得不足 5 行就没开；现在够了，补开
        if (!openedRef.current) { sendOpenTerminal(size); return; }
        if (size.cols === sentSizeRef.current?.cols && size.rows === sentSizeRef.current.rows) return;
        sendResize(size);
      }, RESIZE_SETTLE_MS);
    });
    if (containerRef.current) ro.observe(containerRef.current);

    // 网页字体晚到的自愈（见 terminal-io.js 的 installWebFontRefit）：字体一到，
    // 格子就从回退字体的尺寸变成 JetBrains Mono 的尺寸，而 xterm 只在 open() 量过一次。
    const disposeFontRefit = installWebFontRefit(term, () => {
      const grid = `${term.cols}x${term.rows}`;
      const size = measureSize();
      if (!size || !openedRef.current) return;
      if (`${size.cols}x${size.rows}` === grid) return;
      sendResize(size, { declare: true });
    });

    // 输入法定位：直连模式下打拼音时候选框必须画在光标处（见 terminal-ime.js）
    const imeHandle = attachImeCursorSync(term, containerRef.current);
    // 输入法开着时的符号与退格（直接上屏 / 符号挂成待定文字 / 输入法接管的 Backspace），见 terminal-ime.js
    term.attachCustomKeyEventHandler((e) => !isImeProcessKeydown(e));
    const imeCommitHandle = attachImeCommitInput(term, containerRef.current);

    // 粘贴 / 拖入文件（手机上少用，但平板接键盘、或桌面浏览器打开 /m 时是有效入口）
    const uploadHandle = attachUploadHandlers(containerRef.current, {
      onFiles: (files) => { uploadFiles(files); },
      onDragState: setDragActive,
    });

    const onTouchCancel = () => { cancelLongPress(); longPressFired = false; };

    const el = containerRef.current;
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchCancel, { passive: true });

    return () => {
      cancelLongPress();
      clearTimeout(resizeTimer);
      ro.disconnect();
      disposeTouchScroll();
      disposeFontRefit();
      imeHandle.dispose();
      imeCommitHandle.dispose();
      uploadHandle.dispose();
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchCancel);
      closeViewer();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ── pty_data ──
  // 关键时序：先注册 listener 再发 open_terminal，否则 zmx 刚 attach 时发的终端初始化与整屏重绘会丢，
  // 终端只剩一个光标在闪。
  useEffect(() => {
    if (!ws) return undefined;
    const output = subscribePtyOutput(ws, machineId, sessionId, () => termRef.current);
    outputRef.current = output;

    openedRef.current = false;
    openSentRef.current = false;
    // 隐藏的面板量不到尺寸就**不开**，绝不拿猜的默认值去开 —— visible 效应会在它
    // 真正显示出来时带真实尺寸开。
    function tryOpen() {
      const size = measureSize();
      if (size) sendOpenTerminal(size);
    }
    if (ws.readyState === WebSocket.OPEN) tryOpen();
    else ws.addEventListener('open', tryOpen, { once: true });

    return () => {
      output.dispose();
      outputRef.current = null;
      ws.removeEventListener('open', tryOpen);
      transport.reset();   // 还在等直连的那次打开作废，直连订阅退掉
    };
  }, [machineId, sessionId, ws]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    outputRef.current?.setPanelVisible(visible);
    transport.setVisible(visible);
  }, [machineId, sessionId, ws, visible]); // eslint-disable-line react-hooks/exhaustive-deps

  // 显示出来时把尺寸重新宣告一遍（declare 绕过 relay 的「尺寸没变就不下发」去重）；
  // 切走标签、整页切到后台都撤销它。后台要在页面被冻结之前就发出去，所以听 visibilitychange。
  useEffect(() => {
    if (!visible) return undefined;
    let attempts = 0;
    let timer = 0;
    const settle = () => {
      const size = measureSize();
      if (size) {
        if (!openedRef.current) sendOpenTerminal(size);
        else sendResize(size, { declare: true });
      } else if (++attempts < 3) {
        // 手机渲染慢，这一刻还量不到就再等两轮，绝不退而求其次发一个假尺寸
        timer = setTimeout(settle, 150);
      }
    };
    const start = () => { attempts = 0; timer = setTimeout(settle, 100); };
    const onVisibility = () => {
      clearTimeout(timer);
      if (pageHidden()) releaseSize();
      else start();
    };
    if (!pageHidden()) start();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      clearTimeout(timer);
      releaseSize();
    };
  }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

  // 「⌨ 直连」：解开 / 压回 xterm 的隐藏 textarea。
  // 打开后按键直达 PTY（TUI 的 y/n、vim 这类逐键交互只能这么用），代价是输入法归 xterm 管。
  useEffect(() => {
    const textarea = containerRef.current?.querySelector('.xterm-helper-textarea');
    if (!textarea) return;
    // 断线时不收起：这时敲的字先暂存，连回来再发（pending-input.ts），键盘一收一弹反而打断输入
    if (directKeyboard) {
      textarea.removeAttribute('readonly');
      textarea.inputMode = 'text';
      termRef.current?.focus();
    } else {
      textarea.inputMode = 'none';
      textarea.setAttribute('readonly', '');
      textarea.blur();
    }
  }, [directKeyboard]);

  useEffect(() => {
    if (!permissionPending || !visible || !connected) {
      setPermissionOptions([]);
      return;
    }
    const term = termRef.current;
    const refresh = () => {
      const next = readPermissionOptions(term);
      setPermissionOptions(current => next.length === current.length && next.every((label, i) => current[i] === label) ? current : next);
    };
    refresh();
    const parsed = term.onWriteParsed(refresh);
    const resized = term.onResize(refresh);
    return () => { parsed.dispose(); resized.dispose(); };
  }, [permissionPending, visible, connected]);

  return (
    <div style={{
      flex: 1, minHeight: 0, display: visible ? 'flex' : 'none',
      flexDirection: 'column', background: T.termBase, overflow: 'hidden',
    }}>
      {machineOffline && <ReconnectBanner machineId={machineId} />}
      {ended && <SessionEndedBanner onClose={() => onClose(machineId, sessionId)} />}
      <div style={{ flex: 1, minHeight: 0, position: 'relative' }}>
        <PendingInputNotice state={connected && pendingInput.state === 'queued' ? 'empty' : pendingInput.state} count={pendingInput.count} />
        <div
          ref={containerRef}
          style={{
            width: '100%', height: '100%', padding: '4px',
            // 终端自己处理全部手势。不写这行的话浏览器默认是 touch-action: auto，
            // 会先花几十毫秒判断这是不是页面平移/缩放手势，再把事件给我们；
            // 加上 xterm 的 .xterm-viewport 本身是 overflow-y:scroll，iOS 还会在
            // 它身上做回弹。两者叠起来就是滑动起步发涩、中途被打断。
            touchAction: 'none',
            // 长按时不要弹 iOS 的系统放大镜/菜单，长按已被我们用来选中整行
            WebkitTouchCallout: 'none',
          }}
        />
        {dragActive && (
          <div style={{
            position: 'absolute', inset: 4, zIndex: 25,
            border: `2px dashed ${T.termAccent}`, borderRadius: '8px',
            background: T.termAccentDim,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: T.termAccent, fontSize: '0.9rem', fontFamily: 'monospace',
            pointerEvents: 'none',
          }}>{t('mobile.dropToUpload')}</div>
        )}
        {copyFallback !== null && (
          <div
            onClick={() => setCopyFallback(null)}
            style={{
              position: 'fixed', inset: 0, zIndex: 70,
              background: 'rgba(0,0,0,0.6)',
              display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
            }}
          >
            <div
              onClick={e => e.stopPropagation()}
              style={{
                background: '#161b22', borderTop: '1px solid rgba(255,255,255,0.12)',
                borderTopLeftRadius: '14px', borderTopRightRadius: '14px',
                padding: '14px 16px calc(14px + env(safe-area-inset-bottom, 0px))',
              }}
            >
              <div style={{ color: '#e6edf3', fontSize: '0.88rem', fontWeight: 600, marginBottom: '4px' }}>
                {t('mobile.copyBlockedTitle')}
              </div>
              <div style={{ color: '#8b949e', fontSize: '0.74rem', marginBottom: '10px' }}>
                {t('mobile.copyBlockedHint')}
              </div>
              {/* 这里必须是真 textarea 且允许原生长按：终端容器上那两条
                  WebkitTouchCallout:none / touchAction:none 会掐掉 iOS 的选择菜单，
                  所以在这儿显式开回来。 */}
              <textarea
                readOnly
                value={copyFallback}
                aria-label={t('mobile.copyTextAria')}
                style={{
                  width: '100%', height: '32vh', resize: 'none',
                  background: '#0d1117', color: '#e6edf3',
                  border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px',
                  padding: '10px', fontSize: '16px', fontFamily: 'monospace',
                  WebkitTouchCallout: 'default', WebkitUserSelect: 'text', userSelect: 'text',
                  touchAction: 'auto',
                }}
              />
              <button
                type="button"
                onClick={() => setCopyFallback(null)}
                style={{
                  width: '100%', minHeight: '46px', marginTop: '10px', borderRadius: '8px',
                  border: '1px solid rgba(255,255,255,0.12)', background: 'transparent',
                  color: '#8b949e', fontSize: '0.88rem',
                }}
              >{t('common.close')}</button>
            </div>
          </div>
        )}

        {/* 手动粘贴面板：HTTP 页面读不到剪贴板时的兜底。
            这里的 textarea 必须可编辑（复制那个是 readOnly）—— 用户要往里长按粘贴。
            同样要把 iOS 的长按菜单显式开回来：终端容器上那两条
            WebkitTouchCallout:none / touchAction:none 会把它掐掉。 */}
        {pasteFallback !== null && (
          <div
            onClick={() => setPasteFallback(null)}
            style={{
              position: 'fixed', inset: 0, zIndex: 70,
              background: 'rgba(0,0,0,0.6)',
              display: 'flex', flexDirection: 'column', justifyContent: 'flex-end',
            }}
          >
            <div
              onClick={e => e.stopPropagation()}
              style={{
                background: '#161b22', borderTop: '1px solid rgba(255,255,255,0.12)',
                borderTopLeftRadius: '14px', borderTopRightRadius: '14px',
                padding: '14px 16px calc(14px + env(safe-area-inset-bottom, 0px))',
              }}
            >
              <div style={{ color: '#e6edf3', fontSize: '0.88rem', fontWeight: 600, marginBottom: '4px' }}>
                {t('mobile.pasteBlockedTitle')}
              </div>
              <div style={{ color: '#8b949e', fontSize: '0.74rem', marginBottom: '10px' }}>
                {t('mobile.pasteBlockedHint')}
              </div>
              <textarea
                value={pasteFallback}
                onChange={e => setPasteFallback(e.target.value)}
                aria-label={t('mobile.pasteTextAria')}
                autoFocus
                style={{
                  width: '100%', height: '28vh', resize: 'none',
                  background: '#0d1117', color: '#e6edf3',
                  border: '1px solid rgba(255,255,255,0.12)', borderRadius: '8px',
                  padding: '10px', fontSize: '16px', fontFamily: 'monospace',
                  WebkitTouchCallout: 'default', WebkitUserSelect: 'text', userSelect: 'text',
                  touchAction: 'auto',
                }}
              />
              {notice?.error && <div role="alert" style={{ color: T.danger }}>{notice.text}</div>}
              <div style={{ display: 'flex', gap: '8px', marginTop: '10px' }}>
                <button
                  type="button"
                  onClick={() => setPasteFallback(null)}
                  style={{
                    flex: 1, minHeight: '46px', borderRadius: '8px',
                    border: '1px solid rgba(255,255,255,0.12)', background: 'transparent',
                    color: '#8b949e', fontSize: '0.88rem',
                  }}
                >{t('common.cancel')}</button>
                <button
                  type="button"
                  onClick={() => sendPasted(pasteFallback)}
                  disabled={!pasteFallback}
                  style={{
                    flex: 1, minHeight: '46px', borderRadius: '8px', border: 'none',
                    background: pasteFallback ? T.termAccentFill : 'rgba(255,255,255,0.08)',
                    color: pasteFallback ? T.termOnAccent : '#8b949e',
                    fontSize: '0.88rem', fontWeight: 600,
                  }}
                >{t('mobile.sendToTerminal')}</button>
              </div>
            </div>
          </div>
        )}
        {notice && pasteFallback === null && (
          <div style={{
            position: 'absolute', bottom: 8, left: 8, right: 8, zIndex: 20,
            background: notice.error ? T.termDanger : T.termAccentFill,
            color: notice.error ? T.termBase : T.termOnAccent, borderRadius: T.radiusSm, padding: '5px 12px',
            fontSize: '0.75rem', fontFamily: 'monospace',
            overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
            pointerEvents: 'none',
          }}>{notice.text}</div>
        )}
      </div>

      <div className="mobile-terminal-dock">
      <div className="mobile-terminal-composer" style={{
        display: 'flex', gap: '6px', padding: '5px 8px',
        borderTop: `1px solid ${T.termBorder}`, background: T.termBase, flexShrink: 0,
      }}>
        <TerminalComposer
          skillContext={{ ws, machineId, sessionId, harness, supportsSkills }}
          ref={composerRef}
          draft={draft}
          disabled={!connected}
          disabledHint={ended ? t('terminal.sessionEnded') : undefined}
          onSendText={sendText}
          onBeforeSendLine={scrollToBottom}
          isBracketedPaste={() => termRef.current.modes.bracketedPasteMode}
          placeholder={directKeyboard ? t('mobile.composerDirect') : t('mobile.composerPlaceholder')}
          inputStyle={{ padding: '10px 12px', minHeight: 44 }}
        />
      </div>

      <MobileKeyBar
        disabled={!connected}
        harness={harness}
        permissionPending={permissionPending}
        options={permissionOptions}
        onSendText={sendText}
        onSendToProgram={sendToProgram}
        onSendLine={() => composerRef.current?.sendLine()}
        onInsertNewline={() => composerRef.current.insertNewline()}
        onPickImage={() => fileInputRef.current?.click()}
        onScrollToBottom={scrollToBottom}
        onPaste={paste}
        onSlashCommand={(cmd) => sendSlashCommand(sendText, cmd)}
        onCopyAll={() => {
          const term = termRef.current;
          if (!term) return;
          // 有选区（长按选的那一行）就复制它，否则复制整个终端缓冲区，与桌面版「复制」一致
          const sel = readSelection();
          if (sel) { copy(sel, tNow('mobile.copiedSelection')); term.clearSelection(); return; }
          term.selectAll();
          const all = term.getSelection();
          term.clearSelection();
          if (all) copy(all.replace(/\s+$/, ''), tNow('mobile.copiedTerminal'));
        }}
        onCopyCommand={() => {
          const term = termRef.current;
          if (!term) return;
          // 长按只能选一行，selectionAsCommand 会把这一行所在的整条命令找全再拼成一行
          const command = selectionAsCommand(term, harness);
          if (!command) { notify(tNow('mobile.selectCommandFirst'), true); return; }
          copy(command, tNow('mobile.copiedCommand'));
          term.clearSelection();
        }}
        directKeyboard={directKeyboard}
        onToggleDirectKeyboard={() => setDirectKeyboard(v => !v)}
      />
      </div>

      {/* 相册选图：手机上没有拖拽、粘贴也不顺手，这个按钮才是主入口。
          accept="image/*" 在 iOS 上会同时给出「照片图库 / 拍照 / 浏览文件」。 */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          // 清空 value，否则连续选同一张图不会再触发 change
          e.target.value = '';
          if (files.length) uploadFiles(files);
        }}
      />
    </div>
  );
}
