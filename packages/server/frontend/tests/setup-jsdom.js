// jsdom 缺几样 xterm 挂载时必用的浏览器 API，这里补最小可用实现。
// 目的只是让 xterm 能在 jsdom 里真实挂载并接收真实 DOM 事件 ——
// 「能选中 / 能点链接」这类基本特性必须在真事件流上验，纯函数单测测不出接线错误。

if (typeof window !== 'undefined') {
  if (!window.matchMedia) {
    window.matchMedia = (query) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return false; },
    });
  }

  // Node ≥ 25 自带 Web Storage：全局上已有一个 localStorage，vitest 的 jsdom 环境看到全局已有这个名字
  // 就不再用 jsdom 的那个盖掉。没给 `--localstorage-file` 时 Node 的这个是空对象（启动时那句
  // `--localstorage-file was provided without a valid path`），getItem / setItem 全是 undefined。
  // Node 22（CI 与线上的下限版本）没有这个全局，拿到的就是 jsdom 的 Storage。
  // 这里统一换回 jsdom 自己的 Storage（vitest 把 JSDOM 实例挂在全局 jsdom 上），两种 Node 下行为一致；
  // 早先补的是手写的 Map 对象，方法长在实例上、不按规范走 Storage 的命名属性语义，
  // 测试在 Node 25 上过、到 Node 22 的 CI 上就挂（2026-11-30 像素小镇那条用例）。
  if (typeof window.localStorage?.getItem !== 'function') {
    Object.defineProperty(window, 'localStorage', { value: globalThis.jsdom.window.localStorage, configurable: true });
  }

  // 界面语言（docs/i18n.md）：测试里默认是「这台设备已经选过简体中文」。
  //   - 存量用例断言的都是中文文案，默认中文它们不用改；
  //   - 已经选过 = 首次选择框不会冒出来挡在登录页 / 主界面上。
  // 只把这个状态放进 i18n 的内存里，存储里不留键：有的用例逐个比对 localStorage 的全部内容。
  // 浏览器语言也设成中文，这样 vi.resetModules() 之后重新加载的 i18n 猜出来的仍是中文。
  // 首次选择、切到英文、跟着账号走这些行为由 tests/i18n-*.test.tsx 自己重新 bootLocale() 来测。
  // （动态 import：这个文件也给 node 环境的用例当 setup，那里没有 window，不能加载 i18n。）
  // 两种语言的词条都先加载好（线上首屏只加载当前语言、切换时再加载另一种，见 src/i18n/catalog.ts）：
  // 用例里切语言是同步生效的。切换时等加载的行为由 tests/i18n-lazy-catalog.test.ts 单独测。
  const { LOCALE_STORAGE_KEY, bootLocale, loadCatalog } = await import('../src/i18n');
  await Promise.all([loadCatalog('zh-CN'), loadCatalog('en')]);
  Object.defineProperty(window.navigator, 'languages', { value: ['zh-CN', 'zh'], configurable: true });
  window.localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
  bootLocale();
  window.localStorage.removeItem(LOCALE_STORAGE_KEY);

  // 线上列表画完后就预取好底部面板和右键菜单；用例里点开它们是同步断言的，先拉好
  const { loadContextMenu, loadFolderLaunch, loadMachineLoad, loadMobileSheet, loadNewSession, preloadChunk } = await import('../src/lazy-chunk');
  const { loadListSheet } = await import('../src/mobile/list-sheet-chunk');
  await Promise.all([loadContextMenu, loadFolderLaunch, loadMachineLoad, loadMobileSheet, loadNewSession, loadListSheet].map(preloadChunk));

  // jsdom 没有声音。这里像一个还没放行的浏览器：resume() 一直等着。真的响不响由 tests/sound-browser.test.mts 在 Chrome 里测
  window.AudioContext ??= class { resume() { return new Promise(() => {}); } };

  // jsdom 没有顶层；平板上顶栏的菜单放在那里（MobileSheet.jsx）
  window.HTMLElement.prototype.showPopover ??= () => {};

  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }

  if (!window.IntersectionObserver) {
    window.IntersectionObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() { return []; }
    };
  }

  // xterm 用 canvas 量字符宽高（CharSizeService）。jsdom 不实现 getContext，
  // 这里给一个只够测量用的假 2d context：每个字符按固定 8px 宽算。
  const CHAR_W = 8;
  const CHAR_H = 17;
  if (typeof HTMLCanvasElement !== 'undefined') {
    HTMLCanvasElement.prototype.getContext = function getContext(type) {
      if (type !== '2d') return null;
      return {
        canvas: this,
        font: '',
        textBaseline: '',
        fillStyle: '',
        measureText: (text) => ({
          width: (text ? text.length : 0) * CHAR_W,
          actualBoundingBoxAscent: CHAR_H * 0.8,
          actualBoundingBoxDescent: CHAR_H * 0.2,
        }),
        fillText() {},
        clearRect() {},
        fillRect() {},
        save() {},
        restore() {},
        scale() {},
        translate() {},
        setTransform() {},
        getImageData: () => ({ data: new Uint8ClampedArray(4) }),
        putImageData() {},
        createLinearGradient: () => ({ addColorStop() {} }),
        beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, stroke() {},
        // 像素小镇（pixel-office/engine/renderer.ts）每帧用到的其余标准绘图方法。
        // 原来缺 drawImage：Dashboard 的端到端用例一切到像素视图，渲染循环在下一个
        // rAF 里调 ctx.drawImage → TypeError，作为 Unhandled Error 冒到 vitest 外面。
        drawImage() {}, arc() {}, fill() {}, strokeRect() {}, setLineDash() {},
      };
    };
  }
}

/**
 * jsdom 里所有元素的布局尺寸恒为 0，xterm 的坐标换算（选区、链接命中）会全部落在 (0,0)。
 * 这里给终端容器与其后代打上稳定的假布局：每格 8x17，容器 80x24 格。
 * 返回还原函数。
 */
export const CELL_WIDTH = 8;
export const CELL_HEIGHT = 17;

export function stubTerminalLayout(term, { cols = 80, rows = 24 } = {}) {
  const core = term._core;
  // 直接把渲染服务的尺寸钉住 —— 这是 xterm 内部做坐标换算的唯一来源。
  const dims = core?._renderService?.dimensions;
  if (dims) {
    dims.css = dims.css || {};
    dims.css.cell = { width: CELL_WIDTH, height: CELL_HEIGHT };
    dims.css.canvas = { width: CELL_WIDTH * cols, height: CELL_HEIGHT * rows };
    dims.device = dims.device || {};
    dims.device.cell = { width: CELL_WIDTH, height: CELL_HEIGHT };
    dims.device.canvas = { width: CELL_WIDTH * cols, height: CELL_HEIGHT * rows };
  }
  // 内边距没写时 jsdom 给的是空串，xterm 算出来的格子就成了 NaN：一次上报都没有，也选不了字
  for (const el of [term.element, core?.screenElement]) if (el) el.style.padding = '0px';
  const rect = {
    left: 0, top: 0, right: CELL_WIDTH * cols, bottom: CELL_HEIGHT * rows,
    width: CELL_WIDTH * cols, height: CELL_HEIGHT * rows, x: 0, y: 0,
    toJSON() { return this; },
  };
  const orig = Element.prototype.getBoundingClientRect;
  Element.prototype.getBoundingClientRect = function () { return rect; };
  return () => { Element.prototype.getBoundingClientRect = orig; };
}

/** 把数据写进终端并等它真正被解析（term.write 是异步的，不等会读到空屏）。 */
export function write(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

/**
 * 让 xterm 进入「应用鼠标上报」状态。开启后左键事件交给前台程序。
 */
export function enableMouseReporting(term) {
  // SGR 编码与任意事件上报。
  return write(term, '\x1b[?1000h\x1b[?1006h');
}

/** 派发一个真实的 MouseEvent。 */
export function fireMouse(target, type, { x = 0, y = 0, button = 0, buttons = button === 0 && type !== 'mouseup' ? 1 : 0, detail = 1, altKey = false, shiftKey = false, ctrlKey = false, metaKey = false } = {}) {
  const ev = new window.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    screenX: x,
    screenY: y,
    button,
    buttons,
    altKey, shiftKey, ctrlKey, metaKey,
    detail,
  });
  target.dispatchEvent(ev);
  return ev;
}

/** 派发一个真实的 KeyboardEvent（IME 相关用例要的是真事件流，不是手调回调）。 */
export function fireKey(target, type, { key = 'a', code, isComposing = false, ...rest } = {}) {
  const ev = new window.KeyboardEvent(type, {
    bubbles: true,
    cancelable: true,
    key,
    code: code || `Key${key.toUpperCase()}`,
    isComposing,
    ...rest,
  });
  target.dispatchEvent(ev);
  return ev;
}
