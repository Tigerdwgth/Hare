import { memo, useEffect, useRef, useState } from 'react';
import ReconnectBanner, { SessionEndedBanner } from './ReconnectBanner';
import { useCommittedCallback } from './useCommittedCallback';
import MountWhenShown from './MountWhenShown';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { getLaunchCommand } from './launch-config';
import { attachTerminalTouchScroll } from './terminal-touch-scroll';
import { buildClickSequence, clientXYToCell } from './terminal-mouse-click';
import { attachTerminalPointer } from './terminal-pointer';
import { useTerminalDocuments } from './terminal-show-links';
import { clipboardKeyAction, isMacPlatform } from './terminal-clipboard-keys';
import { isTouchOnlyDevice } from './input-device';
import { loadSessionDocuments, prefetchChunk } from './lazy-chunk';
import { attachImeCursorSync, attachImeCommitInput, isImeProcessKeydown } from './terminal-ime';
import { openTerminal } from './open-terminal';
import {
  encodeInput, measureTerminalSize, subscribePtyOutput, installWebFontRefit, formatTextBlock, FOCUS_TERMINAL_EVENT,
  RESIZE_SETTLE_MS,
} from './terminal-io';
import { copyTextToClipboard as copyToClipboard } from './clipboard';
import { selectionAsCommand, selectionText } from './terminal-command-copy';
import { sendSlashCommand } from './slash-commands';
import TerminalToolbar from './TerminalToolbar';
import TerminalComposer from './TerminalComposer';
import { createDraftStore } from './composer-drafts';
import { imeTrace, buildDiagnosticReport } from './ime-trace';
import { attachUploadHandlers, inferFileName, quotePath } from './terminal-upload';
import { createUploadTransport } from './upload-transport';
import { createTerminalTransport } from './terminal-transport';
import ComposerAttachments from './ComposerAttachments';
import PendingInputNotice from './PendingInputNotice';
import { matchSessionShortcut } from './session-shortcuts';
import { usePendingInput } from './pending-input';
import { Icon } from './icons/Icon';
import { ICON_BUTTON_BOX } from './icons/icon-button';
import { useTheme, xtermTheme } from './theme';
import { t } from './i18n';
import { useLocale } from './i18n/react';
import {
  newAttachment, withUploadResult, retryingAttachment, readTextPreview, composeLineWithAttachments,
} from './composer-attachments';

// 「继续」按钮发给终端里 agent 的那句话
// i18n-allow: 发给 agent 的提示词（Claude Code 停在确认点时续跑），不随界面语言变
const CONTINUE_PROMPT = '继续';

// 开着终端的人多半会点右侧的「文档」：空闲时先把那块代码拉回来，点的时候只等清单。手机上不拉，省流量
if (!isTouchOnlyDevice()) prefetchChunk(loadSessionDocuments);

// memo：Dashboard 每次收到会话列表都会整体重渲染，终端面板的 props（会话标识、ws、可见性）
// 那时并没有变，没必要把每个面板连同几十个按钮再渲染一遍
export default memo(TerminalTab);

function TerminalTab({ visible = true, ...props }) {
  return <MountWhenShown visible={visible}><TerminalPanel {...props} visible={visible} /></MountWhenShown>;
}

function TerminalPanel({ machineId, sessionId, ws, command, cwd, harness = undefined, supportsSkills = false, folderId = undefined, directUrls = undefined, visible = true, connected = ws?.readyState === WebSocket.OPEN, machineOffline = false, ended = false, drafts = undefined, style }) {
  // 订阅界面语言：下面的回调大多挂在只建一次的 xterm 效应里，取词一律用调用那一刻的 t()（./i18n）
  useLocale();
  const documents = useTerminalDocuments({ machineId, sessionId }, message => notifyUpload(message, true));
  // 终端区永远是深底；强调色（光标、选区、回车键、提示条）取 term* 令牌，跟着用户选的强调色变
  const T = useTheme();
  const containerRef = useRef(null);
  const termRef = useRef(null);
  const outputRef = useRef(null);
  // 换了强调色：已经建好的 xterm 换光标与选区色（建的时候用的是当时的主题）
  useEffect(() => { if (termRef.current) termRef.current.options.theme = xtermTheme(T); }, [T]);
  const fitRef = useRef(null);
  const wsRef = useRef(ws);
  useEffect(() => { wsRef.current = ws; }, [ws]);
  // 本连接是否已经为该会话开过 PTY。ws 重连后 relay 侧的观众身份随连接销毁，需要重开。
  const openedRef = useRef(false);
  // open_terminal 是否真的已经在本连接上发出（有直连地址时要等直连握手，比 openedRef 晚两三秒）。
  // 断线期间暂存的按键要等它发出之后才能补发，否则开发机还没重新附着，字就丢了
  const openSentRef = useRef(false);
  // relay 手里这个观众的尺寸（open / resize 报上去的，release 之后没有）。容器变化后量出来还是它就不必再发
  const sentSizeRef = useRef(null);
  // 字节通道（terminal-transport.ts）：开发机开了直连就走直连，否则走 relay；直连断了经 relay 重开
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

  // 终端操作共用一条提示，拖入文件时另外高亮落点。
  const [uploadNotice, setUploadNotice] = useState(null);
  const [dragActive, setDragActive] = useState(false);
  // 没发出去的内容记在 drafts 里（composer-drafts.ts），会话改名、面板重建之后还在。
  // attachments：贴 / 拖进输入框的附件（结构见 composer-attachments.ts）
  const [draft] = useState(() => (drafts ?? createDraftStore()).of(machineId, sessionId));
  const [attachments, showAttachments] = useState(draft.attachments);
  const setAttachments = (change) => {
    draft.attachments = change(draft.attachments);
    showAttachments(draft.attachments);
  };
  // 上传通道（读文件、发送、回执配对、断线处理，见 upload-transport.ts）。终端里粘贴 / 拖入、输入框的附件、
  // 自动存的诊断都走它。放在效应里建：StrictMode 下效应会先清理一次再重跑，清理时 dispose 掉的那个不能再用。
  const uploadRef = useRef(null);
  useEffect(() => {
    const transport = createUploadTransport(() => wsRef.current);
    uploadRef.current = transport;
    // 会话改名时面板重建，上一个面板的上传通道连同等着的回执都作废了：没传完的在这里重新传
    for (const a of draft.attachments) if (a.status === 'uploading') startAttachment(a);
    return () => transport.dispose();
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  const noticeTimerRef = useRef(null);
  // composer（输入框 + IME/回车/工具键透传）已抽成共用组件，与手机版同一份实现。
  // 顶栏「⏎」按钮要触发整行发送，所以留一个 ref 调它的 sendLine。
  const composerRef = useRef(null);
  // 输入框左边回形针按钮背后的文件选择框：iPad / 触屏上没法拖文件进来，粘贴也不顺手，要有个点得到的入口
  const filePickerRef = useRef(null);
  const sendLine = () => composerRef.current?.sendLine();

  /** 选中的文字，屏幕折开的行拼回去（terminal-command-copy.js）。 */
  const readSelection = useCommittedCallback(() => selectionText(termRef.current, harness));

  // 量一次当前容器能容纳的尺寸（判据与下限见 terminal-io.js）
  function measureSize() {
    return measureTerminalSize(containerRef.current, termRef.current, fitRef.current);
  }

  // declare = 「本观众重新宣告尺寸」，relay 收到会绕过「尺寸没变就不下发」的去重强制下发。
  function sendResize(size, { declare = false } = {}) {
    const currentWs = wsRef.current;
    if (currentWs?.readyState !== WebSocket.OPEN) return;
    sentSizeRef.current = size;
    currentWs.send(JSON.stringify({
      type: 'terminal_resize', machineId, sessionId, ...size,
      ...(declare ? { declare: true } : {}),
    }));
  }

  // Open the PTY after the terminal has measured its grid.
  // 开发机开了直连就先建直连订阅（几毫秒；不成就退回 relay，最多多等两三秒），再带着订阅号经 relay 打开。
  const launchFolderRef = useRef(folderId);
  function sendOpenTerminal(size, { relayOnly = false, upgradeOnly = false } = {}) {
    const folder = launchFolderRef.current;
    const started = transport.open(extra => {
      wsRef.current.send(JSON.stringify({
        type: 'open_terminal',
        create: false,
        machineId,
        sessionId,
        cols: size.cols,
        rows: size.rows,
        command: getLaunchCommand(command),
        cwd: cwd || undefined,
        ...(folder ? { folderId: folder } : {}),
        ...extra,
      }));
      openSentRef.current = true;
      sentSizeRef.current = size;
      pendingInput.flush();
    }, { relayOnly, upgradeOnly });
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

  // 切到后台：撤销本连接对该会话的尺寸声明（不等于关闭，观众身份保留）。
  // 权威尺寸 = 所有观众的最小值，隐藏面板留着的旧尺寸会变成一个降不下来的天花板：
  // 另开一个 dashboard 页签之后，当前页签怎么放大都顶不过它。
  function releaseSize() {
    const currentWs = wsRef.current;
    sentSizeRef.current = null;
    if (currentWs?.readyState !== WebSocket.OPEN) return;
    currentWs.send(JSON.stringify({ type: 'release_size', machineId, sessionId }));
  }

  // 关 tab：退掉本连接的观众身份。最后一个观众走了 relay 才断 PTY，zmx 会话继续运行。
  // 没开过（后台挂载从没显示过）就没有观众身份可退。
  function closeViewer() {
    const currentWs = wsRef.current;
    if (!openedRef.current || currentWs?.readyState !== WebSocket.OPEN) return;
    openedRef.current = false;
    currentWs.send(JSON.stringify({ type: 'close_terminal', machineId, sessionId }));
  }

  // 键盘输入（base64）：有直连就走直连，没有或刚断就走 relay
  const sendInputData = (data) => transport.sendInput(data);

  const sendText = useCommittedCallback((text, source = t('terminal.traceSourceComposer')) => {
    if (!connected || wsRef.current?.readyState !== WebSocket.OPEN) return false;
    imeTrace.recordSend(source, text);
    return sendInputData(encodeInput(text));
  });

  // 终端里的按键：没连上时先暂存，连回来、终端重新打开后按原顺序补发（pending-input.ts）
  const pendingInput = usePendingInput(
    text => sendText(text, t('terminal.traceSourceTerminal')),
    () => connected && openSentRef.current,
    ended,
  );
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

  // 统一复制入口（HTTP 非 secure context 下的回退实现见 clipboard.js）。
  // 桌面端复制完要把焦点还给终端 —— 回退路径里的 textarea.select() 抢走了它。
  const copyTextToClipboard = (text) => copyToClipboard(text, {
    onSuccess: () => notifyUpload(t('common.copied')),
    onFailure: () => notifyUpload(t(window.isSecureContext ? 'terminal.copyBlocked' : 'terminal.copyBlockedHttp'), true),
    onRestoreFocus: () => termRef.current?.focus(),
  });

  // 一条自动消失的提示。错误留久一点，够看清为什么没传上去。
  const notifyUpload = (text, isError = false) => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    setUploadNotice({ text, error: isError });
    noticeTimerRef.current = setTimeout(() => setUploadNotice(null), isError ? 4000 : 2000);
  };

  // 自动存输入诊断（出口拦下多余退格时，见 terminal-ime.js ④）：把最近的键盘 / 输入法事件
  // （只含类别不含内容，见 ime-trace.js）存成文件，走和粘贴图片同一条上传通路落到开发机，
  // 只落盘、不往终端里插路径。原来快捷键栏还有个手动「诊断」按钮，11-29 按用户要求去掉。
  const saveDiagnostics = () => {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    uploadFiles([new File([buildDiagnosticReport()], `input-diag-${stamp}.txt`, { type: 'text/plain' })], { silent: true });
  };

  // 「复制命令」按钮：选区 → 拼成一行的命令 → 剪贴板。没选中给出提示，别静默。
  const copyAsCommand = () => {
    const term = termRef.current;
    const command = term ? selectionAsCommand(term, harness) : '';
    if (!command) { notifyUpload(t('terminal.selectCommandFirst'), true); return; }
    copyTextToClipboard(command);
    term.clearSelection();
  };

  // 粘贴/拖入的文件 → 开发机落盘 → 回执里的路径敲进终端（尾随空格，方便接着打字）。
  // 为什么不直接把字节塞进 PTY：claude 跑在开发机上，只能读它自己的本地路径
  // （完整来龙去脉见 terminal-upload.js 顶部）。silent 的（自动存的诊断）只落盘、不把路径敲进终端。
  const uploadFiles = (files, { silent = false } = {}) => {
    for (const file of files) {
      const name = inferFileName(file);
      notifyUpload(t('terminal.uploading', { name }));
      uploadRef.current.upload({
        file, name, machineId, sessionId,
        onResult: (result) => {
          if (!result.ok) notifyUpload(t('terminal.fileError', { name, error: result.error }), true);
          else if (silent) notifyUpload(t('terminal.strayDeleteSaved'));
          else {
            sendToProgram(`${quotePath(result.path)} `);
            notifyUpload(t('terminal.inserted', { name }));
          }
        },
      });
    }
  };

  const updateAttachment = (id, change) => setAttachments(list => list.map(a => (a.id === id ? change(a) : a)));
  // 卡片已被移除的话，回执到了也什么都不改
  const uploadAttachment = (a) => uploadRef.current.upload({
    file: a.file, name: a.name, machineId, sessionId,
    onResult: (result) => updateAttachment(a.id, x => withUploadResult(x, result)),
  });

  const startAttachment = (a) => {
    uploadAttachment(a);
    // 文字预览只读开头，读不出来时上传那一路同样读不出来，卡片会标红，这里不用再报一次
    if (a.kind === 'text') {
      readTextPreview(a.file).then(
        ({ text, truncated }) => updateAttachment(a.id, x => ({ ...x, text, textTruncated: truncated })),
        () => {},
      );
    }
  };

  // 粘贴 / 拖进**输入框**的文件：同一条上传通路，但路径不立刻敲进终端 ——
  // 先在输入框上方挂一张卡片（图片有缩略图）给人检查，回车时才连同文字一起发（composer-attachments.ts）。
  // 整批卡片在读文件**之前**一次登记成「上传中」：读一张大图要几百毫秒，原来读完才登记，
  // 这期间按回车会先把不带附件的正文发出去（2026-11-30 审查）。
  const attachFiles = (files) => {
    const added = files.map(file => newAttachment(file, inferFileName(file)));
    setAttachments(list => [...list, ...added]);
    added.forEach(startAttachment);
    composerRef.current?.focus();
  };

  // 卡片上的「重试」（连接的问题才有）：同一个文件在当前连接上再传一次
  const retryAttachment = (id) => {
    const a = attachments.find(x => x.id === id);
    if (!a) return;
    updateAttachment(id, retryingAttachment);
    uploadAttachment(a);
  };

  // 回车时要发的那一行 = 附件路径 + 框里的字；还有附件在传就先不发
  const composeLine = (text) => {
    const line = composeLineWithAttachments(text, attachments);
    if (line === null) notifyUpload(t('terminal.attachmentsStillUploading'), true);
    return line;
  };

  // 只在首次挂载时创建 xterm
  useEffect(() => {
    if (termRef.current) return;
    const term = new Terminal({
      theme: xtermTheme(T),
      cursorBlink: true,
      fontSize: 14,
      fontFamily: '"JetBrains Mono", monospace',
      // 行数越大每个终端预留的缓冲越多，同类产品（VS Code/Tabby）默认都是 1000
      scrollback: 2000,
      macOptionClickForcesSelection: true,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    openTerminal(term, containerRef.current);
    fitAddon.fit();
    termRef.current = term;
    fitRef.current = fitAddon;

    // 手机端：禁止 xterm textarea 自动弹出键盘
    // xterm 内部有一个隐藏 textarea 用于接收键盘输入，在手机上 focus 时会弹出输入法
    // 默认设为 inputMode="none"，用户可通过键盘按钮主动打开。
    // 只认手机/平板：触屏笔记本被压成 readonly 会丢掉所有输入法输入（见 input-device.js）
    const isMobileDevice = isTouchOnlyDevice();
    const xtermTextarea = containerRef.current?.querySelector('textarea');
    if (isMobileDevice && xtermTextarea) {
      xtermTextarea.inputMode = 'none';
      xtermTextarea.setAttribute('readonly', '');
    }

    // 复制 / 粘贴快捷键（判定与来龙去脉见 terminal-clipboard-keys.js）：
    //  · Ctrl+C / Ctrl+Shift+C 有选中文本时 = 复制（不发 SIGINT），与 iTerm2 / VS Code 一致；
    //    preventDefault 挡住 Chrome 的 Ctrl+Shift+C（开发者工具的选取元素）。
    //  · Windows / Linux 的 Ctrl+V 交给浏览器原生粘贴，文字和截图 / 文件都走 paste 事件。
    const isMac = isMacPlatform(navigator.platform);
    term.attachCustomKeyEventHandler((e) => {
      // 输入法接管的按键交给 attachImeCommitInput（见 terminal-ime.js），不走 xterm 的定时比对
      if (isImeProcessKeydown(e)) return false;
      // 会话快捷键（⌘K、Alt+Shift+↑/↓、Alt+J）归页面，不编码进终端（session-shortcuts.ts）
      if (matchSessionShortcut(e)) return false;
      const action = clipboardKeyAction(e, { isMac, hasSelection: term.hasSelection() });
      if (action === 'copy') {
        e.preventDefault();
        copyTextToClipboard(readSelection());
        term.clearSelection();
        return false; // 阻止 xterm 发送 \x03
      }
      if (action === 'paste') return false; // 不发 \x16，也不 preventDefault，浏览器照常粘贴
      return true;
    });

    // 键盘输入 → ws
    // 断线时备用屏里的滚轮不能变成方向键进缓冲（pending-input.ts）
    term.attachCustomWheelEventHandler(() => pendingInput.allowWheel(term));
    term.onData((raw) => {
      // 输入法退格的多余回声在这里拦下（见 terminal-ime.js ④）；两个 handle 在本效应稍后创建，
      // onData 只会在本效应跑完之后触发
      const data = pointerHandle.filterOutgoing(imeCommitHandle.filterOutgoing(raw));
      if (!data) return;
      pendingInput.input(data);
    });

    // 手机端点击定位光标：点击终端某个位置 → 计算目标列 → 发送箭头键移动光标
    let _tapStartTime = 0;
    let _tapStartX = 0;
    let _tapStartY = 0;
    const onTapStart = (e) => {
      _tapStartTime = Date.now();
      _tapStartX = e.touches[0].clientX;
      _tapStartY = e.touches[0].clientY;
    };
    const onTapEnd = (e) => {
      // 只处理短按（< 300ms）且位移小（< 10px）的 tap，排除滑动和长按
      const dt = Date.now() - _tapStartTime;
      if (dt > 300) return;
      const ct = e.changedTouches[0];
      const dx = Math.abs(ct.clientX - _tapStartX);
      const dy = Math.abs(ct.clientY - _tapStartY);
      if (dx > 10 || dy > 10) return;
      // 如果有选中文本则不处理（用户在选中操作）
      if (term.hasSelection()) return;

      if (mouseActive()) {
        const rect = containerRef.current.getBoundingClientRect();
        const dim = term._core?._renderService?.dimensions?.css?.cell;
        const { col, row } = clientXYToCell(
          ct.clientX, ct.clientY, rect,
          dim?.width || 0, dim?.height || 0,
          term.cols, term.rows
        );
        sendInputData(encodeInput(buildClickSequence(col, row)));
        // 手机端不 focus —— 避免弹出输入法
        return;
      }

      const cellWidth = term._core?._renderService?.dimensions?.css?.cell?.width;
      const cellHeight = term._core?._renderService?.dimensions?.css?.cell?.height;
      if (!cellWidth || !cellHeight) return;

      const rect = containerRef.current.getBoundingClientRect();
      const x = ct.clientX - rect.left - 4; // 4px padding
      const y = ct.clientY - rect.top - 4;
      const targetCol = Math.max(0, Math.floor(x / cellWidth));
      const targetRow = Math.floor(y / cellHeight);

      // 当前光标位置（相对于 viewport）
      const buf = term.buffer.active;
      const cursorCol = buf.cursorX;
      const cursorViewRow = buf.cursorY;
      // 只处理同一行或相邻行的点击
      if (targetRow !== cursorViewRow) return;

      const diff = targetCol - cursorCol;
      if (diff === 0) return;
      const arrow = diff > 0 ? '\x1b[C' : '\x1b[D';
      const count = Math.min(Math.abs(diff), 200);
      sendInputData(encodeInput(arrow.repeat(count)));
    };

    // resize：display:none / 尚未布局的容器 fit 出来的尺寸一律不发（见 measureSize）
    // 尺寸连续变化（侧边栏折叠的宽度动画、拖侧边栏边缘、拖窗口）时不逐帧 fit：
    // 每次 fit 都会重排 xterm，每次发出去的 resize 都让 程序重新绘制终端再推回一大段输出。
    // 停下 RESIZE_SETTLE_MS 后只做一次（VS Code / Wave / Tabby 都是这么做的）。
    let _resizeTimer = 0;
    const ro = new ResizeObserver(() => {
      clearTimeout(_resizeTimer);
      _resizeTimer = setTimeout(() => {
        _resizeTimer = 0;
        const size = measureSize();
        if (!size) return;
        // 连上那一刻面板太矮、量不出能用的尺寸就没开；现在够了，补开
        if (!openedRef.current) { sendOpenTerminal(size); return; }
        // 只在 cols/rows 实际变化时发送
        if (size.cols === sentSizeRef.current?.cols && size.rows === sentSizeRef.current.rows) return;
        sendResize(size);
      }, RESIZE_SETTLE_MS);
    });
    if (containerRef.current) ro.observe(containerRef.current);

    // 网页字体晚到的自愈（完整来龙去脉见 terminal-io.js 的 installWebFontRefit）：
    // 字体一到，格子高度就从回退字体的 16px 变成 18px，而 xterm 还按 16px 排版 ——
    // 面板里塞进 50 行却只放得下 44 行，这正是「新登录进来比例不对、缩放一下才好」。
    const disposeFontRefit = installWebFontRefit(term, () => {
      const grid = `${term.cols}x${term.rows}`;
      const size = measureSize();                        // 按新格子重新 fit 一次
      if (!size || !openedRef.current) return;           // 后台面板量不到，等它显示出来再说
      if (`${size.cols}x${size.rows}` === grid) return;  // 格子没变就不去打扰 PTY
      sendResize(size, { declare: true });
    });

    const mouseActive = () => term.modes.mouseTrackingMode !== 'none';
    const disposeTouchScroll = attachTerminalTouchScroll(term, containerRef.current, sendText);
    // 桌面端点击定位光标（鼠标 click）
    const onMouseClick = (ev) => {
      // 触摸设备已由 onTapEnd 处理，跳过
      if ('ontouchstart' in window) return;
      // 开启鼠标上报时，前台程序已收到这次点击。
      if (mouseActive()) return;
      if (term.hasSelection()) return;
      const cellWidth = term._core?._renderService?.dimensions?.css?.cell?.width;
      if (!cellWidth) return;
      const el2 = containerRef.current;
      if (!el2) return;
      const cellHeight = term._core?._renderService?.dimensions?.css?.cell?.height;
      if (!cellHeight) return;
      const rc = el2.getBoundingClientRect();
      const targetCol = Math.max(0, Math.floor((ev.clientX - rc.left - 4) / cellWidth));
      const targetRow = Math.floor((ev.clientY - rc.top - 4) / cellHeight);
      // 只处理光标所在行的点击，跨行点击不处理（避免发送错误数量的箭头键）
      if (targetRow !== term.buffer.active.cursorY) return;
      const cursorCol = term.buffer.active.cursorX;
      const diff = targetCol - cursorCol;
      if (diff === 0) return;
      const arrow = diff > 0 ? '\x1b[C' : '\x1b[D';
      const count = Math.min(Math.abs(diff), 200);
      sendInputData(encodeInput(arrow.repeat(count)));
    };

    // ── 应用内点击、拖选复制与可点链接 ──
    // 全部接线在 terminal-pointer.js，那里有完整的来龙去脉与三条铁律，
    // 并配了真 DOM 回归测试（tests/terminal-pointer.test.js）。
    // 开启鼠标上报的应用接收裸左键，Option(mac)/Shift + 左键选中，
    // 悬停链接时放行给 xterm 才点得动链接。
    const pointerHandle = attachTerminalPointer(term, containerRef.current, {
      documents, openLink: documents.openWeb, readSelection,
      sendInput: (text) => sendText(text),
      onCopy: (text) => copyTextToClipboard(text),
    });

    // ── 输入法（IME）定位 ──
    // xterm 只在光标移动时才把隐藏 textarea 挪到光标处，全屏 TUI（codex 等）画面静态、
    // 光标不动，textarea 就一直停在 CSS 初值 left:-9999em，中文候选框被画到屏幕外，
    // 表现为「打拼音不跳输入法、切不了中英文」。这里在 focus / keydown 时补同步。
    const imeHandle = attachImeCursorSync(term, containerRef.current);
    // 输入法开着时的符号与退格（直接上屏 / 符号挂成待定文字 / 输入法接管的 Backspace），见 terminal-ime.js
    // 拦下多余退格时留痕；本页第一次拦下时自动存一份诊断到开发机，用来确认输入法实际走的是哪条序列
    let strayDiagSaved = false;
    let strayDiagTimer = null;
    const imeCommitHandle = attachImeCommitInput(term, containerRef.current, {
      onStrayDelete: () => {
        imeTrace.note(t('terminal.traceStrayDelete'));
        if (strayDiagSaved) return;
        strayDiagSaved = true;
        // 等这次按键的事件都到齐（含 keyup）再导出
        strayDiagTimer = setTimeout(saveDiagnostics, 300);
      },
    });

    // ── 粘贴图片 / 拖入文件 ──
    // 剪贴板里有文件才接管（纯文本仍走 xterm 原生粘贴）；文件传到开发机落盘后，
    // 把绝对路径当文本敲进终端，claude 就能读到了。
    const uploadHandle = attachUploadHandlers(containerRef.current, {
      onFiles: (files) => { uploadFiles(files); },
      onDragState: setDragActive,
    });

    const el = containerRef.current;
    if (el) {
      el.addEventListener('touchstart', onTapStart, { passive: true });
      el.addEventListener('touchend', onTapEnd, { passive: true });
      el.addEventListener('click', onMouseClick);
    }

    return () => {
      clearTimeout(_resizeTimer);
      clearTimeout(strayDiagTimer);
      ro.disconnect();
      disposeFontRefit();
      disposeTouchScroll();
      pointerHandle.dispose();
      imeHandle.dispose();
      imeCommitHandle.dispose();
      uploadHandle.dispose();
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      if (el) {
        el.removeEventListener('touchstart', onTapStart);
        el.removeEventListener('touchend', onTapEnd);
        el.removeEventListener('click', onMouseClick);
      }
      // 面板卸载 = 关掉这个 tab：退掉观众身份（否则 relay 一直推这个会话的输出直到重连），
      // 再释放 xterm（不 dispose 的 Terminal 连同缓冲区和 DOM 都回收不掉）。
      closeViewer();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, []);

  // 监听 ws pty_data（依赖 ws，确保 ws 从 null 变为真实对象时重新注册）
  // 关键：先注册 listener，再发 open_terminal，保证 pty_data 不丢失
  useEffect(() => {
    if (!ws) return;
    const output = subscribePtyOutput(ws, machineId, sessionId, () => termRef.current);
    outputRef.current = output;

    // listener 注册完成后再请求 PTY（避免 pty_data 在 listener 注册前到达丢失）。
    // 新连接上的 relay 不认识旧连接的观众身份，重连必须重新 open。
    openedRef.current = false;
    openSentRef.current = false;
    // 重连时已挂载的后台 tab 仍然量不到尺寸，等下一次显示再开。
    function tryOpen() {
      const size = measureSize();
      if (size) sendOpenTerminal(size);
    }
    if (ws.readyState === WebSocket.OPEN) {
      tryOpen();
    } else {
      ws.addEventListener('open', tryOpen, { once: true });
    }

    return () => {
      output.dispose();
      outputRef.current = null;
      ws.removeEventListener('open', tryOpen);
      transport.reset();   // 还在等直连的那次打开作废，直连订阅退掉
    };
  }, [machineId, sessionId, ws]);

  useEffect(() => {
    outputRef.current?.setPanelVisible(visible);
    transport.setVisible(visible);
  }, [machineId, sessionId, ws, visible]);

  // visible 变化时 fit + 发 resize + focus
  // 切换 tab 或重开浏览器后，PTY 的 cols 可能与 xterm 不匹配，必须重新发送 resize
  useEffect(() => {
    if (!visible || !fitRef.current) return;
    let attempts = 0;
    let timer = 0;
    // 等着的这段时间里用户自己动过（点了搜索框、文档清单……）而且焦点换了地方：不抢回来。
    // 只看焦点变没变不够：新建会话的对话框关掉时焦点会自动回到「新建」按钮，那时终端仍要拿焦点。
    const focusedAt = document.activeElement;
    let acted = false;
    const onAct = () => { acted = true; };
    window.addEventListener('pointerdown', onAct, true);
    window.addEventListener('keydown', onAct, true);
    const movedOn = () => acted && document.activeElement !== focusedAt && document.activeElement !== document.body;
    // 100ms 让 DOM 稳定（手机渲染较慢）；这一刻还量不到就再等两轮，
    // 绝不退而求其次发一个假尺寸出去。
    const settle = () => {
      const size = measureSize();
      if (size) {
        // 第一次真正显示出来才开 PTY（后台挂载时故意没开，见 ws 效应）；
        // 已经开过的就重新宣告尺寸，declare 保证即使 relay 认为尺寸没变也强制拉正。
        if (!openedRef.current) sendOpenTerminal(size);
        else sendResize(size, { declare: true });
      } else if (++attempts < 3) {
        timer = setTimeout(settle, 150);
        return;
      }
      // 手机端不自动 focus —— 防止弹出输入法
      if (!isTouchOnlyDevice() && !movedOn()) termRef.current?.focus();
    };
    timer = setTimeout(settle, 100);
    // 切走（或卸载）时撤销尺寸声明：隐藏的面板量不到尺寸，留着旧值只会当天花板。
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pointerdown', onAct, true);
      window.removeEventListener('keydown', onAct, true);
      releaseSize();
    };
  }, [visible]); // eslint-disable-line react-hooks/exhaustive-deps

  // 文档面板把路径放进这个会话的输入之后，把键盘焦点交回终端（手机端不抢：会弹出输入法）
  useEffect(() => {
    if (!visible) return undefined;
    const onFocusRequest = (e) => {
      if (e.detail?.machineId !== machineId || e.detail?.sessionId !== sessionId) return;
      if (!isTouchOnlyDevice()) termRef.current?.focus();
    };
    window.addEventListener(FOCUS_TERMINAL_EVENT, onFocusRequest);
    return () => window.removeEventListener(FOCUS_TERMINAL_EVENT, onFocusRequest);
  }, [visible, machineId, sessionId]);

  function copyTerminal() {
    const term = termRef.current;
    // 没选就复制整个终端，原样
    const selected = term.hasSelection();
    if (!selected) term.selectAll();
    const selection = selected ? readSelection() : term.getSelection();
    if (selection) copyTextToClipboard(selection);
    term.clearSelection();
  }

  async function pasteClipboard() {
    const hint = t('terminal.pasteBlocked');
    if (!navigator.clipboard?.readText) { notifyUpload(hint, true); return; }
    let text;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      if (termRef.current) notifyUpload(hint, true);
      return;
    }
    const term = termRef.current;
    if (!term) return;
    if (!text) { notifyUpload(t('terminal.clipboardEmpty')); return; }
    if (sendToProgram(formatTextBlock(text, term.modes.bracketedPasteMode))) {
      notifyUpload(t('terminal.pasted'));
    } else {
      notifyUpload(t('dashboard.notConnected'), true);
    }
  }

  return (
    <div style={{
      flex: 1, height: '100%',
      background: '#0d1117', overflow: 'hidden',
      display: visible ? 'flex' : 'none',
      flexDirection: 'column',
      ...style,
    }}>
      {machineOffline && <ReconnectBanner machineId={machineId} />}
      {ended && <SessionEndedBanner />}
      <div style={{ flex: 1, overflow: 'hidden', position: 'relative', contain: 'strict', transform: 'translateZ(0)' }}>
        <div
          ref={containerRef}
          style={{ width: '100%', height: '100%', padding: '4px', touchAction: 'none' }}
        />

        <PendingInputNotice state={connected && pendingInput.state === 'queued' ? 'empty' : pendingInput.state} count={pendingInput.count} />
        {/* 拖入文件时的落点提示：pointerEvents none，别挡住 drop 事件 */}
        {dragActive && (
          <div style={{
            position: 'absolute', inset: 4, zIndex: 25,
            border: `2px dashed ${T.termAccent}`,
            borderRadius: '8px',
            background: T.termAccentDim,
            display: 'flex', alignItems: 'center', justifyContent: 'center',
            color: T.termAccent, fontSize: '0.9rem', fontFamily: 'monospace',
            pointerEvents: 'none',
          }}>{t('terminal.dropHint')}</div>
        )}

        {/* 终端操作的结果提示 */}
        {uploadNotice && (
          <div role={uploadNotice.error ? 'alert' : 'status'} style={{
            position: 'absolute',
            bottom: 8, right: 8,
            zIndex: 20,
            background: T.termPanel,
            color: uploadNotice.error ? T.termDanger : T.termSuccess,
            borderRadius: T.radiusSm,
            padding: '4px 12px',
            fontSize: '0.75rem',
            fontFamily: 'monospace',
            maxWidth: '80%',
            overflowWrap: 'anywhere',
            pointerEvents: 'none',
          }}>{uploadNotice.text}</div>
        )}
      </div>

      {/* 输入框：独立于 xterm textarea，手机上点击自然弹出键盘 */}
      <div style={{
        display: 'flex', gap: '4px', padding: '4px 8px',
        borderTop: `1px solid ${T.termBorder}`,
        background: T.termBase, flexShrink: 0, alignItems: 'flex-end',
      }}>
        <button type="button" disabled={!connected}
          aria-label={t('terminal.attachTitle')} title={t('terminal.attachTitle')}
          onMouseDown={e => e.preventDefault()}
          onClick={() => filePickerRef.current?.click()}
          style={{ ...ICON_BUTTON_BOX, width: '38px', height: '38px', background: 'transparent', border: 0,
            borderRadius: T.radiusMd, color: T.termMuted, cursor: connected ? 'pointer' : 'default', touchAction: 'manipulation' }}>
          <Icon name="paperclip" size={18} />
        </button>
        {/* 不带 accept：iPadOS / iOS 会同时给出「照片图库 / 拍照 / 选取文件」，桌面上是普通的选文件框 */}
        <input ref={filePickerRef} type="file" multiple hidden
          onChange={(e) => {
            const files = Array.from(e.target.files || []);
            e.target.value = '';   // 清掉，同一个文件能再选一次
            if (files.length) attachFiles(files);
          }} />
        <TerminalComposer
          skillContext={{ ws, machineId, sessionId, harness, supportsSkills }}
          ref={composerRef}
          draft={draft}
          disabled={!connected}
          disabledHint={ended ? t('terminal.sessionEnded') : undefined}
          onSendText={sendText}
          onBeforeSendLine={scrollToBottom}
          isBracketedPaste={() => termRef.current.modes.bracketedPasteMode}
          onFiles={attachFiles}
          composeLine={composeLine}
          onLineSent={() => setAttachments(() => [])}
          tray={attachments.length > 0 && (
            <ComposerAttachments
              attachments={attachments}
              onRemove={(id) => setAttachments(list => list.filter(a => a.id !== id))}
              onRetry={retryAttachment}
              onPreviewClosed={() => composerRef.current?.focus()}
            />
          )}
        />
      </div>

      <TerminalToolbar shell={harness === 'shell'} disabled={!connected}
        sendKey={sendText} sendLine={sendLine} insertNewline={() => composerRef.current.insertNewline()}
        scrollToBottom={scrollToBottom} resume={() => sendToProgram(`${CONTINUE_PROMPT}\r`)}
        slash={cmd => sendSlashCommand(sendText, cmd)}
        copy={copyTerminal} copyCommand={copyAsCommand} paste={pasteClipboard} />
    </div>
  );
}
