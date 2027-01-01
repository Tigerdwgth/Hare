// 终端里的鼠标：点一下、拖着选、点链接。桌面版和接着鼠标的平板共用，事件接线有真 DOM 的回归测试（tests/terminal-pointer.test.js）。
//
// 程序要了鼠标上报（Claude Code、vim、htop）时，xterm 是二选一：左键全归程序，要选字得按住 Option（Mac）/ Shift。
// Hare 两样都要：点一下归程序，拖过去是选字并复制。所以左键由我们来报（onMouseUp），xterm 自己那一份在它上报的出口拦下（restrictMouseEvent）。
// 事件本身一概不拦：xterm 靠按下那一下拿焦点（晚一点，输入法就接不上，点完终端打拼音没有候选框）、认链接（Linkifier 比对按下和松开是不是同一个）。
//
// 拖着选用的是 xterm 的选区服务。程序要了上报时它停着，只收「按着强制选中的键」的那种按下，
// 所以补交给它的那一下要带上这个键（withForcedSelection）；原样补交是空操作。

import { printedLinks } from './terminal-web-links';
import { cellAt, createPointerTracker, LEFT, NO_BUTTON, RIGHT, sendableReport, tapInput } from './terminal-mouse-click';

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
 * 给终端接上鼠标与可点链接。
 *
 * @param {import('@xterm/xterm').Terminal} term
 * @param {HTMLElement} container  term.open() 的宿主元素
 * @param {object} opts
 * @param {(text: string) => void} opts.sendInput   把数据送进 PTY
 * @param {(text: string) => void} opts.onCopy      复制入口（由调用方决定剪贴板策略）
 * @param {ReturnType<import('./terminal-show-links').useTerminalDocuments>} opts.documents  打开网址和文件
 * @param {() => string} opts.readSelection  取选中的文字（terminal-command-copy.js 的 selectionText）
 * @param {boolean} [opts.menu]  右键打开 Hare 自己的菜单（平板的「更多」，mobile/tablet-mouse.ts）：程序从不收到右键
 * @returns {{ dispose: () => void }}
 */
export function attachTerminalPointer(term, container, { sendInput, onCopy, documents, readSelection, menu = false }) {
  const core = term._core, screen = core.screenElement, selectionService = core._selectionService;
  const forceModifier = detectForceSelectionModifier(selectionService);

  // ── xterm 自己报给程序的 ──
  // 左键不报。选着字时鼠标走过、按右键也不报：每报一次 xterm 都把选区清掉，还没来得及 Ctrl+C、没来得及点菜单里的「复制」
  const mouse = core.mouseStateService, allowed = mouse.restrictMouseEvent.bind(mouse);
  mouse.restrictMouseEvent = (event) => event.button !== LEFT && !(menu && event.button === RIGHT)
    && !(term.hasSelection() && (event.button === NO_BUTTON || event.button === RIGHT)) && allowed(event);
  // 程序用老编码时，滚轮和右键 xterm 从这里给出来，不走 onData
  const oldReports = term.onBinary((report) => { if (sendableReport(report)) sendInput(report); });

  // ── 链接 ──
  const pointer = createPointerTracker();
  let overLink = false;   // hover / leave 记着「指针停在链接上」，不去摸 Linkifier 的私有字段
  let press = null;   // 最近一次左键按下的那一刻
  let before;   // 按下之前选着哪里
  /** 左键点了一下。拖着选字、双击选词的第二下、右键，都不是要打开底下的链接 */
  const isClick = (event) => event.button === LEFT && event.detail <= 1 && !pointer.dragging();
  const open = (event, uri) => { if (isClick(event)) documents.openWeb(uri, event); };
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
  const files = documents.install(term, { hover: () => { overLink = true; }, leave: () => { overLink = false; } }, isClick);

  // ── 鼠标 ──
  // 拖到别处松手也要收得到：另一半里的网页、窗口外面
  const onPointerDown = (event) => {
    if (event.pointerType === 'mouse' && event.button === LEFT) screen.setPointerCapture(event.pointerId);
  };

  const onMouseDown = (event) => {
    before = term.getSelectionPosition();
    if (event.button !== LEFT) return;
    pointer.down(event.clientX, event.clientY);
    press = {
      event, link: overLink, selected: term.hasSelection(),
      program: term.modes.mouseTrackingMode !== 'none', forced: selectionService.shouldForceSelection(event),
    };
  };

  const onMouseMove = (event) => {
    // 按着 Ctrl 点出系统菜单（Mac）之后没有松开这件事：不算还按着
    if (!(event.buttons & 1)) { pointer.cancel(); return; }
    if (pointer.move(event.clientX, event.clientY) !== 'drag' || !press.program || press.forced) return;
    selectionService.handleMouseDown(withForcedSelection(press.event, forceModifier));
  };

  const onMouseUp = (event) => {
    const action = pointer.up(event.button);
    if (action !== 'click' && action !== 'select') return;
    const { link, selected, program, forced } = press;
    if (action === 'click' && program && !forced) term.clearSelection();   // 选区服务停着，不会自己清
    if (term.hasSelection()) {   // 选好就复制（保留高亮）：拖过去的，双击选的词
      const text = readSelection();
      if (text) onCopy(text);
      return;
    }
    // 点在链接上归链接；点一下只为取消选区，光标不动；Option（Alt）点，xterm 自己会挪光标
    if (action !== 'click' || link || forced || (!program && (selected || event.altKey))) return;
    const at = screen.getBoundingClientRect(), { col, row } = cellAt(term, at, event);
    // 鼠标没动、内容滚到了它下面，或者开发机还没说那是不是文件：xterm 还不认得这个链接，按格子再认一次
    documents.tap(term, col, row, () => {
      const input = tapInput(term, at, event);
      if (input) sendInput(input);
    }, event);
  };

  // 右键时 xterm 选中那里的词（rightClickSelectsWord）。那里没有词，原来选着的还选着：菜单里的「复制」是复制它
  const onContextMenu = () => {
    if (!menu || !before || term.hasSelection()) return;
    const { start, end } = before;
    term.select(start.x, start.y, (end.y - start.y) * term.cols + end.x - start.x);
  };

  // ⌘C 和右键菜单的「复制」：xterm 会放进原样的选区，抢在它前面
  const onCopyEvent = (ev) => {
    if (!term.hasSelection()) return;
    ev.clipboardData.setData('text/plain', readSelection());
    ev.preventDefault();
    ev.stopPropagation();
  };

  screen.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('mousedown', onMouseDown, true);   // 先于 xterm：它按下就清掉选区
  container.addEventListener('contextmenu', onContextMenu);
  container.addEventListener('copy', onCopyEvent, true);
  // 捕获阶段：补交了按下，xterm 才在 document 上听挪动，这样同一下挪动还轮得到它。页面忙的时候一路的挪动并成一下送来，没有第二下
  window.addEventListener('mousemove', onMouseMove, true);
  document.addEventListener('mouseup', onMouseUp);

  return {
    dispose() {
      delete mouse.restrictMouseEvent;
      oldReports.dispose();
      files.dispose();
      screen.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('mousedown', onMouseDown, true);
      container.removeEventListener('contextmenu', onContextMenu);
      container.removeEventListener('copy', onCopyEvent, true);
      window.removeEventListener('mousemove', onMouseMove, true);
      document.removeEventListener('mouseup', onMouseUp);
      webLinks.dispose();
    },
  };
}
