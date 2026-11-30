// 输入诊断：把最近的键盘 / 输入法事件按到达顺序留在内存里，出口拦下多余退格时自动导出一份。
//
// ── 为什么要有它 ──
// 输入法的问题只能靠**真实的事件序列**定位：同一次按键，不同输入法、不同浏览器派发的事件
// 个数和先后都不一样。豆包输入法的「Shift+= 第一下打不出」「删最后一个拼音字母多删一个字」
// 前后修了四轮（10-26 / 11-08 / 11-10 / 11-15），每一轮都只能靠读浏览器源码、在无头浏览器里
// 回放推测出来的序列来改，因为开发机上没有那个输入法，拿不到实机事件。有了这份留痕，
// 出一次问题就知道实际发生了什么。
//
// ── 只记形状，不记内容 ──
// 终端里会敲密码。所以：
//   · 文字（上屏的字、待选文字、输入框内容）只留**类别**：拉丁字母记 a、汉字等其他文字记 字、
//     数字记 9、空白记 _、其余符号记 #；
//   · 按键只留功能键的名字（Backspace / Enter / Shift …），能打出字符的键一律不留是哪个；
//   · 发给终端的内容同样只留类别，控制字符留名字（DEL / CR / ESC …）。
// 记录只在本页内存里，最多 MAX_ENTRIES 条，刷新即清空；只有拦下多余退格时才会离开浏览器（TerminalPanel.jsx saveDiagnostics）。

import { t } from './i18n';

// 留痕里的说明文字（框名、字段名、报告抬头）按记下 / 导出那一刻的界面语言写；行的结构两种语言一样，
// 只有「汉字等其他文字」的类别符号英文里写 L（中文里是 字）。

const MAX_ENTRIES = 400;
// 文字形状最多留这么多个字符（从末尾数），前面的只报总长度
const SHAPE_TAIL = 24;

const EVENT_TYPES = [
  'keydown', 'keyup', 'beforeinput', 'input',
  'compositionstart', 'compositionupdate', 'compositionend',
];

const CONTROL_NAMES = {
  '\x7f': 'DEL', '\r': 'CR', '\n': 'LF', '\x1b': 'ESC', '\t': 'TAB', '\x03': '^C', '\b': 'BS',
};

// 不产生字符的键位：code 原样留下；其余（字母、数字、符号键）只留「字符键」
const NON_PRINTING_CODE = /^(Backspace|Delete|Enter|NumpadEnter|Escape|Tab|Space|CapsLock|Shift|Control|Alt|Meta|Arrow|Home|End|Page|F\d)/;

function charShape(ch) {
  if (/[A-Za-z]/.test(ch)) return 'a';
  if (/\p{L}/u.test(ch)) return t('terminal.traceShapeOther');
  if (/\p{N}/u.test(ch)) return '9';
  if (/\s/.test(ch)) return '_';
  return '#';
}

/** 一段文字的形状：逐字符换成类别，超长时只留末尾并报总长度。 */
export function textShape(text) {
  if (typeof text !== 'string') return '-';
  const chars = Array.from(text);
  const tail = chars.slice(-SHAPE_TAIL).map(charShape).join('');
  return chars.length > SHAPE_TAIL ? `…${tail}${t('terminal.traceTotal', { total: chars.length })}` : `"${tail}"`;
}

/** 发给终端的内容的形状：控制字符留名字，其余同 textShape 的类别。 */
export function sendShape(data) {
  const chars = Array.from(String(data));
  const parts = chars.slice(0, SHAPE_TAIL).map((ch) => CONTROL_NAMES[ch]
    ? `[${CONTROL_NAMES[ch]}]`
    : (ch < ' ' ? '[^]' : charShape(ch)));
  return parts.join('') + (chars.length > SHAPE_TAIL ? `…${t('terminal.traceTotal', { total: chars.length })}` : '');
}

function keyShape(key) {
  if (typeof key !== 'string') return '-';
  if (key === ' ') return 'Space';
  return Array.from(key).length === 1 ? charShape(key) : key;
}

function codeShape(code) {
  if (!code) return '-';
  return NON_PRINTING_CODE.test(code) ? code : t('terminal.traceCharKey');
}

function describeEvent(e) {
  const parts = [e.type];
  if (e.type === 'keydown' || e.type === 'keyup') {
    parts.push(t('terminal.traceKeyCode', { code: e.keyCode }), `key=${keyShape(e.key)}`, `code=${codeShape(e.code)}`);
    if (e.repeat) parts.push(t('terminal.traceRepeat'));
    // 同一次系统按键派发的几个事件 timeStamp 相同，这是认出「补发的按键」的唯一依据
    parts.push(t('terminal.traceStamp', { stamp: e.timeStamp.toFixed(1) }));
  } else {
    if (e.inputType) parts.push(e.inputType);
    if (e.data != null) parts.push(`data=${textShape(e.data)}`);
  }
  if (e.isComposing) parts.push(t('terminal.traceComposing'));
  if (typeof e.target?.value === 'string') parts.push(t('terminal.traceBox', { shape: textShape(e.target.value) }));
  return parts.join(' ');
}

/**
 * @param {{ max?: number, now?: () => number }} [options] 注入用
 */
export function createImeTrace({ max = MAX_ENTRIES, now = () => performance.now() } = {}) {
  let entries = [];
  // 还在派发途中的事件：「有没有被取消」要等它派发完才知道
  let pending = [];

  const settle = () => {
    pending = pending.filter(({ entry, event }) => {
      if (event.eventPhase !== 0) return true;   // 还在派发（嵌套派发时会遇到）
      if (event.defaultPrevented) entry.text += ` ${t('terminal.traceCancelled')}`;
      return false;
    });
  };
  const push = (entry) => {
    entries.push(entry);
    if (entries.length > max) entries = entries.slice(-max);
  };

  return {
    /** 记一个键盘 / 输入事件。source：事件发生在哪个框（「终端」或「输入框」）。 */
    record(source, e) {
      settle();
      const entry = { at: now(), text: `${source} ${describeEvent(e)}` };
      push(entry);
      pending.push({ entry, event: e });
    },
    /** 记一次发给终端的内容。via：经哪条路发出（「终端」= xterm，「输入框」= 输入框与按钮）。 */
    recordSend(via, data) {
      if (String(data).startsWith('\x1b[<')) return;   // 鼠标上报（点击、滚轮），与输入无关且量大
      settle();
      push({ at: now(), text: `        ${t('terminal.traceSent', { via })} ${sendShape(data)}` });
    },
    /** 记一条处理结论（比如「出口拦下一个多余的退格」）。text 由调用方写死，不含用户输入。 */
    note(text) {
      settle();
      push({ at: now(), text: `        ※ ${text}` });
    },
    /** 导出成文字，每行一条，行首是距上一条的毫秒数。 */
    dump() {
      settle();
      let prev = entries[0]?.at ?? 0;
      return entries.map(({ at, text }) => {
        const gap = at - prev;
        prev = at;
        return `${`+${gap.toFixed(0)}`.padStart(7)}ms  ${text}`;
      }).join('\n');
    },
    get size() { return entries.length; },
  };
}

/** 本页共用的一份留痕。 */
export const imeTrace = createImeTrace();

// 只认这两个框：xterm 的隐藏输入框，和底部的终端输入框。登录框、改密码框等一律不记。
function sourceOf(target) {
  if (target?.tagName !== 'TEXTAREA') return null;
  if (target.classList.contains('xterm-helper-textarea')) return t('terminal.traceSourceTerminal');
  // 输入框的 aria-label 跟着界面语言变（TerminalComposer），按当前语言的那个名字认
  if (target.getAttribute('aria-label') === t('terminal.composerLabel')) return t('terminal.traceSourceComposer');
  return null;
}

/**
 * 在文档上装留痕（捕获阶段：早于页面里任何处理，记到的是事件到达时的原样）。
 * @returns {() => void} 卸载函数
 */
export function installImeTrace(doc = document, trace = imeTrace) {
  const onEvent = (e) => {
    const source = sourceOf(e.target);
    if (source) trace.record(source, e);
  };
  EVENT_TYPES.forEach((type) => doc.addEventListener(type, onEvent, true));
  return () => EVENT_TYPES.forEach((type) => doc.removeEventListener(type, onEvent, true));
}

/**
 * 诊断报告全文：环境（浏览器、屏幕倍率、页面缩放、字体到没到）+ 事件留痕。
 * 环境那几项对应另一类问题：页面被捏合放大、窗口换到另一块屏幕、网页字体没加载上。
 */
export function buildDiagnosticReport(win = window, trace = imeTrace) {
  const doc = win.document;
  const vv = win.visualViewport;
  const fonts = Array.from(doc.fonts ?? [])
    .filter((f) => f.status === 'loaded')
    .map((f) => `${f.family.replace(/"/g, '')} ${f.weight}`);
  return [
    t('terminal.reportTime', { time: new Date().toISOString() }),
    t('terminal.reportBrowser', { ua: win.navigator.userAgent }),
    t('terminal.reportScreen', { dpr: win.devicePixelRatio, width: win.innerWidth, height: win.innerHeight })
      + (vv ? t('terminal.reportViewport', { width: vv.width.toFixed(1), height: vv.height.toFixed(1), scale: vv.scale }) : ''),
    t('terminal.reportPageHeight', { height: doc.documentElement.style.getPropertyValue('--app-height') || t('terminal.reportNotCalibrated') }),
    t('terminal.reportFonts', { fonts: fonts.length ? [...new Set(fonts)].join(t('common.listSeparator')) : t('common.none') }),
    t('terminal.reportEvents', { count: trace.size, other: t('terminal.traceShapeOther') }),
    trace.dump(),
    '',
  ].join('\n');
}
