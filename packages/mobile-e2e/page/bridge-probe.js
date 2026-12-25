// 在某个页面（或 iframe）里试着用原生桥：发一条 hello，看拿不拿得到应答。
// 两端的桥测试都用它：serve.mts 把它写进「其他来源」页与 /preview 页；测试把它注入 /m。
// /m 自己接上桥（下载完 native/start 那一块）时会换掉 onmessage，抢在它前面问就收不到应答，所以先等它接上。
globalThis.hareBridgeProbe = async (waitMs = 3000) => {
  if (top === self && location.pathname === '/m' && globalThis.hareNative) {
    while (!globalThis.hareNative.onmessage) await new Promise((next) => setTimeout(next, 20));
  }
  return new Promise((resolve) => {
    const request = JSON.stringify({ v: 1, id: 'probe', type: 'hello', payload: { api: 1, capabilities: [] } });
    const ios = globalThis.webkit?.messageHandlers?.hareNative;
    const android = globalThis.hareNative;
    const origin = globalThis.origin;
    if (!ios && !android) {
      resolve({ origin, present: false, reply: null, error: null });
      return;
    }
    const finish = (reply, error) => resolve({ origin, present: true, reply, error });
    // iOS 上每条消息都有应答（不准也是应答），等不到只说明机器慢
    setTimeout(() => finish(null, 'no reply'), ios ? 10000 : waitMs);
    if (ios) {
      ios.postMessage(request).then((reply) => finish(reply, null), (error) => finish(null, String(error?.message ?? error)));
    } else {
      // /m 自己也在用这座桥：只收下自己那条的应答，别的照旧交给页面
      const page = android.onmessage;
      android.onmessage = (event) => {
        if (JSON.parse(event.data).id !== 'probe') { page?.(event); return; }
        android.onmessage = page;
        finish(event.data, null);
      };
      android.postMessage(request);
    }
  });
};

// 在当前页面里嵌一个 iframe 试桥。src / srcdoc：iframe 自己带着本脚本并把结果发回来；inject：同源 iframe，由外层把本脚本放进去跑。
globalThis.hareProbeInFrame = ({ src, srcdoc, inject }) => new Promise((resolve, reject) => {
  const frame = document.createElement('iframe');
  const finish = (settle, value) => {
    clearTimeout(timer);
    removeEventListener('message', onMessage);
    frame.remove();
    settle(value);
  };
  const timer = setTimeout(() => finish(reject, new Error(`the iframe did not report: ${srcdoc ? 'srcdoc' : new URL(src, location.href).href.slice(0, 40)}`)), 20000);
  const onMessage = (event) => {
    if (event.source === frame.contentWindow && event.data?.hareBridgeProbe) finish(resolve, event.data.hareBridgeProbe);
  };
  addEventListener('message', onMessage);
  if (inject) {
    frame.addEventListener('load', () => {
      const script = frame.contentDocument.createElement('script');
      script.textContent = inject;
      frame.contentDocument.documentElement.append(script);
    }, { once: true });
  }
  if (srcdoc) frame.srcdoc = srcdoc;
  else frame.src = src;
  document.body.append(frame);
});
