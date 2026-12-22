// 桌面版 Dashboard 端到端测试共用的宿主替身。被测的 App / Dashboard / 各面板全是真组件，
// 这里只补 jsdom 里缺的或会真去连网的宿主 API：WebSocket 构造器、fetch、window.confirm，
// 以及布局尺寸（jsdom 没有布局，终端面板「量不到真实尺寸就不开 PTY」）。

/**
 * WebSocket 的宿主替身，状态机按规范来：
 *  · CONNECTING 时 send 抛 InvalidStateError（浏览器就是这样，重连期间的 bug 全靠它照出来）；
 *  · CLOSING / CLOSED 时 send 静默丢弃；
 *  · open() 才进入 OPEN。startConnecting = false（默认）时一构造就是 OPEN，沿用老用例的写法。
 */
export class FakeWebSocket extends window.EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];
  static startConnecting = false;

  constructor(url) {
    super();
    this.url = url;
    this.readyState = FakeWebSocket.startConnecting ? FakeWebSocket.CONNECTING : FakeWebSocket.OPEN;
    this.sent = [];
    FakeWebSocket.instances.push(this);
  }

  send(raw) {
    if (this.readyState === FakeWebSocket.CONNECTING) {
      throw new window.DOMException("Failed to execute 'send' on 'WebSocket': Still in CONNECTING state.", 'InvalidStateError');
    }
    if (this.readyState !== FakeWebSocket.OPEN) return;
    this.sent.push(JSON.parse(raw));
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: '' });
  }

  /** 服务端推一条消息：Dashboard 用 onmessage，终端面板 / 目录树用 addEventListener，两路都送到。 */
  emit(msg) {
    const ev = new window.MessageEvent('message', { data: JSON.stringify(msg) });
    this.onmessage?.(ev);
    this.dispatchEvent(ev);
  }

  /** 连接建立：Dashboard 用 onopen，终端面板等 open 事件再开 PTY。 */
  open() {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
    this.dispatchEvent(new window.Event('open'));
  }
}

/**
 * 装上宿主替身，返回还原函数（afterEach 里调）。
 * @param {{fetchImpl?: Function}} [options]
 */
export function installDashboardHost({ fetchImpl } = {}) {
  FakeWebSocket.instances = [];
  FakeWebSocket.startConnecting = false;
  const origWebSocket = globalThis.WebSocket;
  const origFetch = globalThis.fetch;
  const origConfirm = window.confirm;
  const origGetComputedStyle = window.getComputedStyle;
  const origOffset = {
    w: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth'),
    h: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'),
  };

  globalThis.WebSocket = FakeWebSocket;
  window.WebSocket = FakeWebSocket;
  globalThis.fetch = fetchImpl || (async () => ({ ok: false, status: 404, json: async () => ({}) }));
  window.confirm = () => true;
  // 只给 xterm 外面的元素（终端容器及其祖先）尺寸：xterm 内部量字宽字高的元素要保持 jsdom 原样，
  // 它退回 setup-jsdom 补的 canvas 测量（8x17 一格），否则格子会被量成整个窗口那么大
  const layoutSize = (el, px) => (el.closest('.xterm, [style*="display: none"]') ? 0 : px);
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, get() { return layoutSize(this, 800); } });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, get() { return layoutSize(this, 600); } });
  // jsdom 的 getComputedStyle 原样吐回 '100%'，FitAddon 按它算不出像素
  window.getComputedStyle = (el, pseudo) => {
    const cs = origGetComputedStyle.call(window, el, pseudo);
    return new Proxy(cs, {
      get(target, prop) {
        if (prop === 'getPropertyValue') {
          return (name) => {
            const v = target.getPropertyValue(name);
            if (/%$/.test(v) && (name === 'width' || name === 'height')) return name === 'width' ? '800px' : '600px';
            return v;
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  return function restore() {
    globalThis.WebSocket = origWebSocket;
    window.WebSocket = origWebSocket;
    globalThis.fetch = origFetch;
    window.confirm = origConfirm;
    window.getComputedStyle = origGetComputedStyle;
    Object.defineProperty(HTMLElement.prototype, 'offsetWidth', origOffset.w);
    Object.defineProperty(HTMLElement.prototype, 'offsetHeight', origOffset.h);
  };
}

/** 开着的应用内确认框（ConfirmDialog，停止会话 / 退出登录）；没开时为 null */
export function confirmDialog() {
  return document.querySelector('[role="alertdialog"]');
}

/** 确认框里的按钮：'confirm' 是右边的确认（停止 / 退出登录），'cancel' 是取消 */
export function confirmDialogButton(which) {
  const buttons = confirmDialog().querySelectorAll('button');
  return which === 'confirm' ? buttons[buttons.length - 1] : buttons[0];
}
