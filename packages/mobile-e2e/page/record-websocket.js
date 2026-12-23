// 在页面自己的脚本之前运行：照常建立每一条 WebSocket，同时记下它连到哪里、收到过哪些类型的消息。
// 地址只留来源和路径：查询串里有登录票。
(() => {
  const Native = globalThis.WebSocket;
  const seen = globalThis.hareSockets = [];
  globalThis.WebSocket = class extends Native {
    constructor(url, protocols) {
      super(url, protocols);
      const { protocol, host, pathname } = new URL(url, location.href);
      const entry = { url: `${protocol}//${host}${pathname}`, types: [], whoami: null, closed: null };
      seen.push(entry);
      this.addEventListener('message', ({ data }) => {
        if (typeof data !== 'string') return;
        const message = JSON.parse(data);
        if (!entry.types.includes(message.type)) entry.types.push(message.type);
        if (message.type === 'whoami') entry.whoami = message.username;
      });
      this.addEventListener('close', ({ code }) => { entry.closed = code; });
    }
  };
})();
