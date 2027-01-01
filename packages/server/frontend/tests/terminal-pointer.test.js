// 终端「能选中 / 能点链接」的回归测试 —— 基本特性，必须常测。
//
// 这些用例在真 jsdom 里挂载真 xterm、派发真 MouseEvent，验的是**事件接线**：
// 该放行给 xterm 的事件有没有被我们吞掉、补交给 xterm 的事件是不是它认的形状。
// 08-25 的回归（选不中 + 点不了链接）纯函数单测全绿却没测出来，就是因为
// 算法全对、接线错了 —— 所以这一层测试不可省。
//
// 不在这里断言像素级选区结果：jsdom 没有真实布局，xterm 的坐标换算不可用，
// 那也本就是 xterm 自己的测试职责。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import {
  stubTerminalLayout, enableMouseReporting, fireMouse, write, CELL_WIDTH, CELL_HEIGHT,
} from './setup-jsdom.js';
import {
  attachTerminalPointer, detectForceSelectionModifier, withForcedSelection,
} from '../src/terminal-pointer.js';
import { selectionText } from '../src/terminal-command-copy.js';
import { useTerminalDocuments } from '../src/terminal-show-links';
import { LatestDocs } from '../src/docs/latest-docs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let term, container, restoreLayout, attached, sent, copied, opened;
/** xterm 自己报的（term.onData、onBinary） */
let reports;
let linkProviders = [];

/** 程序要鼠标上报时写的：跟着每一次挪动报，用 SGR 编码。Claude Code 就是这样 */
const FOLLOWS = '\x1b[?1003h\x1b[?1006h';

/** 页面给终端的那一份真的「打开网址、文件」。是不是文件问 probeShow：开发机在网络那一头 */
function terminalDocuments(probeShow) {
  const docs = { features: ['show/1'], machines: [{ machineId: 'workbox', capabilities: ['show/1'] }], client: { probeShow: (_session, target) => probeShow(target), request: async () => ({}) } };
  let documents;
  const Reader = () => { documents = useTerminalDocuments({ machineId: 'workbox', sessionId: 's-1' }, () => {}); return null; };
  act(() => createRoot(document.createElement('div')).render(createElement(LatestDocs.Provider, { value: () => docs }, createElement(Reader))));
  return documents;
}
const onOpenFile = (event) => opened.push(event.detail.target);

async function setup({ mouseReporting = true, text = 'hello world https://example.com tail', cols = 80, probeShow = async () => null, menu = false } = {}) {
  container = document.createElement('div');
  document.body.appendChild(container);
  linkProviders = [];
  const origRegister = Terminal.prototype.registerLinkProvider;
  vi.spyOn(Terminal.prototype, 'registerLinkProvider').mockImplementation(function (provider) {
    linkProviders.push(provider);
    return origRegister.call(this, provider);
  });
  term = new Terminal({ cols, rows: 24, macOptionClickForcesSelection: true, rightClickSelectsWord: menu });
  term.open(container);
  restoreLayout = stubTerminalLayout(term, { cols });
  const cs = term._core?._charSizeService;
  if (cs) { cs.width = CELL_WIDTH; cs.height = CELL_HEIGHT; }
  await write(term, text);
  if (mouseReporting === true) await enableMouseReporting(term);
  else if (mouseReporting) await write(term, mouseReporting);
  reports = [];
  term.onData((data) => reports.push(data));
  term.onBinary((data) => reports.push(data));

  sent = [];
  copied = [];
  opened = [];
  attached = attachTerminalPointer(term, container, {
    sendInput: (t) => sent.push(t),
    onCopy: (t) => copied.push(t),
    readSelection: () => selectionText(term, 'claude'),
    documents: terminalDocuments(probeShow),
    menu,
  });
  return { term, container };
}

/** xterm 内部真正接收 mousedown 的元素（.xterm 根节点），选区服务就挂在它上面。 */
function screenEl() {
  return container.querySelector('.xterm-screen') || term.element;
}

beforeEach(() => {
  sent = []; copied = []; opened = []; linkProviders = [];
  vi.spyOn(window, 'open').mockImplementation((uri) => { opened.push(uri); return null; });
  window.addEventListener('hare-open-show', onOpenFile);
});

afterEach(() => {
  // 上报模式下 xterm 会在 mousedown 时把临时 mouseup 监听挂到 document，收到 mouseup 才自行摘除，
  // 且这个监听**不随 term.dispose() 移除**。所以这里：
  //  ① 补一次 mouseup，让 xterm 摘掉本用例留下的监听；
  //  ② 故意不 dispose 终端 —— 已销毁的终端再收到 mouseup 会读到空的 renderService 而抛异常，
  //     污染后续用例（vitest 会判为 unhandled error）。留着它反而更接近线上（页面里终端长期存活），
  //     测试进程结束即回收。
  try { attached?.dispose(); } catch {}
  try { if (term) fireMouse(document, 'mouseup', { x: 0, y: 0 }); } catch {}
  try { restoreLayout?.(); } catch {}
  container?.remove();
  window.removeEventListener('hare-open-show', onOpenFile);
  term = container = restoreLayout = attached = null;
  vi.restoreAllMocks();
});

describe('前提：应用 鼠标上报会关掉 xterm 自己的选区服务', () => {
  it('这是所有「选不中」问题的根因，也是 xterm 私有 API 的契约锚点', async () => {
    await setup({ mouseReporting: false });
    expect(term._core._selectionService._enabled).toBe(true);

    await enableMouseReporting(term);
    expect(term._core.mouseStateService.areMouseEventsActive).toBe(true);
    // 上报一开，xterm 主动 disable 选区服务：此后只有「强制选中」事件才被受理
    expect(term._core._selectionService._enabled).toBe(false);
  });

  it('xterm 的强制选中修饰键语义未变（升级 xterm 时这条会先红）', async () => {
    await setup();
    const modifier = detectForceSelectionModifier(term._core._selectionService);
    // mac → Option(alt)，其他平台 → Shift；不该是 null，否则拖选补交必然失效
    expect(['alt', 'shift']).toContain(modifier);

    const ss = term._core._selectionService;
    if (modifier === 'alt') {
      expect(ss.shouldForceSelection({ altKey: true })).toBe(true);
      expect(ss.shouldForceSelection({ altKey: false, shiftKey: false })).toBe(false);
    } else {
      expect(ss.shouldForceSelection({ shiftKey: true })).toBe(true);
      expect(ss.shouldForceSelection({ altKey: false, shiftKey: false })).toBe(false);
    }
  });
});

describe('基本特性：能选中', () => {
  it('修饰键 + 左键必须原样放行给 xterm（不得被拦截）', async () => {
    await setup();
    const modifier = detectForceSelectionModifier(term._core._selectionService);
    const spy = vi.spyOn(term._core._selectionService, 'handleMouseDown');

    const ev = fireMouse(screenEl(), 'mousedown', {
      x: 2 * CELL_WIDTH, y: 0,
      altKey: modifier === 'alt',
      shiftKey: modifier === 'shift',
    });

    // 事件必须活着到达 xterm 的选区服务：这正是上一版被 stopPropagation 吞掉的那条路
    expect(spy).toHaveBeenCalledTimes(1);
    expect(term._core._selectionService.shouldForceSelection(spy.mock.calls[0][0])).toBe(true);
    // 放行意味着我们不碰它，更不该合成 SGR 序列发给 应用。
    // 注意：不能用 defaultPrevented 判断「有没有被我们拦」—— xterm 自己的 mousedown
    // handler 第一句就是 preventDefault()，放行后它必然为 true。
    // 「事件真的到达 xterm」的唯一可靠证据就是 handleMouseDown 被调用。
    expect(sent).toEqual([]);
    void ev;
    // 接着拖：它已经在选了，不再补交一次（选区服务会多开一个关不掉的定时器）
    fireMouse(document, 'mousemove', { x: 20 * CELL_WIDTH, y: 0 });
    expect(spy).toHaveBeenCalledTimes(1);

    fireMouse(document, 'mouseup', { x: 2 * CELL_WIDTH, y: 0 });
  });

  it('裸左键拖选补交给 xterm 的事件必须带强制选中修饰键，否则是空操作', async () => {
    await setup();
    const ss = term._core._selectionService;
    const spy = vi.spyOn(ss, 'handleMouseDown');

    fireMouse(screenEl(), 'mousedown', { x: 0, y: 0 });
    spy.mockClear();   // 按下那一下 xterm 自己先看过，没受理
    fireMouse(document, 'mousemove', { x: 20 * CELL_WIDTH, y: 0 });

    expect(spy).toHaveBeenCalledTimes(1);
    const forwarded = spy.mock.calls[0][0];
    // 关键断言：上报模式下选区服务已 disable，只有 shouldForceSelection 为真的事件才被受理。
    // 上一版补交的是裸事件 → handleMouseDown 内部直接 return → 拖选从未生效过。
    expect(ss.shouldForceSelection(forwarded)).toBe(true);
    // 代理不能破坏事件本体
    expect(forwarded.clientX).toBe(0);
    expect(forwarded.type).toBe('mousedown');
    expect(() => forwarded.preventDefault()).not.toThrow();

    fireMouse(document, 'mouseup', { x: 20 * CELL_WIDTH, y: 0 });
  });

  it('拖选松手即复制（copy-on-select）', async () => {
    await setup();

    fireMouse(screenEl(), 'mousedown', { x: 0, y: 0 });
    for (const col of [5, 11]) fireMouse(document, 'mousemove', { x: col * CELL_WIDTH, y: 0 });
    fireMouse(document, 'mouseup', { x: 11 * CELL_WIDTH, y: 0 });

    expect(copied).toEqual(['hello world']);
    // 拖选不是点击，不该给 应用 发点击 序列
    expect(sent).toEqual([]);
  });

  it('没开鼠标上报时完全不插手，xterm 原生选中照常', async () => {
    await setup({ mouseReporting: false });
    const spy = vi.spyOn(term._core._selectionService, 'handleMouseDown');
    fireMouse(screenEl(), 'mousedown', { x: 0, y: 0 });

    expect(spy).toHaveBeenCalledTimes(1);   // 走的是 xterm 自己绑的 listener
    expect(sent).toEqual([]);

    fireMouse(document, 'mouseup', { x: 0, y: 0 });
  });
});

describe('withForcedSelection 代理', () => {
  it('只改修饰键，其余一切透传', async () => {
    await setup();
    const ev = new window.MouseEvent('mousedown', { clientX: 42, clientY: 7, button: 0 });
    const alt = withForcedSelection(ev, 'alt');
    expect(alt.altKey).toBe(true);
    expect(alt.clientX).toBe(42);
    expect(alt.button).toBe(0);

    const shift = withForcedSelection(ev, 'shift');
    expect(shift.shiftKey).toBe(true);
    expect(shift.clientY).toBe(7);

    // 探测不到修饰键时原样返回，不该塞一个坏代理进 xterm
    expect(withForcedSelection(ev, null)).toBe(ev);
  });
});

describe('基本特性：能点链接', () => {
  it('注册了 link provider（不装它终端里的 URL 根本不是链接）', async () => {
    await setup();
    expect(linkProviders.length).toBeGreaterThan(0);
  });

  it('终端里的 URL 被识别成链接', async () => {
    await setup();
    const link = await findFirstLink();
    expect(link?.text).toBe('https://example.com');
  });

  it('指针停在链接上时 mousedown 必须放行，否则 Linkifier 记不到 mouseDownLink', async () => {
    await setup();
    const ss = term._core._selectionService;
    const spy = vi.spyOn(ss, 'handleMouseDown');

    // 走注册进去的 hover 回调，与线上运行时是同一个函数
    const link = await findFirstLink();
    link.hover(new window.MouseEvent('mousemove'), link.text, link.range);

    fireMouse(screenEl(), 'mousedown', { x: 12 * CELL_WIDTH, y: 0 });

    // 放行 = 不发 SGR 点击，且事件能继续到 xterm（Linkifier 与选区服务都在其上）
    expect(sent).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);

    fireMouse(document, 'mouseup', { x: 12 * CELL_WIDTH, y: 0 });
  });

  it('离开链接后恢复常规判定（点击照旧点击）', async () => {
    await setup();
    const link = await findFirstLink();
    link.hover(new window.MouseEvent('mousemove'), link.text, link.range);
    link.leave(new window.MouseEvent('mousemove'), link.text);

    fireMouse(screenEl(), 'mousedown', { x: 3 * CELL_WIDTH, y: 0 });
    fireMouse(document, 'mouseup', { x: 3 * CELL_WIDTH, y: 0 });

    expect(sent).toHaveLength(1);
  });

  it('链接激活时打开它，而不是把点击当成点击', async () => {
    await setup();
    const link = await findFirstLink();
    link.activate(new window.MouseEvent('click'), link.text);
    expect(opened).toEqual(['https://example.com']);
    expect(sent).toEqual([]);
  });
});

describe('基本特性：点击仍能点击（不能为了选中把它修没）', () => {
  it('裸左键点击（无位移）合成 SGR 左键发给 应用', async () => {
    await setup();
    fireMouse(screenEl(), 'mousedown', { x: 3 * CELL_WIDTH, y: 2 * CELL_HEIGHT });
    fireMouse(document, 'mouseup', { x: 3 * CELL_WIDTH, y: 2 * CELL_HEIGHT });

    expect(sent).toHaveLength(1);
    // SGR 左键按下+释放，1-based 单元格坐标（ESC 是这段协议的一部分，故豁免 no-control-regex）
    // eslint-disable-next-line no-control-regex
    expect(sent[0]).toMatch(/^\x1b\[<0;\d+;\d+M\x1b\[<0;\d+;\d+m$/);
    expect(copied).toEqual([]);
  });

  it('右键不参与这套判定', async () => {
    await setup();
    fireMouse(screenEl(), 'mousedown', { x: 0, y: 0, button: 2 });
    fireMouse(document, 'mouseup', { x: 0, y: 0, button: 2 });
    expect(sent).toEqual([]);
    expect(copied).toEqual([]);
  });
});

describe('基本特性：能打中文（焦点必须在 mousedown 当下就给）', () => {
  // 拦截分支里的 stopPropagation 会把 xterm 自己那条 `ev.preventDefault(); this.focus();`
  // 一起掐掉。mousedown 被 preventDefault 后浏览器不会再自行转移焦点，若拖到 mouseup 才 focus，
  // 中间这段没有文本插入点，系统输入法上下文建立不起来 ——
  // 现象就是「点完终端打拼音不跳输入法、也切不了中英文」。
  it('mousedown 当下 helper textarea 就已聚焦，不能等到 mouseup', async () => {
    await setup();
    const ta = container.querySelector('.xterm-helper-textarea');
    ta.blur();
    expect(document.activeElement).not.toBe(ta);

    fireMouse(screenEl(), 'mousedown', { x: 3 * CELL_WIDTH, y: 2 * CELL_HEIGHT });

    // 关键：此刻还没有 mouseup
    expect(document.activeElement).toBe(ta);

    fireMouse(document, 'mouseup', { x: 3 * CELL_WIDTH, y: 2 * CELL_HEIGHT });
  });

  it('修饰键选中这条放行路径同样能聚焦（走的是 xterm 原生 focus）', async () => {
    await setup();
    const ta = container.querySelector('.xterm-helper-textarea');
    ta.blur();

    fireMouse(screenEl(), 'mousedown', { x: 2 * CELL_WIDTH, y: CELL_HEIGHT, altKey: true, shiftKey: true });

    expect(document.activeElement).toBe(ta);
    fireMouse(document, 'mouseup', { x: 2 * CELL_WIDTH, y: CELL_HEIGHT, altKey: true, shiftKey: true });
  });
});

describe('dispose 后不再有残留监听', () => {
  it('卸载后拖选与点击都不再产生副作用', async () => {
    await setup();
    attached.dispose();
    attached = null;
    fireMouse(screenEl(), 'mousedown', { x: 0, y: 0 });
    fireMouse(document, 'mouseup', { x: 0, y: 0 });
    expect(sent).toEqual([]);
    expect(copied).toEqual([]);
  });
});

// ── 测试辅助 ──

describe('网址点击与复制', () => {
  /** 第 col 列、第 row 行（从 1 起）中间的坐标。 */
  const at = (col, row) => ({ x: (col - 0.5) * CELL_WIDTH, y: (row - 0.5) * CELL_HEIGHT });
  const click = (col, row) => {
    fireMouse(screenEl(), 'mousemove', at(col, row));
    fireMouse(screenEl(), 'mousedown', at(col, row));
    fireMouse(screenEl(), 'mouseup', at(col, row));
  };
  const OSC = '\x1b]8;;https://example.com/report?id=7\x1b\\报告\x1b]8;;\x1b\\';

  it.each([true, false])('程序自带的超链接一点就开，不弹确认框（鼠标上报 %s）', async (mouseReporting) => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await setup({ mouseReporting, text: `见 ${OSC} 。` });
    click(5, 1);
    expect(opened).toEqual(['https://example.com/report?id=7']);
    expect(term.element.title).toBe('https://example.com/report?id=7');
    expect(confirm).not.toHaveBeenCalled();
    expect(sent.filter((t) => t.includes('<0;'))).toEqual([]);
  });

  it('内容滚到静止的鼠标下面、xterm 还没认出链接时，点下去照样打开', async () => {
    await setup({ text: `x ${OSC}` });
    for (const detail of [1, 2]) {   // 双击也只开一次
      fireMouse(screenEl(), 'mousedown', { ...at(4, 1), detail });
      fireMouse(document, 'mouseup', { ...at(4, 1), detail });
    }
    expect(opened).toEqual(['https://example.com/report?id=7']);
    expect(sent).toEqual([]);
  });

  it('在网址上拖着选字，不会顺带把它打开', async () => {
    await setup({ mouseReporting: false });
    fireMouse(screenEl(), 'mousemove', at(14, 1));
    fireMouse(screenEl(), 'mousedown', at(14, 1));
    fireMouse(screenEl(), 'mousemove', at(22, 1));
    fireMouse(screenEl(), 'mouseup', at(22, 1));
    expect(opened).toEqual([]);
  });

  it('⌘C / 右键复制拿到的也是还原过的多行代码', async () => {
    await setup({ text: '  cd /srv/app\r\n  npm ci' });
    term.select(2, 0, 80 + 6);
    const data = {};
    const event = new window.Event('copy', { bubbles: true, cancelable: true });
    event.clipboardData = { setData: (type, text) => { data[type] = text; } };
    term.textarea.dispatchEvent(event);
    expect(data).toEqual({ 'text/plain': 'cd /srv/app\nnpm ci' });
    expect(event.defaultPrevented).toBe(true);
  });
});

/**
 * 通过公开 API registerLinkProvider 捕获注册进去的 provider，
 * 不去摸 Linkifier 的私有字段（那会随 xterm 版本漂移）。
 */
function findFirstLink() {
  const provider = linkProviders[0];   // 网址的；第二个是文件的
  if (!provider) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    // 第 1 行就是我们写进去的那行文本（provideLinks 的行号是 1-based）
    provider.provideLinks(1, (links) => resolve(links && links[0]));
  });
}

describe('左键归我们报，xterm 自己一次都不报', () => {
  /** 第 col 列、第 row 行（从 1 起）中间 */
  const at = (col, row = 1) => ({ x: (col - 0.5) * CELL_WIDTH, y: (row - 0.5) * CELL_HEIGHT });
  /** 没按着键挪过去 */
  const hover = (col, row) => fireMouse(screenEl(), 'mousemove', { ...at(col, row), buttons: 0 });
  const press = (col, row, more) => fireMouse(screenEl(), 'mousedown', { ...at(col, row), ...more });
  const release = (col, row, more) => fireMouse(screenEl(), 'mouseup', { ...at(col, row), ...more });
  const click = (col, row, more) => { press(col, row, more); release(col, row, more); };
  const drag = (from, to) => {
    hover(from);
    press(from);
    for (const col of [Math.round((from + to) / 2), to]) fireMouse(screenEl(), 'mousemove', at(col));
    release(to);
  };
  const LINK = 14, PLAIN = 3;   // hello world https://example.com tail

  it('跟着每次挪动报的程序：挪动照报；点一下报一次；在链接上点、拖都不报', async () => {
    await setup({ mouseReporting: FOLLOWS });
    hover(PLAIN);
    expect(reports).toEqual(['\x1b[<35;3;1M']);
    reports.length = 0;
    click(PLAIN);
    expect([sent, reports]).toEqual([['\x1b[<0;3;1M\x1b[<0;3;1m'], []]);
    hover(LINK);
    reports.length = sent.length = 0;
    click(LINK);
    expect([opened, sent, reports]).toEqual([['https://example.com'], [], []]);
    drag(LINK, LINK + 8);
    expect([opened.length, sent, reports.filter((data) => !data.startsWith('\x1b[<35;'))]).toEqual([1, [], []]);
  });

  it('从链接上开始拖也选得中、复制得到；拖出去又拖回来，不算点它', async () => {
    await setup({ mouseReporting: FOLLOWS });
    drag(LINK, LINK + 8);
    expect([copied, opened]).toEqual([['ttps://e'], []]);
    hover(LINK);
    press(LINK);
    for (const col of [LINK + 8, LINK]) fireMouse(screenEl(), 'mousemove', at(col));
    release(LINK);
    expect([opened, sent]).toEqual([[], []]);
  });

  it('选中之后鼠标接着挪、按右键，选区都还在；再点一下才没有，那一下也报给程序', async () => {
    await setup({ mouseReporting: FOLLOWS });
    drag(1, 6);
    expect(copied).toEqual(['hello']);
    reports.length = 0;
    for (const col of [9, 30, 50]) hover(col, 4);
    press(3, 1, { button: 2 });
    release(3, 1, { button: 2 });
    expect([term.getSelection(), reports]).toEqual(['hello', []]);
    click(40, 6);
    expect([term.hasSelection(), sent, copied]).toEqual([false, ['\x1b[<0;40;6M\x1b[<0;40;6m'], ['hello']]);
    hover(41, 6);
    press(41, 6, { button: 2 });
    expect(reports).toEqual(['\x1b[<35;41;6M', '\x1b[<2;41;6M']);   // 没选着字：都照报
  });

  it.each([['程序收鼠标', FOLLOWS], ['程序不收鼠标', false]])('页面忙的时候，一路的挪动并成一下送来：也选得中（%s）', async (_name, mouseReporting) => {
    await setup({ mouseReporting });
    press(1);
    fireMouse(screenEl(), 'mousemove', at(6));
    release(6);
    expect([term.getSelection(), copied, sent]).toEqual(['hello', ['hello'], []]);
  });

  describe.each(['程序收鼠标', '程序不收鼠标'])('右键打开 Hare 自己的菜单（平板），%s', (name) => {
    const text = 'hello world\r\nsecond line';
    // 菜单在按下时要；Windows 上在松开以后
    const orders = [['mousedown', 'contextmenu', 'mouseup'], ['mousedown', 'mouseup', 'contextmenu']];
    const rightClick = (col, row, order) => {
      for (const type of order) fireMouse(type === 'mouseup' ? document : screenEl(), type, { ...at(col, row), button: 2, buttons: type === 'mousedown' ? 2 : 0 });
    };

    it.each(orders)('选中的是右键那里的词，程序收不到右键（%s、%s、%s）', async (...order) => {
      await setup({ mouseReporting: name === '程序收鼠标' && FOLLOWS, text, menu: true });
      rightClick(8, 1, order);
      expect([term.getSelection(), reports, sent]).toEqual(['world', [], []]);
      drag(1, 6);
      rightClick(3, 1, order);   // 在选着的里面：不变
      expect(term.getSelection()).toBe('hello');
    });

    it.each(orders)('那里没有词，原来选着的还选着，折成几行的也是（%s、%s、%s）', async (...order) => {
      await setup({ mouseReporting: name === '程序收鼠标' && FOLLOWS, text, menu: true });
      rightClick(40, 1, order);
      expect(term.hasSelection()).toBe(false);
      press(7, 1);
      for (const col of [8, 9]) fireMouse(screenEl(), 'mousemove', at(col, 2));
      release(9, 2);
      expect(term.getSelection()).toBe('world\nsecond l');
      rightClick(40, 2, order);   // 第一行后面空着的算在选区里面，第二行的不算
      expect([term.getSelection(), reports, sent]).toEqual(['world\nsecond l', [], []]);
    });
  });

  it('链接只认左键单击：右键、中键、双击的第二下都不打开', async () => {
    await setup({ mouseReporting: false });
    hover(LINK);
    click(LINK, 1, { button: 2 });
    click(LINK, 1, { button: 1 });
    expect(opened).toEqual([]);
    click(LINK);
    click(LINK, 1, { detail: 2 });
    expect(opened).toEqual(['https://example.com']);
  });

  const FILE = 7;   // see plan.md now
  const files = async (target) => (target === 'plan.md' ? '/srv/site/plan.md' : null);
  const answered = () => new Promise((resolve) => setTimeout(resolve));

  it('终端里的文件也是', async () => {
    await setup({ text: 'see plan.md now', probeShow: files });
    hover(FILE);
    await answered();
    click(FILE, 1, { button: 2 });
    click(FILE, 1, { detail: 2 });
    drag(FILE, FILE + 6);
    expect(opened).toEqual([]);
    hover(FILE);
    click(FILE);
    expect([opened, sent, reports.filter((data) => data.includes('<0;'))]).toEqual([['/srv/site/plan.md'], [], []]);
  });

  it('开发机还没答上来就点了：是文件就打开，不是，这一下还是归程序', async () => {
    await setup({ text: 'see plan.md or other.md', probeShow: files });
    click(FILE);
    expect([opened, sent]).toEqual([[], []]);
    await answered();
    expect([opened, sent]).toEqual([['/srv/site/plan.md'], []]);
    click(18);
    await answered();
    expect([opened.length, sent]).toEqual([1, ['\x1b[<0;18;1M\x1b[<0;18;1m']]);
  });

  it('内容滚到了没动过的鼠标下面：文件也一点就开，双击只开一次；按着 ⌘ 是新标签页', async () => {
    await setup({ text: 'see nothing yet', probeShow: files });
    hover(FILE);
    await answered();
    await write(term, '\r\x1b[Ksee plan.md now');
    click(FILE);
    await answered();
    click(FILE, 1, { detail: 2 });
    await answered();
    expect([opened, sent]).toEqual([['/srv/site/plan.md'], []]);
    click(FILE, 1, { metaKey: true });
    await answered();
    expect(opened.slice(1)).toEqual(['/?machine=workbox&session=s-1&document=%2Fsrv%2Fsite%2Fplan.md']);
  });

  it('程序没要 SGR 编码（vim 8 一类）：用它认得的老编码；第 95 列以外老编码写不出来，不报', async () => {
    await setup({ mouseReporting: '\x1b[?1000h', cols: 120 });
    click(3, 2);
    click(95, 2);
    expect(sent).toEqual(['\x1b[M #"\x1b[M##"', '\x1b[M \x7f"\x1b[M#\x7f"']);
    click(96, 2);
    expect(sent).toHaveLength(2);
    // 右键、滚轮由 xterm 自己报，也送得到
    for (const col of [3, 96]) press(col, 2, { button: 2 });
    expect(sent.slice(2)).toEqual(['\x1b[M"#"']);
  });

  it('只收按下的程序（X10）不报松开', async () => {
    await setup({ mouseReporting: '\x1b[?9h\x1b[?1006h' });
    click(3, 2);
    expect(sent).toEqual(['\x1b[<0;3;2M']);
    click(3, 2, { button: 2, ctrlKey: true });   // 右键由 xterm 报，还是按它自己的规矩：这种程序不认 Ctrl
    expect(reports).toEqual(['\x1b[<2;3;2M']);
  });

  it('按像素收的程序：报的是画面里的像素', async () => {
    await setup({ mouseReporting: '\x1b[?1000h\x1b[?1016h' });
    click(3, 2);
    expect(sent).toEqual([`\x1b[<0;${2.5 * CELL_WIDTH};${Math.floor(1.5 * CELL_HEIGHT)}M\x1b[<0;${2.5 * CELL_WIDTH};${Math.floor(1.5 * CELL_HEIGHT)}m`]);
  });

  it('Mac 上按着 Ctrl 点出系统菜单，松开这一下不会送来：之后鼠标挪动不会自己选起字来', async () => {
    await setup({ mouseReporting: FOLLOWS });
    press(1, 1, { ctrlKey: true });
    for (const col of [20, 30]) hover(col);
    release(30);
    expect([term.hasSelection(), copied, sent]).toEqual([false, [], []]);
  });

  it('关掉终端以后不再管它报什么', async () => {
    await setup({ mouseReporting: FOLLOWS });
    attached.dispose();
    attached = null;
    press(3, 1);
    expect(reports).toEqual(['\x1b[<0;3;1M']);
  });
});

describe('程序不收鼠标时，点一下把光标挪到那一格', () => {
  const at = (col, row = 1) => ({ x: (col - 0.5) * CELL_WIDTH, y: (row - 0.5) * CELL_HEIGHT });
  const click = (col, row, more) => {
    fireMouse(screenEl(), 'mousemove', { ...at(col, row), buttons: 0 });
    fireMouse(screenEl(), 'mousedown', { ...at(col, row), ...more });
    fireMouse(screenEl(), 'mouseup', { ...at(col, row), ...more });
  };
  const text = '$ open https://example.com now';   // 光标在第 31 列

  it('光标那一行才挪；点在链接上只打开它，光标不动', async () => {
    await setup({ mouseReporting: false, text });
    click(29);
    expect(sent).toEqual(['\x1b[D\x1b[D']);
    click(29, 3);
    click(12);
    expect([sent.length, opened]).toEqual([1, ['https://example.com']]);
  });

  it('双击选词、Option（Alt）点（xterm 自己会挪）、点一下只为取消选区：都不挪', async () => {
    await setup({ mouseReporting: false, text });
    click(4);
    click(4, 1, { detail: 2 });
    expect([sent.splice(0), copied]).toEqual([['\x1b[D'.repeat(27)], ['open']]);
    click(29);
    expect([term.hasSelection(), sent]).toEqual([false, []]);
    click(29);
    expect(sent.splice(0)).toEqual(['\x1b[D\x1b[D']);
    reports.length = 0;
    click(29, 1, { altKey: true });
    expect([sent, reports]).toEqual([[], ['\x1b[D\x1b[D']]);
  });
});
