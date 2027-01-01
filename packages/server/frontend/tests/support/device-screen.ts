// jsdom 的屏幕没有大小，也不分横竖。平板左右分屏按这些决定分不分（src/mobile/tablet-halves.ts）。

const NAMES = ['width', 'height', 'orientation'] as const;
const before = NAMES.map(name => [name, Object.getOwnPropertyDescriptor(window.screen, name)] as const), { innerWidth, innerHeight } = window;

/** 屏幕多大、窗口多宽。type：横着是 landscape-primary，竖着是 portrait-primary；不给就是浏览器说不出横竖 */
export function setScreen(width: number, height: number, inner: number, type?: string) {
  const values = { width, height, orientation: type && Object.assign(new EventTarget(), { type }) };
  for (const name of NAMES) Object.defineProperty(window.screen, name, { configurable: true, value: values[name] });
  window.innerWidth = inner;
}

/** 两指放大到几倍：iPad 的 Safari 这时把 innerWidth、innerHeight 报成看得见的那一块 */
export function zoomTo(scale: number) {
  const width = (window.visualViewport?.width ?? window.innerWidth) * (window.visualViewport?.scale ?? 1);
  Object.defineProperty(window, 'visualViewport', { configurable: true, value: Object.assign(new EventTarget(), { width: width / scale, scale }) });
  window.innerWidth = Math.floor(width / scale);
  window.innerHeight = Math.floor(innerHeight / scale);
}

export function resetScreen() {
  delete (window as { visualViewport?: unknown }).visualViewport;
  for (const [name, descriptor] of before) {
    if (descriptor) Object.defineProperty(window.screen, name, descriptor);
    else delete (window.screen as { [name in typeof name]?: unknown })[name];
  }
  Object.assign(window, { innerWidth, innerHeight });
}
