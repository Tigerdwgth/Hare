import { memo, useEffect, useRef, useState } from 'react';
import SessionEndedBanner from '../SessionEndedBanner';
import { useCommittedCallback } from '../useCommittedCallback';
import MountWhenShown from '../MountWhenShown';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { openTerminal } from '../open-terminal';
import {
  subscribePtyOutput, installWebFontRefit, formatTextBlock, FOCUS_TERMINAL_EVENT, RESIZE_SETTLE_MS,
} from '../terminal-io';
import { attachTerminalTouchScroll, TAP_MAX_MOVE_PX } from '../terminal-touch-scroll';
import { buildClickSequence, clientXYToCell } from '../terminal-mouse-click';
import { useTerminalDocuments } from '../terminal-show-links';
import { attachImeCursorSync, attachImeCommitInput, isImeProcessKeydown } from '../terminal-ime';
import { copyTextToClipboard, systemClipboard } from '../clipboard';
import { selectionAsCommand, selectionText } from '../terminal-command-copy';
import { sendAgentCommand } from '../agent-line';
import { attachUploadHandlers, inferFileName, quotePath } from '../terminal-upload';
import { useTerminalSession } from '../useTerminalSession';
import TerminalComposer from '../TerminalComposer';
import { draftOf } from '../composer-draft';
import { createDraftStore } from '../composer-drafts';
import { useDelivery } from '../native/share';
import ModelPicker from '../ModelPicker';
import { hasModelKey } from '../agent-model';
import MobileKeyBar, { MobileSendKeys } from './MobileKeyBar';
import { CopySheet, PasteSheet } from './ClipboardSheets';
import { createTouchSelection } from './terminal-touch-select';
import { listOpen, readPermissionOptions } from './permission-options';
import { useT } from '../i18n/react';
import { t as tNow } from '../i18n';
import { describeServerMessage } from '../i18n/server-errors';
import { useTheme, xtermTheme } from '../theme';
import PendingInputNotice from '../PendingInputNotice';
import { useMediaQuery } from '../useMediaQuery';
import InHalf from '../split/InHalf';

// 手机版终端。协议部分（open/resize/release、写入合批、字节编码）与桌面版共用
// src/terminal-io.js；手势部分复用 terminal-touch-scroll / terminal-mouse-click；
// 输入框复用 TerminalComposer。这里只负责「手机上的接线与布局」。
//
// 与桌面版 TerminalPanel 的差别（都是手机专有需求，不是简化）：
//  · 输入默认走 composer，xterm 的 helper textarea 被 readonly + inputMode=none 压住
//    （不压的话它一获焦就弹键盘且收不回去）；需要逐键交互（y/n、vim）时用「⌨ 直连」打开它。
//  · 直连模式下中文输入法的候选框要跟着光标走 —— 见 terminal-ime.js（全屏 TUI 光标不动，
//    xterm 自己不会同步 textarea 位置，候选框会被画到屏幕外）。
//  · 触屏没有「拖选」：长按选中一行，按住接着拖选几行或一行里的一段，松手复制（terminal-touch-select.ts）。
//  · 相册选图走 <input type="file">：手机上没有拖拽，粘贴也不顺手。
//
// 界面文字：渲染里用 useT() 的 t；提示条（notify）的文字用 tNow —— 它们多半在首次挂载时
// 注册的 xterm 手势回调里触发，那个闭包里的 t 停在挂载那一刻的语言上。

const TAP_MAX_MS = 300;        // 超过这个时长不再算「点一下」
const LONG_PRESS_MS = 500;     // 长按多久开始选文字
const UPLOAD_WAIT_MS = 15_000;     // 选完图回来时没连上：等重连等这么久再报没传
const HIDDEN_DETACH_MS = 60_000;   // 切走这么久之后不再收这个终端的输出
const OPTIONS_GONE_MS = 150;       // 屏幕上读不到权限选项这么久才收起它们
// 左边站着会话列表（320 px）时，右边剩下不到 808 px：输入框和按键还是上下两行。很矮的窗口里总是一行（terminal-controls.css）
const TWO_ROWS = '(max-width: 1127px) and (min-height: 431px)';

const pageHidden = () => document.visibilityState === 'hidden';

// memo：会话列表一变 MobileShell 就整体重渲染，而终端面板的 props 那时并没有变
export default memo(MobileTerminalTab);

/** 没有新的（undefined）就用上一次的 */
function useLastKnown(value) {
  const [last, setLast] = useState(value);
  if (value === undefined || value === last) return last;
  setLast(value);
  return value;
}

function MobileTerminalTab(props) {
  return <MountWhenShown visible={props.visible}><MobileTerminal {...props} /></MountWhenShown>;
}

function MobileTerminal({ machineId, sessionId, ws, command, cwd, harness: listedHarness = undefined, supportsSkills = false, supportsModel = false, asking = false, folderId = undefined, directUrls = undefined, visible, side = undefined, besideList = false, permissionPending: listedPermission, connected = ws?.readyState === WebSocket.OPEN, machineOffline = false, ended = false, drafts = undefined, onClose }) {
  const t = useT(), twoRows = useMediaQuery(TWO_ROWS) && besideList;
  // 开发机不在线时会话不在列表里：照最后知道的画，按键行和输入框就不会收起一块又长回来
  const harness = useLastKnown(listedHarness), permissionPending = useLastKnown(ended ? false : listedPermission);
  const documents = useTerminalDocuments({ machineId, sessionId }, message => notify(message, true));
  // 终端区永远是深底；强调色（光标、选区、发送按钮、提示条）取 term* 令牌，跟着用户选的强调色变
  const T = useTheme();
  const containerRef = useRef(null);
  const termRef = useRef(null);
  // 换了强调色：已经建好的 xterm 换光标与选区色
  useEffect(() => { if (termRef.current) termRef.current.options.theme = xtermTheme(T); }, [T]);
  const fitRef = useRef(null);
  const outputRef = useRef(null);
  // 打开 / 尺寸 / 输入 / 上传 / 直连的接线，与桌面版共用。
  // 整页切到后台时也当量不到尺寸：手机的窄尺寸已经撤销了（见下面的 visible 效应），这期间键盘收起、字体到货、
  // 重连、直连断开都不能再把它报上去，否则电脑上开着的同一个会话又被压窄。回到前台时补报、补开。
  const session = useTerminalSession({
    machineId, sessionId, ws, directUrls, command, cwd, folderId, connected, ended, machineOffline, containerRef, termRef, fitRef,
    sizeWithheld: pageHidden, uploadWaitMs: UPLOAD_WAIT_MS,
  });
  const {
    transport, uploadRef, pendingInput, sendText, whenSendable, isOpened, isSizeSent, forgetOpen, detach, outputTerm, scrollToBottom,
    measureSize, sendOpenTerminal, sendResize, releaseSize, closeViewer,
  } = session;
  const composerRef = useRef(null);
  const [draft] = useState(() => draftOf(drafts ?? createDraftStore(), machineId, sessionId));
  const fileInputRef = useRef(null);
  const noticeTimerRef = useRef(null);

  const [notice, setNotice] = useState(null);                  // { text, error }
  // 浏览器拒绝自动复制时，把内容摊出来让用户自己长按拷贝
  const [copyFallback, setCopyFallback] = useState(null);      // 要手动拷贝的文本
  const [pasteFallback, setPasteFallback] = useState(null);    // null=不显示；字符串=手动粘贴框里的内容
  const [dragActive, setDragActive] = useState(false);
  const [directKeyboard, setDirectKeyboard] = useState(false);
  const [permissionOptions, setPermissionOptions] = useState([]);
  const [scrolledUp, setScrolledUp] = useState(false);

  /** 选中的文字，屏幕折开的行拼回去（terminal-command-copy.js）。 */
  const readSelection = useCommittedCallback(() => selectionText(termRef.current, harness));

  // 发送文字前将浏览器终端滚动到底部。
  function sendToProgram(text) {
    scrollToBottom();
    return sendText(text);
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
      onFailure: (t) => { dropFocus(); setCopyFallback(t); },
    });
  }

  // 面板关掉时会把焦点还给打开前的元素。收起了键盘的输入框仍留着焦点，还给它就把键盘又顶出来了
  function dropFocus() {
    document.activeElement.blur();
  }

  function pasteByHand() {
    dropFocus();
    setPasteFallback('');
  }

  // 粘贴。和复制是一体两面：HTTP（非 secure context）页面上 navigator.clipboard 根本不存在，
  // 存在也可能被浏览器当场拒绝 —— 两种都必须有出口，否则又是「点了没反应」
  // （2026-09-22 复制那次栽的就是这个，见 LESSONS_LEARNED）。
  // 兜底是弹一个真 textarea 让用户自己长按粘贴，这条路 100% 有效。
  function paste() {
    const clipboard = systemClipboard();
    if (!clipboard?.readText) { pasteByHand(); return; }
    clipboard.readText()
      .then((text) => {
        if (!termRef.current) return;
        if (!text) { notify(tNow('terminal.clipboardEmpty')); return; }
        sendPasted(text);
      })
      .catch(() => { if (termRef.current) pasteByHand(); });
  }

  // 粘贴进来的一段文字和输入框同一套规则：多行按 bracketed paste 发（见 terminal-io.js 的
  // formatTextBlock），否则每个换行都等于按一次回车，Claude Code 会先把第一行提交出去。
  function sendPasted(text) {
    const term = termRef.current;
    if (!term) return;
    if (sendToProgram(formatTextBlock(text, term.modes.bracketedPasteMode))) {
      setPasteFallback(null);
      notify(tNow('terminal.pasted'));
    } else {
      setPasteFallback(text);
      notify(tNow('mobile.notConnectedRetry'), true);
    }
  }

  // 粘贴/拖入/相册选出的文件 → 开发机落盘 → 回执里的路径敲进终端（尾随空格，方便接着打字）。
  // 为什么不直接把字节塞进 PTY：claude 跑在开发机上，只能读它自己的本地路径
  // （完整来龙去脉见 terminal-upload.js 顶部）。手机上读一张大图要好几百毫秒、选图时页面还可能被
  // 系统相册切到后台，期间 ws 常会重连 —— 连接现取、回执前断线都由上传通道处理。
  function uploadFiles(files) {
    for (const file of files) {
      const name = inferFileName(file);
      notify(tNow('terminal.uploading', { name }));
      uploadRef.current.upload({
        file, name, machineId, sessionId,
        onWait: () => notify(tNow('mobile.uploadWaiting', { name })),
        onResult: (result) => {
          // result.error 可能是开发机回执里的原文（file_uploaded.error），也可能是上传通道自己的说明
          if (!result.ok) { notify(tNow('terminal.uploadFailed', { name, error: describeServerMessage(result) }), true); return; }
          // 等连接时切走了：这条连接上还没打开过它，开发机那边没有 PTY 可写。先存着，打开后再敲进去
          scrollToBottom();
          pendingInput.input(`${quotePath(result.path)} `);
          notify(tNow('terminal.inserted', { name }));
        },
      });
    }
  }

  // 从别的 app 分享进来的内容。文件要连上了才能传，等连上再放
  useDelivery(draft, visible && connected, ({ text, files }) => {
    if (text) composerRef.current.insertText(text);
    uploadFiles(files);
  });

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
    // 不在最底下时「回到最新」亮起来。全屏程序（备用屏）里没有可滚的历史，两个数一直相等
    term.onRender(() => setScrolledUp(term.buffer.active.viewportY < term.buffer.active.baseY));

    const mouseActive = () => term.modes.mouseTrackingMode !== 'none';
    const cellSize = () => {
      const dim = term._core?._renderService?.dimensions?.css?.cell;
      return { w: dim?.width || 8, h: dim?.height || 18 };
    };

    const selection = createTouchSelection(term, containerRef.current, cellSize);
    let pressedAt = 0;   // 手指按下那一刻（事件自带的时间）
    let tapStartX = 0;
    let tapStartY = 0;
    let longPressTimer = 0;
    const movedAway = (point) => Math.abs(point.clientX - tapStartX) > TAP_MAX_MOVE_PX
      || Math.abs(point.clientY - tapStartY) > TAP_MAX_MOVE_PX;
    // 页面忙的时候，手指早就滑走或抬起了，事件却还排在队里，长按的定时器先到了点。
    // 事件带着它发生的时间：长按时间还没到就滑走或抬起的不是长按，收回选择，照滚动或点击处理
    const isSelecting = (e, point, lifted = false) => {
      if (selection.isActive() && e.timeStamp - pressedAt < LONG_PRESS_MS && (lifted || movedAway(point))) {
        selection.stop();
        term.clearSelection();
      }
      return selection.isActive();
    };
    const disposeTouchScroll = attachTerminalTouchScroll(term, containerRef.current, sendText, e => isSelecting(e, e));

    const cancelLongPress = () => {
      if (longPressTimer) { clearTimeout(longPressTimer); longPressTimer = 0; }
    };

    // 长按选中、按住接着拖着选（terminal-touch-select.ts），松手复制。
    //
    // 为什么「选中」在定时器里、「复制」留到 touchend：HTTP 页面拿不到
    // navigator.clipboard，复制要回退 document.execCommand，而它**必须在用户手势的
    // 调用栈里**才生效。touchend 是真手势，定时器不是。

    const onTouchStart = (e) => {
      pressedAt = e.timeStamp;
      tapStartX = e.touches[0].clientX;
      tapStartY = e.touches[0].clientY;
      selection.stop();
      cancelLongPress();
      longPressTimer = setTimeout(() => {
        longPressTimer = 0;
        selection.start({ x: tapStartX, y: tapStartY });
      }, LONG_PRESS_MS);
    };

    const onTouchMove = (e) => {
      const cur = e.touches[0];
      if (isSelecting(e, cur)) { selection.move({ x: cur.clientX, y: cur.clientY }); return; }
      // 长按到点之前手指就挪开了：是滚动
      if (movedAway(cur)) cancelLongPress();
    };

    const onTouchEnd = (e) => {
      cancelLongPress();
      const ct = e.changedTouches[0];
      if (isSelecting(e, ct, true)) {
        selection.stop();
        const text = readSelection();
        if (text.trim()) copy(text, tNow('mobile.copiedSelection'));
        else notify(tNow('mobile.emptySelection'));
        return;
      }
      if (e.timeStamp - pressedAt > TAP_MAX_MS || movedAway(ct)) return;
      if (term.hasSelection()) { term.clearSelection(); return; }

      const rect = containerRef.current.getBoundingClientRect();
      const { w, h } = cellSize();
      const screen = term.element.querySelector('.xterm-screen').getBoundingClientRect();
      // 最后一行下面还有一点不够一行的空，点在那里算最后一行
      documents.tap(term, Math.floor((ct.clientX - screen.left) / w) + 1, Math.min(Math.floor((ct.clientY - screen.top) / h) + 1, term.rows), () => moveCursor(ct, rect, w, h));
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
        if (!isOpened()) { sendOpenTerminal(size); return; }
        if (!isSizeSent(size)) sendResize(size);
      }, RESIZE_SETTLE_MS);
    });
    if (containerRef.current) ro.observe(containerRef.current);

    // 网页字体晚到的自愈（见 terminal-io.js 的 installWebFontRefit）：字体一到，
    // 格子就从回退字体的尺寸变成 JetBrains Mono 的尺寸，而 xterm 只在 open() 量过一次。
    const disposeFontRefit = installWebFontRefit(term, () => {
      const grid = `${term.cols}x${term.rows}`;
      const size = measureSize();
      if (!size || !isOpened()) return;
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

    const onTouchCancel = () => { cancelLongPress(); selection.stop(); };

    const el = containerRef.current;
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchCancel, { passive: true });

    return () => {
      cancelLongPress();
      selection.stop();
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
    const output = subscribePtyOutput(ws, machineId, sessionId, outputTerm);
    outputRef.current = output;

    forgetOpen();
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
        if (!isOpened()) sendOpenTerminal(size);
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

  // 切走满一分钟就不再收它的输出：挨个看过的十个会话否则都一直经蜂窝网推过来、写进各自的 xterm。
  // 再显示时上面的 settle 重新打开，画面由开发机重放；输入框草稿、xterm 都还在。
  // 有上传在等回执就再等一轮：路径要敲进终端，而最后一个观众走后开发机那边的 PTY 就关了。
  useEffect(() => {
    if (visible) return undefined;
    const timer = setInterval(() => {
      if (uploadRef.current.busy()) return;
      clearInterval(timer);
      detach();
    }, HIDDEN_DETACH_MS);
    return () => clearInterval(timer);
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

  // 平板左右分屏：正在另一半打着字时点到这一半，键盘不收，接着打的字进这个会话（MobileShell）
  const takeKeyboard = useCommittedCallback(() => { if (directKeyboard) termRef.current.focus(); else composerRef.current.focus(); });
  useEffect(() => {
    if (!visible) return undefined;
    const onFocusRequest = ({ detail }) => { if (detail.machineId === machineId && detail.sessionId === sessionId) takeKeyboard(); };
    window.addEventListener(FOCUS_TERMINAL_EVENT, onFocusRequest);
    return () => window.removeEventListener(FOCUS_TERMINAL_EVENT, onFocusRequest);
  }, [visible, machineId, sessionId, takeKeyboard]);

  // 断线时选项留着（按不动）：连回来时终端先清空再重放，那一下读不到选项，过一会儿还是没有才收起，终端就不会跟着变高变矮
  useEffect(() => {
    if (!permissionPending || !visible) {
      setPermissionOptions([]);
      return;
    }
    const term = termRef.current;
    const show = next => setPermissionOptions(current => next.length === current.length && next.every((label, i) => current[i] === label) ? current : next);
    let missing = 0;
    const refresh = () => {
      const next = readPermissionOptions(term);
      if (next.length) show(next);
      else missing ||= setTimeout(() => { missing = 0; show(readPermissionOptions(term)); }, OPTIONS_GONE_MS);
    };
    refresh();
    const parsed = term.onWriteParsed(refresh);
    const resized = term.onResize(refresh);
    return () => { clearTimeout(missing); parsed.dispose(); resized.dispose(); };
  }, [permissionPending, visible]);

  return (
    // As high as its parts need, so that a question above it gives way first (MobileShell); then the answers scroll
    <div className="mobile-terminal" data-side={side} data-two-rows={twoRows || undefined} style={{
      flex: '1 1 auto', minHeight: 0, display: visible ? 'flex' : 'none',
      flexDirection: 'column', background: T.termBase, overflow: 'hidden',
    }}>
      {ended && <SessionEndedBanner onClose={() => onClose(machineId, sessionId)} />}
      <div className="mobile-terminal-screen">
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
            // 长按时不要弹 iOS 的系统放大镜/菜单，长按已被我们用来选文字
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
        {/* 切走的终端还挂着：面板跟着收起，不然它在 display:none 里仍占着返回键和 Esc */}
        {visible && copyFallback !== null && <InHalf><CopySheet text={copyFallback} onClose={() => setCopyFallback(null)} /></InHalf>}
        {visible && pasteFallback !== null && <InHalf><PasteSheet value={pasteFallback} error={notice?.error ? notice.text : undefined}
          onChange={setPasteFallback} onSend={() => sendPasted(pasteFallback)} onClose={() => setPasteFallback(null)} /></InHalf>}
        {notice && pasteFallback === null && (
          <div style={{
            position: 'absolute', bottom: 8, left: 8, right: 8, zIndex: 20,
            background: notice.error ? T.termDanger : T.termAccentFill,
            color: notice.error ? T.termBase : T.termOnAccent, borderRadius: T.radiusSm, padding: '5px 12px',
            fontSize: T.fontCaption, fontFamily: 'monospace',
            display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 3, overflow: 'hidden', overflowWrap: 'anywhere',
            pointerEvents: 'none',
          }}>{notice.text}</div>
        )}
      </div>

      <div className="mobile-terminal-dock" style={{
        '--dock': T.termPanel, '--dock-key': T.termKey, '--dock-line': T.termBorder,
        '--dock-text': T.termText, '--dock-muted': T.termMuted, '--dock-font': T.fontSans, '--dock-shadow': T.shadow,
        '--dock-accent': T.termAccent, '--dock-accent-dim': T.termAccentDim, '--dock-accent-line': T.termBorderAccent,
        '--dock-accent-fill': T.termAccentFill, '--dock-on-accent': T.termOnAccent,
      }}>
      <div className="mobile-terminal-composer">
        <TerminalComposer
          skillContext={{ ws, machineId, sessionId, harness, supportsSkills }}
          ref={composerRef}
          draft={draft}
          visible={visible}
          offline={!connected}
          ended={ended}
          onSendText={sendText}
          whenSendable={whenSendable}
          onBeforeSendLine={scrollToBottom}
          isBracketedPaste={() => termRef.current.modes.bracketedPasteMode}
          placeholder={directKeyboard ? t('mobile.composerDirect') : undefined}
          inputStyle={{ padding: `11px ${harness === 'agy' ? 94 : 46}px 11px 12px`, minHeight: 44, background: T.termBase, borderRadius: T.radiusLg }}
          action={hasText => <MobileSendKeys hasText={hasText} harness={harness} disabled={ended}
            onSend={() => composerRef.current.sendLine()} onSendNow={() => composerRef.current.sendNow()} />}
        />
      </div>

      <MobileKeyBar
        disabled={!connected}
        ended={ended}
        visible={visible}
        harness={harness}
        permissionPending={permissionPending}
        options={permissionOptions}
        onSendText={sendText}
        onSendToProgram={sendToProgram}
        onInsertNewline={() => composerRef.current.insertNewline()}
        onPickImage={() => fileInputRef.current?.click()}
        onScrollToBottom={scrollToBottom}
        scrolledUp={scrolledUp}
        onPaste={paste}
        onSlashCommand={(cmd) => sendAgentCommand(sendText, cmd, harness)}
        picker={hasModelKey({ harness, supportsModel }) ? <ModelPicker context={{ ws, machineId, sessionId, harness, supportsModel }} asking={asking} disabled={!connected} listOpen={() => listOpen(termRef.current)}
          onSend={text => { sendText(text); scrollToBottom(); }} /> : undefined}
        onCopyAll={() => {
          const term = termRef.current;
          if (!term) return;
          // 有选区（长按选的）就复制它，否则复制整个终端缓冲区，与桌面版「复制」一致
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
          // 长按选中其中一行就够，selectionAsCommand 会把它所在的整条命令找全再拼成一行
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
