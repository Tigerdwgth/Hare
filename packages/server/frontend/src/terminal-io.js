// 终端与 relay 之间的字节搬运：编码、解码、尺寸测量、写入合批。
// 桌面版（TerminalPanel.jsx）与手机版（src/mobile/MobileTerminal.jsx）共用。

import { parseWsMessage } from './ws-message';
import { sessionKey } from './session-key';

// 尺寸下限，与 relay 的 sanitizeSize 保持一致。容器还没布局好时 fit 出来的
// 假尺寸（线上实测发出过 10x6）一旦进到 tmux，会把整个窗口压成 10 列 ——
// 该会话的所有观众（包括本机真实终端）当场错位，而且不会自愈。
export const MIN_COLS = 20;
export const MIN_ROWS = 5;

// 页面上别处（文档面板的「把路径给 agent」）往会话里放了字之后，请对应的终端面板拿回键盘焦点。
// detail: { machineId, sessionId }
export const FOCUS_TERMINAL_EVENT = 'va:focus-terminal';

const ENCODE_CHUNK_BYTES = 0x8000;
// 页面或终端页签隐藏时写入合批的间隔。浏览器后台的定时器还可能被节流到约 1 秒。
const HIDDEN_FLUSH_MS = 100;

// WheelEvent has no gesture-end notification. A gap separates successive
// gestures even when the next one starts in the same direction.
const WHEEL_GESTURE_GAP_MS = 250;

export function openTerminal(term, host) {
  term.open(host);
  const mouse = term._core.coreMouseService;
  const consumeWheel = mouse.consumeWheelEvent.bind(mouse);
  let previousDirection = 0, previousTime = -Infinity;
  mouse.consumeWheelEvent = (event, height, dpr) => {
    const direction = Math.sign(event.deltaY);
    const fineWheel = mouse.activeProtocol !== 'NONE' && event.deltaMode === WheelEvent.DOM_DELTA_PIXEL
      && direction !== 0 && Math.abs(event.deltaY) < 50 && !event.shiftKey && !event.ctrlKey && !event.altKey;
    const first = fineWheel && (direction !== previousDirection || event.timeStamp - previousTime > WHEEL_GESTURE_GAP_MS);
    previousDirection = fineWheel ? direction : 0;
    previousTime = event.timeStamp;
    if (first) mouse._wheelPartialScroll = 0;
    const steps = consumeWheel(event, height, dpr);
    if (first && steps === 0) {
      // Send one leading report. Count the distance for the next report from
      // here. xterm retains ownership of coordinates, encoding and sensitivity.
      mouse._wheelPartialScroll = 0;
      return direction;
    }
    return steps;
  };
  // xterm 6.0 requests a selection redraw on every buffer scroll. Its DOM
  // renderer replaces all rows even when both old and new selections are empty.
  // Only filter that no-op. A live selection must move with the viewport, and
  // the first clear must remove its highlights. Normal row refresh is separate.
  const renderService = term._core._renderService;
  const updateSelection = renderService.handleSelectionChanged.bind(renderService);
  let hadEndpoint = false;
  renderService.handleSelectionChanged = (start, end, columnMode) => {
    const hasEndpoint = Boolean(start || end);
    if (hasEndpoint || hadEndpoint) {
      updateSelection(start, end, columnMode);
      // The DOM renderer removes the overlay on clear, but keeps its old
      // endpoints for handleResize. Resizing must not resurrect that overlay.
      if (!start || !end) renderService._renderer.value._selectionRenderModel.clear();
    }
    hadEndpoint = hasEndpoint;
  };
}

/**
 * 要发给 PTY 的文本 → relay 协议里的 base64。
 * 终端是字节管道，中文必须先按 UTF-8 编码再 base64，直接 btoa 会抛 InvalidCharacterError。
 */
export function encodeInput(text) {
  const bytes = new TextEncoder().encode(text);
  // 分块：一次把十几万个字节展开成参数会爆栈，长文字就发不出去了
  let binary = '';
  for (let i = 0; i < bytes.length; i += ENCODE_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(i, i + ENCODE_CHUNK_BYTES));
  }
  return btoa(binary);
}

/**
 * 输入框里的一段文字 → 发给 PTY 的文本。单行原样发。
 * 多行与 xterm 自己粘贴的做法一致：程序开了 bracketed paste 就整段包起来，它知道这是一段
 * 文字而不是逐行回车；没开就把换行转成终端的回车。
 * 文字里的结束标记要去掉，否则后面的内容会被当成按键执行。
 */
export function formatTextBlock(text, bracketedPaste) {
  if (!text.includes('\n')) return text;
  if (!bracketedPaste) return text.replace(/\r?\n/g, '\r');
  // eslint-disable-next-line no-control-regex -- 要匹配的就是这段控制序列
  const body = text.replace(/\r?\n/g, '\r').replace(/\x1b\[20[01]~/g, '');
  return `\x1b[200~${body}\x1b[201~`;
}

/**
 * base64 → 字节的手写循环版。比 `Uint8Array.from(atob(s), c => c.charCodeAt(0))` 快得多：
 * 后者对每个字节都走一次迭代器协议 + 回调（Chrome 实测 64KB 一条约慢一个数量级）。
 */
export function base64ToBytesLoop(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * relay 下行的 pty_data(base64) → 可直接交给 term.write 的字节。
 * 浏览器有原生 `Uint8Array.fromBase64`（Chrome 140+、Safari 18.2+、Firefox 133+）就用它，
 * 否则用手写循环。两者是同一功能的两种实现，输出逐字节相同。
 */
export const decodePtyData = typeof Uint8Array.fromBase64 === 'function'
  ? (b64) => Uint8Array.fromBase64(b64)
  : base64ToBytesLoop;

/**
 * 量一次当前容器能容纳的终端尺寸。
 * 容器还没布局好（display:none / 宽高为 0）、或算出荒唐的小尺寸时返回 null
 * —— 宁可这一轮不报尺寸，也不能把假尺寸发出去（原因见 MIN_COLS 的注释）。
 *
 * @param {HTMLElement} container term.open() 的宿主
 * @param {import('@xterm/xterm').Terminal} term
 * @param {{fit: () => void}} fitAddon
 */
export function measureTerminalSize(container, term, fitAddon) {
  if (!container || !term || container.offsetWidth === 0 || container.offsetHeight === 0) return null;
  try { fitAddon?.fit(); } catch { /* 容器尚未布局好，本轮不报尺寸 */ }
  const { cols, rows } = term;
  return (cols >= MIN_COLS && rows >= MIN_ROWS) ? { cols, rows } : null;
}

// 字体栈末尾追加的哨兵：一个不存在的字体名。它唯一的作用是让 fontFamily 的
// **值**变掉；排版实际选中的字体不受影响（实测带不带哨兵，measureText 完全一致）。
const REMEASURE_SENTINEL = ', "xterm-remeasure"';

/**
 * 逼 xterm 重量一次字符尺寸（一个格子的宽高）。
 *
 * xterm 的 CharSizeService 只在三种时候量：`term.open()`、devicePixelRatio 变化、
 * cols/rows 真的变了。公共 API 里唯一能主动触发的是「fontFamily 的值真的变了」——
 * 同值赋值会被 OptionsService 原样丢掉（Chrome + xterm 6.0.0 实测如此）。
 * 所以这里靠哨兵来回切：值变了，字体没变，赋值后同一个同步块里就能读到新格子。
 *
 * @param {{options: {fontFamily: string}}} term
 */
export function remeasureCharSize(term) {
  const ff = term?.options?.fontFamily;
  if (typeof ff !== 'string') return;
  term.options.fontFamily = ff.endsWith(REMEASURE_SENTINEL)
    ? ff.slice(0, -REMEASURE_SENTINEL.length)
    : ff + REMEASURE_SENTINEL;
}

/**
 * 网页字体晚到的自愈：字体一到就重量字符尺寸，并回调上报新尺寸。
 *
 * 为什么必须有这一条：界面用的 JetBrains Mono 是网页字体，**异步**到达；
 * 而 xterm 只在 `term.open()` 的那一刻量一次格子。冷缓存下（新登录、或 Google Fonts
 * 的 CSS 过了一天缓存要重新验证）字体稳定晚于终端创建，于是留下
 * 「按回退字体量出来的格子」去排「JetBrains Mono 的字」：实测 14px 下行高
 * 16px → 18px（+12.5%），面板里塞进 50 行而实际只放得下 44 行，底部被切掉，
 * 整块终端的比例因此不对；而且**不会自愈** —— 既没有 dpr 变化也没有 cols/rows
 * 变化，谁都不会再去量第二次。
 * 用户过去靠浏览器缩放（Command 加减）救回来，正是因为缩放改了 devicePixelRatio，
 * 顺带触发了 xterm 的重量。
 *
 * 判据为什么不用 `document.fonts.check()`：按规范，匹配不到任何 @font-face 规则的
 * 字体名算「系统字体」，一律视为可用 —— 冷缓存下字体的 CSS 还没到，check() 返回的
 * 恰恰是 true（实测），拿它当判据等于永远认为「字体已经到了」。
 * 所以这里不问「到了没」，只在每次 loadingdone 之后重量一遍：尺寸没变的话
 * CharSizeService 自己就不会发变更事件，白跑一次 measureText 而已。
 *
 * @param {object} term xterm 实例
 * @param {() => void} onRemeasured 重量之后调一次（调用方在这里重新 fit 并宣告尺寸）
 * @param {{fonts?: FontFaceSet}} [deps] 注入用；默认当前文档的字体集
 * @returns {() => void} 卸载函数
 */
export function installWebFontRefit(term, onRemeasured, { fonts = globalThis.document?.fonts } = {}) {
  // FontFaceSet 不是到处都有（jsdom、老 Safari）。没有就谈不上「字体晚到」这件事。
  if (!fonts?.addEventListener) return () => {};
  const onLoadingDone = () => {
    remeasureCharSize(term);
    onRemeasured();
  };
  fonts.addEventListener('loadingdone', onLoadingDone);
  return () => fonts.removeEventListener('loadingdone', onLoadingDone);
}

/**
 * pty_data 写入合批：同一帧内到达的多条消息合成一个 Uint8Array 一次性 write。
 * 每条消息各调一次 term.write 在移动端低端设备上渲染不过来，表现为帧间撕裂（花屏），
 * 2026-03-17 实测过。
 *
 * 页面隐藏时（切到别的标签、手机锁屏）浏览器不跑 rAF，原来数据会一直堆在这里，
 * 后台跑大量输出时缓冲无上限地涨，切回前台再一次性写进去还是一个大长任务。
 * 所以隐藏期间改用定时器合批（浏览器会把后台定时器节流到约 1 秒一次，正好按秒攒一批），
 * 切回前台恢复按帧合批；切换那一刻已排队的那一批也跟着换到对应的调度方式上。
 *
 * @param {() => import('@xterm/xterm').Terminal|null} getTerm 取当前终端（组件里是 ref）
 * @param {{doc?: Document, setTimer?: Function, clearTimer?: Function, hiddenFlushMs?: number}} [deps]
 *        注入用；默认当前文档与全局定时器
 * @returns {{push:(bytes:Uint8Array)=>void, flush:()=>void, setPanelVisible:(visible:boolean)=>void, dispose:()=>void}}
 */
export function createPtyWriteBatcher(getTerm, {
  doc = globalThis.document,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
  hiddenFlushMs = HIDDEN_FLUSH_MS,
} = {}) {
  let buf = [];
  let raf = 0;
  let timer = null;
  let panelVisible = true;

  const cancelScheduled = () => {
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (timer !== null) { clearTimer(timer); timer = null; }
  };

  const flush = () => {
    cancelScheduled();
    const term = getTerm();
    if (!term || buf.length === 0) return;
    const total = buf.reduce((sum, b) => sum + b.length, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const b of buf) { merged.set(b, offset); offset += b.length; }
    buf = [];
    term.write(merged);
  };

  const schedule = () => {
    // xterm 6's DOM renderer also repaints the selection on scroll in a hidden panel.
    // Batch its writes but keep parsing the full stream, including terminal mode changes.
    if (doc.visibilityState === 'hidden' || !panelVisible) timer = setTimer(flush, hiddenFlushMs);
    else raf = requestAnimationFrame(flush);
  };

  // 可见性变了而还有一批在排队：换成新状态下会被执行的那种调度
  const onVisibilityChange = () => {
    if (!raf && timer === null) return;
    cancelScheduled();
    schedule();
  };
  doc.addEventListener('visibilitychange', onVisibilityChange);

  return {
    push(bytes) {
      buf.push(bytes);
      if (!raf && timer === null) schedule();
    },
    flush,
    setPanelVisible(visible) {
      if (visible === panelVisible) return;
      panelVisible = visible;
      if (visible && doc.visibilityState !== 'hidden') flush();
      else onVisibilityChange();
    },
    dispose() {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
      cancelScheduled();
      // 卸载前把残留数据写完，否则最后一帧的输出会丢
      if (buf.length > 0) flush();
    },
  };
}

const outputRoutes = new WeakMap();

/** One message listener per socket, regardless of how many terminals retain a buffer. */
export function subscribePtyOutput(ws, machineId, sessionId, getTerm) {
  let route = outputRoutes.get(ws);
  if (!route) {
    const writers = new Map();
    const receive = event => {
      const msg = parseWsMessage(event);
      if (!msg || msg.type !== 'pty_data' || !msg.data) return;
      const writer = writers.get(sessionKey(msg.machineId, msg.sessionId));
      if (writer) writer.push(decodePtyData(msg.data));
    };
    route = { writers, receive };
    outputRoutes.set(ws, route);
    ws.addEventListener('message', receive);
  }
  const key = sessionKey(machineId, sessionId);
  const writer = createPtyWriteBatcher(getTerm);
  route.writers.set(key, writer);
  return {
    setPanelVisible: writer.setPanelVisible,
    dispose() {
      route.writers.delete(key);
      writer.dispose();
      if (!route.writers.size) {
        ws.removeEventListener('message', route.receive);
        outputRoutes.delete(ws);
      }
    },
  };
}
