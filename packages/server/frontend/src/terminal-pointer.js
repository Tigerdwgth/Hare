// 终端鼠标与链接的事件接线（从 TerminalPanel.jsx 抽出，便于在真 DOM 上回归测试）。
//
// ── 背景：为什么这块特别容易坏 ──
// Mouse-aware terminal applications receive clicks. Hare also supports drag selection.
//
// 这看起来像「选中/点链接」和「应用点击」只能二选一，其实不是 ——
// iTerm2 / VS Code / Windows Terminal / xterm 的通行解法是**修饰键豁免**，xterm.js 原生就实现了：
//
//   shouldForceSelection(e) { return isMac ? e.altKey && macOptionClickForcesSelection : e.shiftKey }
//   mousedown: 上报激活时，若 shouldForceSelection 为真 → 不上报给应用，走本地选中
//
// 即「裸左键 = 点击，Option(mac)/Shift(其他) + 左键 = 选中」。左键不止一个，修饰键就是第二个。
//
// ── 08-25 回归的教训（这就是本模块存在的理由）──
// 上一版把判定写在 container 的 capture 阶段 mousedown 里，无差别 `stopPropagation()` 吞掉所有
// 左键，把 xterm 上面那条正确的路整个短路了，于是：
//   ① Option/Shift 拖选失效（xterm 的豁免路径根本收不到事件）
//   ② 链接点不动（Linkifier 靠 element 上的 mousedown 记 _mouseDownLink，mouseup 才 activate）
//   ③ 补交给 selectionService.handleMouseDown 的是**裸**左键事件，而上报模式下
//      handleMouseDown 内部 `if (!this._enabled && !shouldForceSelection(e)) return` —— 空操作，
//      一次都没生效过。纯函数单测全绿也照样漏，因为错的是接线不是算法。
//
// 所以本模块的三条铁律（对应 tests/terminal-pointer.test.js 的回归用例）：
//   1. 修饰键事件必须原样放行给 xterm；
//   2. 鼠标停在链接上时必须原样放行给 xterm；
//   3. 裸左键拖选补交给 handleMouseDown 的事件必须带上强制选中修饰键。

import { isTerminalReport } from './pending-input';
import { printedLinks, webLinkAt } from './terminal-web-links';
import { CLICK_DRAG_THRESHOLD_PX, createPointerTracker, buildClickSequence, clientXYToCell } from './terminal-mouse-click';

/**
 * 探测本平台上「强制本地选中」用哪个修饰键 —— 直接问 xterm 自己，而不是重新判定平台。
 * xterm 的语义是 mac → Option(alt)，其他 → Shift；从它的实现探测可保证永远一致，
 * 即使 xterm 升级改了规则也自动跟随。
 * @returns {'alt'|'shift'|null}
 */
export function detectForceSelectionModifier(selectionService) {
  const fn = selectionService?.shouldForceSelection;
  if (typeof fn !== 'function') return null;
  const probe = (ev) => {
    try { return fn.call(selectionService, ev) === true; } catch { return false; }
  };
  if (probe({ altKey: true, shiftKey: false })) return 'alt';
  if (probe({ altKey: false, shiftKey: true })) return 'shift';
  return null;
}

/**
 * 包一层原事件，令 xterm 的 shouldForceSelection 判定为真。
 * 上报模式下 selectionService 已被 disable，只有「强制选中」的事件才会被 handleMouseDown 受理，
 * 所以裸左键拖选必须借这层壳才能真正选中（上一版直接补交裸事件 = 空操作）。
 */
export function withForcedSelection(ev, modifier) {
  if (!modifier) return ev;
  const overrides = modifier === 'alt' ? { altKey: true } : { shiftKey: true };
  return new Proxy(ev, {
    get(target, prop) {
      if (prop in overrides) return overrides[prop];
      const value = Reflect.get(target, prop, target);
      // DOM 事件的方法必须绑回原事件，否则 preventDefault/stopPropagation 会因 this 不对而抛
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * 给终端接上鼠标（应用点击 / 拖选复制）与可点链接。
 *
 * @param {import('@xterm/xterm').Terminal} term
 * @param {HTMLElement} container  term.open() 的宿主元素
 * @param {object} opts
 * @param {(text: string) => void} opts.sendInput   把数据送进 PTY
 * @param {(text: string) => void} opts.onCopy      复制入口（由调用方决定剪贴板策略）
 * @param {(uri: string, event: MouseEvent) => void} opts.openLink  点了网址
 * @param {() => string} opts.readSelection  取选中的文字（terminal-command-copy.js 的 selectionText）
 * @returns {{ dispose: () => void }}
 */
export function attachTerminalPointer(term, container, { sendInput, onCopy, openLink, documents, readSelection } = {}) {
  const core = term._core;
  const selectionService = core?._selectionService;
  const forceModifier = detectForceSelectionModifier(selectionService);

  // The foreground application enables mouse tracking through terminal modes.
  const mouseActive = () => term.modes.mouseTrackingMode !== 'none';

  // ── 链接 ──
  // hover/leave 维护「指针是否停在链接上」，避免去摸 Linkifier 私有字段。
  let overLink = false;
  let pressed = null;   // 最近一次左键按下的位置
  let linkRelease = 0;   // 放开 linkPress 的定时器
  let linkPress = false;   // 这次按下落在链接上：点击归链接，xterm 同时生成的鼠标上报不发给程序
  const open = (event, uri) => {
    // 在网址上拖着选字、双击选词的第二下，都不是要打开它
    if (event.detail > 1 || (pressed && Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > CLICK_DRAG_THRESHOLD_PX)) return;
    openLink(uri, event);
  };
  // 悬停时显示真实地址：程序自带的链接，显示的文字可以和地址不一样
  const enter = (_event, uri) => { overLink = true; term.element.title = uri; };
  const leave = () => { overLink = false; term.element.title = ''; };
  // 程序自带的超链接（OSC 8）。不设的话 xterm 每点一次都弹一个英文确认框，开着鼠标上报时还点不动
  term.options.linkHandler = { activate: open, hover: enter, leave };
  const webLinks = term.registerLinkProvider({
    provideLinks(row, callback) {
      const links = printedLinks(term, row);
      callback(links.length ? links.map((link) => ({ ...link, activate: open, hover: enter, leave })) : undefined);
    },
  });
  const files = documents?.install(term, { hover: () => { overLink = true; }, leave: () => { overLink = false; } });

  // ── 鼠标 ──
  const pointer = createPointerTracker();
  let downEvent = null;

  const cellOf = (clientX, clientY) => {
    const rect = container.getBoundingClientRect();
    const dim = core?._renderService?.dimensions?.css?.cell;
    return clientXYToCell(clientX, clientY, rect, dim?.width || 0, dim?.height || 0, term.cols, term.rows);
  };

  // capture 阶段拦截：只在「必须由我们接管」时才拦，其余一律放行给 xterm。
  // 放行的三种情况就是上面的铁律 1、2 与「根本没开鼠标上报」。
  const onMouseDownCapture = (ev) => {
    if (ev.button !== 0) return;
    pressed = { x: ev.clientX, y: ev.clientY };
    clearTimeout(linkRelease);   // 上一次点击的定时器可能拖到这次按下之后才跑，会把这次的松键漏给程序
    linkPress = false;
    // 没开上报：xterm 原生选中/链接一切正常，我们不插手
    if (!mouseActive()) return;
    // 修饰键强制选中（mac: Option，其他: Shift）—— 与 iTerm2 一致，交回 xterm 原生路径
    if (selectionService?.shouldForceSelection?.(ev)) return;
    // 指针停在链接上：放行，让 Linkifier 记下 _mouseDownLink，mouseup 才能 activate
    if (overLink) { linkPress = true; return; }

    ev.preventDefault();
    ev.stopPropagation();   // 阻止 xterm 在 mousedown 就替我们决定（上报应用 or 选中）
    // stopPropagation 顺带把 xterm 自己那条 `ev.preventDefault(); this.focus();`
    // （CoreBrowserTerminal.ts 的 el mousedown）也掐了，所以必须在这里原地补上 focus。
    // 时机很要紧：mousedown 被 preventDefault 后浏览器不会再自行转移焦点，
    // 若拖到 mouseup 才 focus，中间这段没有文本插入点，输入法上下文建立不起来 ——
    // 表现就是「点完终端打拼音不跳输入法、切不了中英文」。
    term.focus();
    pointer.down(ev.clientX, ev.clientY);
    downEvent = ev;
  };

  const onMouseMoveDoc = (ev) => {
    if (pointer.move(ev.clientX, ev.clientY) !== 'drag') return;
    // 位移过阈值 = 拖选。补交原始 mousedown 给 xterm 的选区服务，
    // **必须带上强制选中修饰键**：上报模式下选区服务已被 disable，裸事件会被直接丢弃。
    selectionService?.handleMouseDown?.(withForcedSelection(downEvent, forceModifier));
  };

  const onMouseUpDoc = (ev) => {
    // xterm 的松键上报晚于这里，等它生成完再放开
    if (linkPress) linkRelease = setTimeout(() => { linkPress = false; }, 0);
    const action = pointer.up(ev.button);
    downEvent = null;
    if (action === 'click') {
      // 纯点击：合成 SGR 左键发给前台应用，随后聚焦终端以便继续输入
      const { col, row } = cellOf(ev.clientX, ev.clientY);
      // 鼠标没动、内容滚到了它下面：xterm 要等鼠标动了才认链接，这里按格子再认一次
      const uri = webLinkAt(term, col, row + term.buffer.active.viewportY);
      if (uri) { open(ev, uri); return; }
      sendInput?.(buildClickSequence(col, row));
      term.focus();   // 焦点在 mousedown 就给过了，这里只是兜底（放行分支下 xterm 未必 focus）
    } else if (action === 'select') {
      // 拖选松手：copy-on-select（保留高亮）
      const sel = readSelection();
      if (sel) onCopy?.(sel);
    }
  };

  // 兜「没开鼠标上报」的普通拖选：那条路径 mousedown 没被我们截，
  // 由 xterm 原生选中，这里只负责松手即复制。挂 document 上是因为拖到终端外松手时容器收不到 mouseup。
  let selDragFromTerm = false;
  const onSelectMouseDown = (ev) => {
    selDragFromTerm = ev.button === 0 && !!container?.contains(ev.target);
  };
  const onSelectMouseUp = (ev) => {
    if (ev.button !== 0 || !selDragFromTerm) return;
    selDragFromTerm = false;
    const sel = readSelection();
    if (sel) onCopy?.(sel);
  };

  // ⌘C 和右键菜单的「复制」：xterm 会放进原样的选区，抢在它前面
  const onCopyEvent = (ev) => {
    if (!term.hasSelection()) return;
    ev.clipboardData.setData('text/plain', readSelection());
    ev.preventDefault();
    ev.stopPropagation();
  };

  container.addEventListener('mousedown', onMouseDownCapture, true);
  container.addEventListener('copy', onCopyEvent, true);
  document.addEventListener('mousedown', onSelectMouseDown);
  document.addEventListener('mousemove', onMouseMoveDoc);
  document.addEventListener('mouseup', onMouseUpDoc);
  document.addEventListener('mouseup', onSelectMouseUp);

  return {
    /** 发往程序的数据过一遍（接在 term.onData 里）：返回空串表示不发 */
    filterOutgoing: (data) => (linkPress && isTerminalReport(data) ? '' : data),
    dispose() {
      files?.dispose();
      container.removeEventListener('mousedown', onMouseDownCapture, true);
      container.removeEventListener('copy', onCopyEvent, true);
      document.removeEventListener('mousedown', onSelectMouseDown);
      document.removeEventListener('mousemove', onMouseMoveDoc);
      document.removeEventListener('mouseup', onMouseUpDoc);
      document.removeEventListener('mouseup', onSelectMouseUp);
      webLinks.dispose();
    },
  };
}
