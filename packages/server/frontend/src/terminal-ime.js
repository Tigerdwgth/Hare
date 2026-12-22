import { isTouchOnlyDevice } from './input-device';

// 中文/日文等输入法（IME）在终端里的定位修复。
//
// ── 问题 ──
// xterm 用一个隐藏的 helper textarea 接收键盘与 IME 输入，CSS 初始把它丢到屏幕外：
//   .xterm .xterm-helper-textarea { position: absolute; left: -9999em; top: 0; width: 0; height: 0 }
// 系统输入法的候选框是画在「文本插入点」——也就是这个 textarea——的位置上的，
// 所以只要它还在 -9999em，候选框就画到屏幕外，用户看到的现象就是
// 「打拼音不跳出输入法、也切不动中英文」。
//
// xterm 自己有 _syncTextArea() 把 textarea 挪到光标处，但它**只挂在 onCursorMove 上**
// （xterm 6.0.0 CoreBrowserTerminal.ts:506 是唯一调用点）。这对普通 shell 够用（每敲一下光标就动），
// 对 codex / claude 这类全屏 TUI 不够：切到一个已经在等输入的会话时画面是静态的，
// 光标一次都不动，于是 textarea 从头到尾停在屏幕外。
//
// ── 解法 ──
// 自己在「IME 真正要用到位置」的时机补同步：textarea 获得焦点时、以及每次 keydown
// （按下拼音第一个字母时 compositionstart 还没发生，此刻挪好位置正合适）。
// 计算方式与 xterm 的 _syncTextArea 完全一致，只是触发时机更早、更全。

/** 从终端读出光标处的像素位置与单元格尺寸；拿不到（未渲染/光标不在可视区）时返回 null。 */
export function computeCursorBox(term) {
  const cell = term?._core?._renderService?.dimensions?.css?.cell;
  if (!cell?.width || !cell?.height) return null;
  const buffer = term.buffer?.active;
  if (!buffer) return null;
  const { cursorX, cursorY } = buffer;
  // 光标不在可视区时不动它：此时 xterm 自己也会跳过同步，硬挪反而把 IME 定到错误的行上
  if (cursorY < 0 || cursorY >= term.rows) return null;
  const col = Math.min(Math.max(cursorX, 0), term.cols - 1);
  return {
    left: col * cell.width,
    top: cursorY * cell.height,
    width: cell.width,
    height: cell.height,
  };
}

/** 把 helper textarea 挪到光标处。返回是否真的挪了（供测试与调试断言）。 */
export function syncTextAreaToCursor(term, textarea) {
  if (!textarea) return false;
  const box = computeCursorBox(term);
  if (!box) return false;
  textarea.style.left = `${box.left}px`;
  textarea.style.top = `${box.top}px`;
  textarea.style.width = `${box.width}px`;
  textarea.style.height = `${box.height}px`;
  textarea.style.lineHeight = `${box.height}px`;
  return true;
}

/**
 * 给终端接上 IME 定位同步。
 * @param {import('@xterm/xterm').Terminal} term
 * @param {HTMLElement} container  term.open() 的宿主元素
 * @returns {{ sync: () => boolean, dispose: () => void }}
 */
export function attachImeCursorSync(term, container) {
  const textarea = container?.querySelector('.xterm-helper-textarea')
    || term?._core?.textarea
    || container?.querySelector('textarea');

  const sync = () => syncTextAreaToCursor(term, textarea);

  // focus：切会话/点终端后第一次输入之前就位
  // keydown（capture，早于 xterm 自己的处理）：按下拼音首字母时 compositionstart 还没发生，
  //   此刻挪好，候选框才会开在光标下方而不是屏幕外
  textarea?.addEventListener('focus', sync);
  textarea?.addEventListener('keydown', sync, true);

  // 首次挂载时先摆一次，省得「切过去还没点就打字」那一下落在 -9999em
  sync();

  return {
    sync,
    dispose() {
      textarea?.removeEventListener('focus', sync);
      textarea?.removeEventListener('keydown', sync, true);
    },
  };
}

// ── 输入法开着时的符号与退格（豆包输入法：Shift+= 第一下打不出 +、偶尔删不掉）──
//
// 输入法开着时按键的 keydown 是 keyCode 229（key='Process'），字符由输入法稍后写进 xterm 的
// helper textarea。有三种写法，xterm 6.0.0 各有一处接不住：
//
// ① 直接上屏（insertText）。xterm 对 229 按键是 keydown 后 setTimeout(0) 比对一次 textarea
//    （CompositionHelper._handleAnyTextareaChanges）；输入法写得比这晚就比对不出差异，而那次
//    input 事件到达时只要有任何键还按着（比如 Shift），_inputEvent 又会因 _keyDownSeen 跳过 —— 丢字。
//    解法：229 按键不交给 xterm 的定时比对（自定义按键处理返回 false，见 isImeProcessKeydown），
//    凡是不在组合中的 insertText 都由这里发出，与写入快慢、中间夹没夹别的键无关。
//
// ② 把符号挂成「待定文字」（composition）。豆包 0.6.8 起的「符号自动替换」会把 + - > 这类符号
//    先放进组合里，等下一个键看要不要替换（如 -> 换成 →），下一键才提交上一个。普通输入框里能看到
//    带下划线的待定符号，终端里看不到，于是表现成「第一下打不出来，第二下才出来（其实是第一下的）」，
//    此时按 Backspace 删的也是输入法里那个待定符号，终端什么都收不到 —— 「偶尔删不掉」。
//    终端不需要符号替换，解法：组合里只有符号、没有任何字母（拼音必有字母）时，立刻让输入法提交。
//    提交手段是让 textarea 失焦再聚焦 —— 实测 Chrome 在失焦时同步结束组合（compositionend 先于
//    blur 派发），xterm 照常走 compositionend 把这个符号发出去；改 textarea.value 不会结束组合。
//    这一下失焦/聚焦要对 xterm 隐身：它的 blur 处理会清空 textarea（compositionend 的定时读取就读空了）、
//    开了焦点上报（DECSET 1004）时还会给程序发 ESC[O / ESC[I，所以在容器捕获阶段拦掉这对事件。
//    macOS 上 Chrome 失焦后会通知输入法丢弃待定文字，输入法可能以 insertText 再交一遍同样的符号；
//    强制提交之后、下一次按键之前到达的同一段文字视为重复，不再发。
//    手机/平板不做：失焦会收起软键盘。
//
// ③ 退格。输入法把 Backspace 接过去（keyCode 229）再让浏览器删一个字。xterm 不处理这个删除，
//    而 textarea 为空时（xterm 回车后会清空、上屏的字也不再写进去）浏览器没东西可删、根本不派发事件。
//    所以不在组合中的 229 Backspace 在 keydown 时就发 DEL，随后若还有 deleteContentBackward 只拦不发。
//    组合中的 Backspace 也可能是普通键码 8：必须在捕获阶段挡住 xterm，但不取消浏览器默认动作，
//    让输入法删待选文字。
//    一次 Backspace 按下去，浏览器可能派发不止一个事件，都算在这一次按键头上、不能再变成终端退格：
//    · 删除通知（deleteContentBackward）可能晚于 compositionend 才到，也可能来不止一次；
//    · macOS 的 Chromium 在「输入法结束了组合、又把这次按键交回给应用」时（删最后一个拼音字母时
//      有的输入法这么做），先发一个 229 的 keydown，等组合结束后再补发一个真实键码 8 的 keydown
//      （render_widget_host_view_cocoa.mm 的 delayEventUntilAfterImeComposition）。两个 keydown 来自
//      同一个系统按键事件，timeStamp 相同，据此认出第二个。待选文字是被删空的（compositionend 的
//      data 为空）就吞掉它，否则已打出来的字会被多删一个；输入法是把剩下的字母上屏后再交回按键的，
//      则照常交给 xterm（发出那几个字母 + 一次退格）。
//
// 不在组合中的上屏/删除都在 beforeinput 上处理并取消（字不进 textarea），原因见 onBeforeInput。
// 例外是 xterm 已在 keypress 里发出的字：大写 A–Z（xterm 为 macOS 大写锁定留的 HACK，keydown 放行、
// 改在 keypress 发）和第三层 Shift（macOS 的 Option、Windows 的 AltGr）。xterm 的 keypress 处理
// 不取消默认动作，浏览器随后照样派发 beforeinput(insertText)；xterm 自己靠 _keyPressHandled 在 input
// 上跳过它，这里若再发一次，每个大写字母就进终端两次。所以 keypress 发出的那个字（term.onKey 里
// domEvent 为 keypress）到达 beforeinput 时只拦不发。
//
// ④ 出口把关（11-19）。上面按「事件序列」认第二个 keydown 的做法，用户实机（豆包）仍报多删，
//    说明豆包走的是另一条序列，例如：时间戳不同的补发按键，或者组合结束后才到的删除。
//    与其继续猜序列，不如在所有发往终端的数据汇合的出口（xterm onData）按结果把关：
//    输入法这一下退格把待选文字删空之后的 STRAY_DEL_WINDOW_MS 毫秒内，再出现的 DEL 一律视为同一次按键的
//    多余回声，不发。不在组合中、由这里自己发出 DEL 的那一下同理：自己那一个放行，窗口内其余的不发。
//    窗口内按了别的键（继续打字）、或者退格键真的松开过，就立刻关窗：再来的退格是用户又按了一次。
//    （12-22：38 份实机诊断里拦下的 DEL 全是这种，删空拼音后接着删字，松键到再按只隔几十毫秒。）
//    补发的假 keyup 与 keydown 的 timeStamp 相同，不算松开。拦下时回调 onStrayDelete，供留痕与自动存诊断。
//
// ⑤ 输入框用完就清空。xterm 把组合文字读作「从组合开始时的长度到末尾」，框里有残留就会读错：
//    右键会把终端里选中的字放进框并全选，接着打的字一个都发不出去；粘贴的整段也留在框里，光标不在末尾时
//    发出去的是那段的尾巴。所以组合文字发完、粘贴完、下一次输入法输入开始前，框都是空的。

/** 待选文字被退格删空后，这段时间内再到的 DEL 视为同一次按键的回声。 */
export const STRAY_DEL_WINDOW_MS = 100;

/** 输入法接管的按键（keydown 的 keyCode 229）。供 attachCustomKeyEventHandler 用：返回 true 时交给 attachImeCommitInput。 */
export function isImeProcessKeydown(e) {
  return e.type === 'keydown' && e.keyCode === 229;
}

/** 组合文字里没有任何字母（拼音、假名、谚文都算字母）—— 只有符号/数字，是被挂起的直接上屏字符。 */
export function isLetterFreeComposition(text) {
  return typeof text === 'string' && text.length > 0 && !/\p{L}/u.test(text);
}

/**
 * 一次 Backspace 按键的归属（上面 ③ 的第二条）。终端与底部输入框（TerminalComposer）共用：
 * 同一次按键补发的第二个 keydown 在两处都要认出来 —— 终端里它会变成一次多余的 DEL，
 * 输入框里浏览器会照它带的删除命令多删一个字（空框时则被当成透传键发给终端）。
 *
 * 用法：输入法接走 Backspace 的那个 keydown 调 begin；compositionend / keyup 原样转进来；
 * 之后每个不在组合中的 Backspace keydown 先问 echoedCommit。
 */
export function createBackspacePress() {
  let press = null;   // { stamp: 那个 keydown 的 timeStamp, committedText: 它结束组合时上屏的文字 }
  return {
    begin(e) { press = { stamp: e.timeStamp, committedText: '' }; },
    clear() { press = null; },
    compositionEnd(e) { if (press !== null) press.committedText = e.data || ''; },
    // 真正松开按键才算这次按键结束；补发的假 keyup 与 keydown 的 timeStamp 相同，不算
    // 返回 true 表示这次按键到此结束
    keyUp(e) {
      if (press === null || e.timeStamp === press.stamp) return false;
      press = null;
      return true;
    },
    /**
     * 这个 keydown 若是 begin 那次按键补发的第二个，返回那次按键结束组合时上屏的文字
     * （待选文字是被删空的则为空串）；不是则返回 null。
     */
    echoedCommit(e) { return press !== null && e.timeStamp === press.stamp ? press.committedText : null; },
  };
}

/**
 * 接上输入法开着时的符号 / 退格通道。必须与自定义按键处理里的 isImeProcessKeydown 配套使用。
 * @param {import('@xterm/xterm').Terminal} term
 * @param {HTMLElement} container  term.open() 的宿主元素
 * @param {{ forceCommitSymbols?: boolean, onStrayDelete?: () => void, now?: () => number }} [options]
 *   forceCommitSymbols：符号组合立刻提交（手机/平板传 false）；
 *   onStrayDelete：出口拦下一个多余 DEL 时调用（见上面 ④）；now：时钟，测试注入用
 * @returns {{ dispose: () => void, filterOutgoing: (data: string) => string }}
 *   filterOutgoing：发往终端前过一遍（接在 term.onData 里），返回空串表示这段不发
 */
export function attachImeCommitInput(term, container, {
  forceCommitSymbols = !isTouchOnlyDevice(),
  onStrayDelete,
  now = () => performance.now(),
} = {}) {
  if (!container) return { dispose() {}, filterOutgoing: (data) => data };
  const textarea = container.querySelector('.xterm-helper-textarea')
    || term?._core?.textarea
    || container.querySelector('textarea');

  let composing = false;
  let compositionText = '';
  let commitQueued = false;
  let forcing = false;          // 正在做强制提交的失焦/聚焦
  let forcedText = null;        // 强制提交的那段文字，下次按键前到达的同文 insertText 视为重复
  let deleteHandled = false;    // 本次 Backspace 已交给输入法，或已向终端发过 DEL；到下一次按键前的删除通知都不再转发
  const backspacePress = createBackspacePress();   // 这里处理过的那次 Backspace 按键
  let keypressSent = null;      // 本次按键 xterm 已在 keypress 里发出的字，随后的同文 insertText 不再发
  let waitComposition = false;  // xterm 还没把刚结束的组合发出去
  const queued = [];
  // ④ 出口把关
  let imeBackspace = false;     // 最近一次按键是交给输入法的退格（组合中按下的）
  let strayDelUntil = 0;        // 这一刻之前到达出口的 DEL 是多余回声
  let ownDelPending = 0;        // 这里自己发出、还没经过出口的 DEL 个数（它们要放行）

  // 见上面 ⑤。组合中、或 xterm 还没读走刚结束的组合时不能动
  const clearLeftover = () => {
    if (!composing && !waitComposition && textarea.value) textarea.value = '';
  };

  // xterm 在 compositionend 后 setTimeout(0) 才把组合文字发出去；这期间这里要发的字排在它后面，
  // 否则「你」还没发、紧跟着的「，」先到，顺序就反了
  const send = (data) => {
    if (waitComposition) queued.push(data);
    else term.input(data);
  };
  // 冒泡阶段：晚于 xterm 挂在 textarea 上的 compositionend 处理，定时器排在它的后面
  const onCompositionFlushed = () => {
    waitComposition = true;
    setTimeout(() => {
      waitComposition = false;
      queued.splice(0).forEach((data) => term.input(data));
      clearLeftover();
    }, 0);
  };

  const commitSymbolComposition = () => {
    commitQueued = false;
    if (!composing || !isLetterFreeComposition(compositionText) || document.activeElement !== textarea) return;
    forcedText = compositionText;
    forcing = true;
    try {
      textarea.blur();
      textarea.focus({ preventScroll: true });
    } finally {
      forcing = false;
    }
  };

  const onKeyDown = (e) => {
    const isBackspace = e.code === 'Backspace' || e.key === 'Backspace';
    const inComposition = composing || e.isComposing;
    // 同一次 Backspace 按键补发的第二个 keydown（见上面 ③）
    const echoedCommit = isBackspace && !inComposition ? backspacePress.echoedCommit(e) : null;
    if (echoedCommit !== null) {
      if (echoedCommit) return;   // 字母已上屏：交给 xterm 发出它们并退格一次
      e.stopPropagation();        // 待选文字已被这次按键删空：到此为止
      e.preventDefault();
      return;
    }
    forcedText = null;
    keypressSent = null;
    deleteHandled = false;
    backspacePress.clear();
    imeBackspace = false;
    // 接着打别的键了、或按住退格在连发：之后的 DEL 是用户自己的意图
    if (!isBackspace || e.repeat) strayDelUntil = 0;
    if (inComposition) {
      if (isBackspace) {
        deleteHandled = true;
        imeBackspace = true;
        backspacePress.begin(e);
        e.stopPropagation(); // 不让 xterm 提交待选文字并发 DEL；默认动作仍交给输入法
      }
      return;
    }
    if (e.keyCode !== 229) return;
    clearLeftover();
    if (e.code === 'Backspace') {
      deleteHandled = true;
      backspacePress.begin(e);
      ownDelPending += 1;
      send('\x7f');
      strayDelUntil = now() + STRAY_DEL_WINDOW_MS;
    }
  };
  const onKeyUp = (e) => {
    if (backspacePress.keyUp(e)) strayDelUntil = 0;
  };
  const onCompositionStart = () => { clearLeftover(); composing = true; compositionText = ''; };
  const onCompositionUpdate = (e) => { compositionText = e.data || ''; };
  const onCompositionEnd = (e) => {
    composing = false;
    compositionText = '';
    backspacePress.compositionEnd(e);
    // 待选文字被这次退格删空：输入法已经用掉了这一下，之后紧跟着的 DEL 都是回声
    if (imeBackspace && !e.data) strayDelUntil = now() + STRAY_DEL_WINDOW_MS;
  };

  const filterOutgoing = (data) => {
    if (data !== '\x7f') return data;
    if (ownDelPending > 0) { ownDelPending -= 1; return data; }
    if (now() < strayDelUntil) {
      onStrayDelete?.();
      return '';
    }
    return data;
  };

  // 不在组合中的上屏 / 删除由这里发。返回 true 表示已处理（调用方负责拦住事件）
  const handleEdit = (e) => {
    if (e.inputType === 'insertText' && e.data) {
      if (keypressSent !== null && e.data === keypressSent) keypressSent = null;   // xterm 已在 keypress 里发过
      else if (forcedText !== null && e.data === forcedText) forcedText = null;   // 强制提交后输入法重交的同一段
      else send(e.data);
      return true;
    }
    if (e.inputType === 'deleteContentBackward') {
      if (!deleteHandled) send('\x7f'); // 否则这次退格已由输入法消费，或 keydown 时已发过 DEL
      return true;
    }
    return false;
  };
  // beforeinput 上处理并取消：字不进 textarea。否则 xterm 结束组合时「从组合起点读到 textarea 末尾」的
  // 延时读取会把这个字再读一遍（紧跟在拼音提交、符号强制提交后输入时就会重复）。
  const onBeforeInput = (e) => {
    if (composing || e.isComposing || !e.cancelable) return;
    if (handleEdit(e)) { e.preventDefault(); e.stopPropagation(); }
  };
  const onInput = (e) => {
    if (composing || e.isComposing) {
      // 组合文字已写进 textarea（xterm 在 compositionstart 记好了起点）：这时提交，xterm 读得到它。
      // 用微任务而不是定时器 —— 连续输入时 Chrome 会优先处理输入事件、定时器被推迟几十毫秒，
      // 这段空档里输入法若已经处理下一个键，会和强制提交抢同一个符号。
      if (forceCommitSymbols && !commitQueued && e.inputType === 'insertCompositionText'
          && isLetterFreeComposition(compositionText)) {
        commitQueued = true;
        queueMicrotask(commitSymbolComposition);
      }
      return;
    }
    // beforeinput 不可取消时才会走到这里（可取消的已在 beforeinput 处理并取消，不会再有 input）
    if (handleEdit(e)) e.stopPropagation();
    clearLeftover();
  };
  const onFocusChange = (e) => { if (forcing) e.stopPropagation(); };

  const listeners = [
    ['keydown', onKeyDown],
    ['keyup', onKeyUp],
    ['compositionstart', onCompositionStart],
    ['compositionupdate', onCompositionUpdate],
    ['compositionend', onCompositionEnd],
    ['beforeinput', onBeforeInput],
    ['input', onInput],
    ['blur', onFocusChange],
    ['focus', onFocusChange],
    ['focusout', onFocusChange],
    ['focusin', onFocusChange],
  ];
  listeners.forEach(([name, fn]) => container.addEventListener(name, fn, true));
  container.addEventListener('compositionend', onCompositionFlushed);
  const keySubscription = term.onKey(({ key, domEvent }) => {
    if (domEvent.type === 'keypress') keypressSent = key;
  });
  return {
    filterOutgoing,
    dispose() {
      keySubscription.dispose();
      listeners.forEach(([name, fn]) => container.removeEventListener(name, fn, true));
      container.removeEventListener('compositionend', onCompositionFlushed);
    },
  };
}
