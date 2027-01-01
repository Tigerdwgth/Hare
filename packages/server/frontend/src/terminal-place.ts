// 重连、切回来重新打开、relay 与直连互换时，终端清空、整份历史从头重放一遍；别人也打开了这个会话，开发机也给所有观众重放。
// 看着的人不该觉察：自己要来的重放，放完之前屏幕上留着原来那张画面；正在往回看的人一直看着那几行，离开期间程序又打印过也一样。
import type { Terminal } from '@xterm/xterm';

/** 这么久没有新的来：重放断在了半路，或者那不是重放，是程序自己清了屏 */
const QUIET_MS = 2000;
/** 写出来的不到一屏、又停了：没有历史可放，是刚（重新）开的会话自己打印的 */
const PAUSE_MS = 300;
/** 放得太慢，就看着它放 */
const LONGEST_MS = 10_000;
/** 屏幕上原来什么都没有的，别空太久 */
const EMPTY_MS = 1000;
/** 人自己动了这个终端就不再替他留着（左右分屏时动的可能是另一个）。在终端里打字要看着末尾，Shift+PageUp 是自己在翻 */
const TAKES_OVER = ['wheel', 'pointerdown', 'touchstart', 'touchmove', 'keydown'];

interface Drawing { _renderRows?: () => void; _renderer: { value: { renderRows(): void; clear?: () => void } } }

/** 屏幕上留着现在这张画面：xterm 照常处理输出，只是不画。返回的函数换上新的 */
function holdPicture(term: Terminal) {
  const service = (term as unknown as { _core: { _renderService: Drawing } })._core._renderService, renderer = service._renderer.value;
  const { renderRows } = renderer;   // 焦点来去、选区没了的时候，xterm 不经 _renderRows 直接叫它画
  service._renderRows = renderer.renderRows = renderer.clear = () => {};
  return () => {
    delete service._renderRows;
    delete renderer.clear;
    renderer.renderRows = renderRows;
    term.refresh(0, term.rows - 1);
  };
}

const rowText = (term: Terminal, row: number) => term.buffer.active.getLine(row)?.translateToString(true);

/** 重放完以后，`reading` 这几行从第几行起。原来离末尾 `above` 行，离开时又打印过就更远；找不到（宽度变了、程序改写过历史）就还按那么多行算 */
function placeOf(term: Terminal, reading: string[], above: number) {
  const before = term.buffer.active.baseY - above;
  for (let top = before; top >= 0; top--) if (reading.every((text, i) => rowText(term, top + i) === text)) return top;
  return before;
}

export function createReplayKeeper() {
  let watched: Terminal | undefined;
  let asked = false;   // 在等的、在放的是自己要来的重放
  let above = 0;       // 往回看了多少行
  let reading: string[] = [];   // 看着的那几行字；末尾那一屏不算，程序还会改它
  let show: (() => void) | undefined;   // 正留着旧画面：换上新的
  let stop = () => {};

  function finish() {
    stop();
    asked = false;
    above = 0;
    show?.();
  }

  /** 先别画，最多这么久 */
  function hold(term: Terminal, longest: number) {
    const release = holdPicture(term), limit = setTimeout(() => show?.(), longest);
    show = () => { show = undefined; clearTimeout(limit); release(); };
  }

  /** 终端马上要清空 */
  function begin(term: Terminal) {
    const { type, baseY, viewportY, cursorX, cursorY } = term.buffer.active;
    let empty = !show && type === 'normal' && !baseY && !cursorX && !cursorY;
    if (viewportY < baseY) {   // 还没回去又清一次的时候在末尾，记着的仍是最早那次
      above = baseY - viewportY;
      reading = Array.from({ length: Math.min(above, term.rows) }, (_, i) => rowText(term, viewportY + i)!);
    }
    stop();
    if (!asked && !above) return;   // 多半是程序自己清了屏，照常画
    if (!show && !empty) hold(term, LONGEST_MS);
    let whole = false;
    let quiet: ReturnType<typeof setTimeout>;
    // zmx 的重放总以光标的样式结尾，历史里没有它（terminal.zig 的 serializeTerminalState）
    const style = term.parser.registerCsiHandler({ intermediates: ' ', final: 'q' }, () => { whole = true; return false; });
    const parsed = term.onWriteParsed(() => {
      clearTimeout(quiet);
      const now = term.buffer.active;
      if (whole) {
        const top = above ? placeOf(term, reading, above) : now.baseY;
        if (top > -term.rows) term.scrollToLine(top);   // 新的历史短了一屏以上：原来看的已经不在了，留在末尾，不要停到最顶上
        finish();
        return;
      }
      // 空屏上写的头一屏看着它写，再多就是历史
      if (empty && !show && now.baseY) { empty = false; hold(term, EMPTY_MS); }
      const short = show && !now.baseY && (now.cursorX || now.cursorY);
      quiet = setTimeout(() => { if (asked && above) show?.(); else finish(); }, short ? PAUSE_MS : QUIET_MS);   // 断在半路的，重连后还会再放：往回看的位置接着记
    });
    const takeOver = (event: Event) => {
      if (event.type === 'keydown') { if (event.target === term.textarea) above = 0; }
      else if (term.element?.contains(event.target as Node)) finish();
    };
    for (const event of TAKES_OVER) window.addEventListener(event, takeOver, true);
    stop = () => {
      clearTimeout(quiet);
      style.dispose();
      parsed.dispose();
      for (const event of TAKES_OVER) window.removeEventListener(event, takeOver, true);
    };
  }

  return {
    /** 自己要来的重放到了：写清屏之前调。前面的可能还没写完（刚打开又换到直连），排着队记 */
    expect(term: Terminal) {
      term.write('', () => { asked = true; });
      if (watched === term) return;
      watched = term;
      term.parser.registerEscHandler({ final: 'c' }, () => { begin(term); return false; });
    },
    /** 要到末尾去了 */
    toEnd: () => { above = 0; },
    /** 终端没了 */
    dispose: finish,
  };
}
