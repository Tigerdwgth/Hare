// 终端字节搬运层：编码 / 解码 / 尺寸判据 / 写入合批。
// 这四件事桌面版与手机版共用同一份实现，且每一件都有过对应的线上故障，
// 所以这里断言的是行为本身（真 TextEncoder、真 rAF、真 xterm 那样的 write 契约）。

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { Terminal } from '@xterm/xterm';
import {
  encodeInput, decodePtyData, base64ToBytesLoop, formatTextBlock, measureTerminalSize, createPtyWriteBatcher,
  remeasureCharSize, installWebFontRefit,
  MIN_COLS, MIN_ROWS,
} from '../src/terminal-io.js';

describe('formatTextBlock', () => {
  test('单行原样发', () => {
    expect(formatTextBlock('ls -la', true)).toBe('ls -la');
  });

  test('多行包成一段粘贴，LF 和 CRLF 都转成回车', () => {
    expect(formatTextBlock('a\nb\r\nc', true)).toBe('\x1b[200~a\rb\rc\x1b[201~');
  });

  test('程序没开 bracketed paste：只转换行，不加标记', () => {
    expect(formatTextBlock('a\nb', false)).toBe('a\rb');
  });

  test('文字里混入的结束标记被去掉，后面的内容不会被当成按键执行', () => {
    expect(formatTextBlock('a\n\x1b[201~rm -rf x\n', true)).toBe('\x1b[200~a\rrm -rf x\r\x1b[201~');
  });
});

describe('encodeInput / decodePtyData', () => {
  test('几十万字节的长文字不爆栈，往返不变', () => {
    const text = '长文字'.repeat(200_000);
    const bytes = decodePtyData(encodeInput(text));
    expect(new TextDecoder().decode(bytes)).toBe(text);
  });

  test('ASCII 往返', () => {
    expect(Array.from(decodePtyData(encodeInput('ls -la\r')))).toEqual(
      Array.from(new TextEncoder().encode('ls -la\r'))
    );
  });

  test('中文按 UTF-8 编码后再 base64（直接 btoa 会抛 InvalidCharacterError）', () => {
    const b64 = encodeInput('继续\r');
    expect(() => btoa('继续')).toThrow();          // 前提：裸 btoa 真的不行
    expect(new TextDecoder().decode(decodePtyData(b64))).toBe('继续\r');
  });

  test('转义序列原样过（方向键 / Ctrl-C 全靠它）', () => {
    for (const seq of ['\x1b[A', '\x1b[B', '\x03', '\x1b', '\x7f']) {
      expect(new TextDecoder().decode(decodePtyData(encodeInput(seq)))).toBe(seq);
    }
  });

  test('emoji 这类四字节字符也完整往返', () => {
    expect(new TextDecoder().decode(decodePtyData(encodeInput('🐰ok')))).toBe('🐰ok');
  });

  test('解码出来的是 Uint8Array —— term.write 认字节，不认字符串', () => {
    expect(decodePtyData(encodeInput('x'))).toBeInstanceOf(Uint8Array);
  });
});

describe('decodePtyData 的两种实现', () => {
  // 与 daemon 一致：Node Buffer 编出来的 base64（带 = 补齐），覆盖 0~3 的各种余数和全部 256 种字节值
  const cases = [0, 1, 2, 3, 4, 5, 255, 256, 257, 65536 + 1].map((n) => {
    const bytes = new Uint8Array(n);
    for (let i = 0; i < n; i++) bytes[i] = (i * 131 + 7) & 0xff;
    return bytes;
  });
  const toB64 = (bytes) => Buffer.from(bytes).toString('base64');

  test('手写循环与原生 fromBase64、Buffer 解出来逐字节相同', () => {
    for (const bytes of cases) {
      const b64 = toB64(bytes);
      expect(Array.from(base64ToBytesLoop(b64))).toEqual(Array.from(bytes));
      expect(Array.from(decodePtyData(b64))).toEqual(Array.from(bytes));
      if (typeof Uint8Array.fromBase64 === 'function') {
        expect(Array.from(Uint8Array.fromBase64(b64))).toEqual(Array.from(bytes));
      }
    }
  });

  test('运行环境有原生 fromBase64 时用它', () => {
    if (typeof Uint8Array.fromBase64 !== 'function') return;
    expect(decodePtyData).not.toBe(base64ToBytesLoop);
  });

  test('UTF-8 多字节字符跨消息拆开也能还原（由 xterm 的 UTF-8 解码器拼回）', () => {
    const all = new TextEncoder().encode('中文🐰');
    const a = decodePtyData(toB64(all.subarray(0, 4)));
    const b = decodePtyData(toB64(all.subarray(4)));
    expect(new TextDecoder().decode(new Uint8Array([...a, ...b]))).toBe('中文🐰');
  });
});

describe('measureTerminalSize', () => {
  const fakeFit = () => ({ fit: vi.fn() });
  const el = (w, h) => ({ offsetWidth: w, offsetHeight: h });

  test('量到合法尺寸就返回它，并先 fit 一次', () => {
    const fit = fakeFit();
    const size = measureTerminalSize(el(800, 600), { cols: 100, rows: 30 }, fit);
    expect(size).toEqual({ cols: 100, rows: 30 });
    expect(fit.fit).toHaveBeenCalledTimes(1);
  });

  test('容器没布局好（宽高为 0，典型是 display:none 的后台面板）→ 不报尺寸', () => {
    const fit = fakeFit();
    expect(measureTerminalSize(el(0, 0), { cols: 100, rows: 30 }, fit)).toBeNull();
    // 连 fit 都不该调：对一个没布局的容器 fit，算出来的就是那个假尺寸
    expect(fit.fit).not.toHaveBeenCalled();
  });

  test('算出荒唐的小尺寸一律丢弃 —— 10x6 进了 tmux 会把窗口永久压成 10 列', () => {
    expect(measureTerminalSize(el(800, 600), { cols: 10, rows: 6 }, fakeFit())).toBeNull();
    expect(measureTerminalSize(el(800, 600), { cols: 100, rows: 2 }, fakeFit())).toBeNull();
  });

  test('下限取在边界上是放行的（判据是 >=，与 relay 的 sanitizeSize 同口径）', () => {
    const size = measureTerminalSize(el(800, 600), { cols: MIN_COLS, rows: MIN_ROWS }, fakeFit());
    expect(size).toEqual({ cols: MIN_COLS, rows: MIN_ROWS });
  });

  test('fit 抛异常（容器尚未布局）不往外炸，继续按当前 cols/rows 判定', () => {
    const fit = { fit: () => { throw new Error('not laid out'); } };
    expect(measureTerminalSize(el(800, 600), { cols: 80, rows: 24 }, fit)).toEqual({ cols: 80, rows: 24 });
  });

  test('终端还没建好 → null', () => {
    expect(measureTerminalSize(el(800, 600), null, fakeFit())).toBeNull();
    expect(measureTerminalSize(null, { cols: 80, rows: 24 }, fakeFit())).toBeNull();
  });
});

describe('createPtyWriteBatcher', () => {
  let rafQueue;
  let origRaf;
  let origCancel;

  beforeEach(() => {
    // 用可控的 rAF 才能断言「同一帧内合并成一次 write」；回调本身仍是被测代码
    rafQueue = new Map();
    let id = 0;
    origRaf = globalThis.requestAnimationFrame;
    origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) => { rafQueue.set(++id, cb); return id; };
    globalThis.cancelAnimationFrame = (i) => { rafQueue.delete(i); };
  });
  afterEach(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
  });

  const runFrame = () => { const cbs = Array.from(rafQueue.values()); rafQueue.clear(); cbs.forEach(cb => cb()); };
  const fakeTerm = () => ({ writes: [], write(d) { this.writes.push(d); } });

  test('同一帧的多条消息合成一次 write（每条各写一次会让手机花屏）', () => {
    const term = fakeTerm();
    const w = createPtyWriteBatcher(() => term);
    w.push(new Uint8Array([1, 2]));
    w.push(new Uint8Array([3]));
    w.push(new Uint8Array([4, 5]));
    expect(term.writes).toHaveLength(0);       // 还没到帧边界，一个字节都不写
    runFrame();
    expect(term.writes).toHaveLength(1);
    expect(Array.from(term.writes[0])).toEqual([1, 2, 3, 4, 5]);
  });

  test('只排一个 rAF，不是每条消息排一个', () => {
    const w = createPtyWriteBatcher(() => fakeTerm());
    w.push(new Uint8Array([1]));
    w.push(new Uint8Array([2]));
    expect(rafQueue.size).toBe(1);
    w.dispose();   // 摘掉它挂在 document 上的可见性监听，免得影响后面的用例
  });

  test('下一帧继续合批，缓冲已清空不会重复写', () => {
    const term = fakeTerm();
    const w = createPtyWriteBatcher(() => term);
    w.push(new Uint8Array([1]));
    runFrame();
    w.push(new Uint8Array([2]));
    runFrame();
    expect(term.writes.map(b => Array.from(b))).toEqual([[1], [2]]);
  });

  test('dispose 把残留数据写完 —— 否则最后一帧的输出会丢', () => {
    const term = fakeTerm();
    const w = createPtyWriteBatcher(() => term);
    w.push(new Uint8Array([9]));
    w.dispose();
    expect(term.writes.map(b => Array.from(b))).toEqual([[9]]);
    expect(rafQueue.size).toBe(0);             // 排队的 rAF 也要取消，否则组件卸载后还回调
  });

  test('终端还没建好时不写，数据留着等下一次', () => {
    let term = null;
    const w = createPtyWriteBatcher(() => term);
    w.push(new Uint8Array([7]));
    runFrame();                                 // 这一帧终端还是 null
    term = fakeTerm();
    w.flush();
    expect(term.writes.map(b => Array.from(b))).toEqual([[7]]);
  });
});

// 后台标签页：rAF 不跑。旧实现在隐藏期间把数据全堆在缓冲里（实测每次 cat 堆约 150KB 不释放）。
// 这里用 jsdom 的真 document（改写 visibilityState + 派发真的 visibilitychange 事件），定时器注入可控时钟。
describe('createPtyWriteBatcher 页面隐藏时', () => {
  let rafQueue;
  let origRaf;
  let origCancel;
  let visibility;
  let timers;
  let tid;
  const deps = () => ({
    setTimer: (fn, ms) => { timers.set(++tid, { fn, ms }); return tid; },
    clearTimer: (id) => { timers.delete(id); },
  });
  const runTimers = () => { const t = Array.from(timers.values()); timers.clear(); t.forEach(x => x.fn()); };
  const runFrame = () => { const cbs = Array.from(rafQueue.values()); rafQueue.clear(); cbs.forEach(cb => cb()); };
  const setVisibility = (v) => { visibility = v; document.dispatchEvent(new Event('visibilitychange')); };
  const fakeTerm = () => ({ writes: [], write(d) { this.writes.push(Array.from(d)); } });

  beforeEach(() => {
    rafQueue = new Map();
    let id = 0;
    origRaf = globalThis.requestAnimationFrame;
    origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = (cb) => { rafQueue.set(++id, cb); return id; };
    globalThis.cancelAnimationFrame = (i) => { rafQueue.delete(i); };
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    timers = new Map();
    tid = 0;
  });
  afterEach(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancel;
    delete document.visibilityState;   // 去掉实例上的覆盖，回到 jsdom 原型上的实现
  });

  test('隐藏时不排 rAF（它不会跑），改用定时器合批写入，缓冲不会一直涨', () => {
    visibility = 'hidden';
    const term = fakeTerm();
    const w = createPtyWriteBatcher(() => term, deps());
    w.push(new Uint8Array([1]));
    w.push(new Uint8Array([2]));
    expect(rafQueue.size).toBe(0);
    expect(timers.size).toBe(1);
    runTimers();
    expect(term.writes).toEqual([[1, 2]]);
    w.push(new Uint8Array([3]));
    runTimers();
    expect(term.writes).toEqual([[1, 2], [3]]);
    w.dispose();
  });

  test('已排了 rAF 的一批，页面切到后台：换成定时器，不会卡在永远不跑的 rAF 上', () => {
    const term = fakeTerm();
    const w = createPtyWriteBatcher(() => term, deps());
    w.push(new Uint8Array([1]));
    expect(rafQueue.size).toBe(1);
    setVisibility('hidden');
    expect(rafQueue.size).toBe(0);
    expect(timers.size).toBe(1);
    w.push(new Uint8Array([2]));
    expect(timers.size).toBe(1);               // 同一批只排一个定时器
    runTimers();
    expect(term.writes).toEqual([[1, 2]]);
    w.dispose();
  });

  test('隐藏的终端页签继续解析模式和输出，切回立即交付排队字节', async () => {
    const term = new Terminal();
    const writer = createPtyWriteBatcher(() => term, deps());
    const bytes = new TextEncoder();
    const drain = () => new Promise(resolve => term.write('', resolve));
    try {
      writer.push(bytes.encode('A'));
      writer.setPanelVisible(false);
      writer.push(bytes.encode('\x1b[?2004hB'));
      expect(rafQueue.size).toBe(0);
      expect(timers.size).toBe(1);
      runTimers();
      await drain();
      expect(term.modes.bracketedPasteMode).toBe(true);
      expect(term.buffer.active.getLine(0).translateToString(true)).toBe('AB');
      writer.push(bytes.encode('C'));
      writer.setPanelVisible(true);
      expect(timers.size).toBe(0);
      await drain();
      expect(term.buffer.active.getLine(0).translateToString(true)).toBe('ABC');
    } finally {
      writer.dispose();
      term.dispose();
    }
  });

  test('切回前台：排队中的定时器换回 rAF，之后照旧按帧合批', () => {
    visibility = 'hidden';
    const term = fakeTerm();
    const w = createPtyWriteBatcher(() => term, deps());
    w.push(new Uint8Array([1]));
    setVisibility('visible');
    expect(timers.size).toBe(0);
    expect(rafQueue.size).toBe(1);
    w.push(new Uint8Array([2]));
    runFrame();
    expect(term.writes).toEqual([[1, 2]]);
    w.push(new Uint8Array([3]));
    expect(rafQueue.size).toBe(1);
    expect(timers.size).toBe(0);
    runFrame();
    expect(term.writes).toEqual([[1, 2], [3]]);
    w.dispose();
  });

  test('dispose 后不再响应可见性变化（监听已摘掉）', () => {
    const term = fakeTerm();
    const w = createPtyWriteBatcher(() => term, deps());
    w.push(new Uint8Array([1]));
    w.dispose();
    expect(term.writes).toEqual([[1]]);
    setVisibility('hidden');
    setVisibility('visible');
    expect(rafQueue.size).toBe(0);
    expect(timers.size).toBe(0);
  });
});

// 网页字体晚到 → 终端比例不对（2026-10-10）。
//
// 浏览器里实测的事实（Chrome + xterm 6.0.0，14px）：
//  · 回退字体 monospace 的格子 8.404x16，JetBrains Mono 的格子 8.397x18；
//  · xterm 只在 open() / dpr 变化 / cols·rows 真变时量格子，字体晚到不会重量 ——
//    50 行的网格留在只放得下 44 行的面板里，底部被切掉；
//  · fontFamily **同值赋值不触发重量**，值真的变了才触发，且赋值后同步可读到新格子；
//  · document.fonts.check('14px "JetBrains Mono"') 在字体的 CSS 还没到时返回 **true**
//    （规范：匹配不到 @font-face 的字体名算系统字体），所以它不能当判据。
// 下面断言的就是这几条事实对应的接线。
describe('remeasureCharSize', () => {
  const fakeTerm = (fontFamily) => ({ options: { fontFamily, fontSize: 14 } });

  test('改掉 fontFamily 的值（同值赋值 xterm 不会重量，这是唯一的公共入口）', () => {
    const term = fakeTerm('"JetBrains Mono", monospace');
    remeasureCharSize(term);
    expect(term.options.fontFamily).not.toBe('"JetBrains Mono", monospace');
  });

  test('改的只是「值」：原字体栈仍在最前面，实际选中的字体不变', () => {
    const term = fakeTerm('"JetBrains Mono", monospace');
    remeasureCharSize(term);
    expect(term.options.fontFamily.startsWith('"JetBrains Mono", monospace')).toBe(true);
    // 追加的必须是带引号的字体名，否则 ctx.font 这个简写整条解析失败，xterm 会量成默认字体
    expect(term.options.fontFamily.slice('"JetBrains Mono", monospace'.length)).toMatch(/^,\s*"[^"]+"$/);
  });

  test('来回切：第二次调用把哨兵摘掉，值照样是变的（重量可以反复触发）', () => {
    const term = fakeTerm('"JetBrains Mono", monospace');
    remeasureCharSize(term);
    const once = term.options.fontFamily;
    remeasureCharSize(term);
    expect(term.options.fontFamily).toBe('"JetBrains Mono", monospace');
    expect(term.options.fontFamily).not.toBe(once);
  });

  test('终端还没建好 / 没有 fontFamily 时不抛', () => {
    expect(() => remeasureCharSize(null)).not.toThrow();
    expect(() => remeasureCharSize({ options: {} })).not.toThrow();
  });
});

describe('installWebFontRefit', () => {
  /** 真 EventTarget 当 FontFaceSet：被测代码只用到 loadingdone 这一个事件。 */
  const fakeFonts = () => {
    const fonts = new EventTarget();
    fonts.done = () => fonts.dispatchEvent(new Event('loadingdone'));
    return fonts;
  };
  const fakeTerm = () => ({ options: { fontFamily: '"JetBrains Mono", monospace', fontSize: 14 } });

  test('字体加载完成 → 先重量，再回调（顺序反了的话调用方 fit 到的还是旧格子）', () => {
    const term = fakeTerm();
    const fonts = fakeFonts();
    const seen = [];
    installWebFontRefit(term, () => seen.push(term.options.fontFamily), { fonts });
    fonts.done();
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe('"JetBrains Mono", monospace');   // 回调里已经能读到新格子了
  });

  test('装上但字体没动静 → 一次都不回调（不能无故去 resize PTY）', () => {
    let calls = 0;
    installWebFontRefit(fakeTerm(), () => { calls++; }, { fonts: fakeFonts() });
    expect(calls).toBe(0);
  });

  test('字体分批到达（正文字体、等宽字体各一批）→ 每批都重量一次', () => {
    const fonts = fakeFonts();
    let calls = 0;
    installWebFontRefit(fakeTerm(), () => { calls++; }, { fonts });
    fonts.done();
    fonts.done();
    expect(calls).toBe(2);
  });

  test('卸载后不再回调 —— 面板关掉了还去 resize 别人的 tmux 窗口是真事故', () => {
    const fonts = fakeFonts();
    let calls = 0;
    const dispose = installWebFontRefit(fakeTerm(), () => { calls++; }, { fonts });
    dispose();
    fonts.done();
    expect(calls).toBe(0);
  });

  test('宿主没有 FontFaceSet（jsdom、老 Safari）→ 装不上也不抛，返回能调的卸载函数', () => {
    expect(() => installWebFontRefit(fakeTerm(), () => {}, { fonts: undefined })()).not.toThrow();
  });
});
