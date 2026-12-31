// 在页面自己的脚本之前运行：记下页面建的每个 AudioContext，测试看声音是不是真的在放。
(() => {
  const Native = globalThis.AudioContext;
  const heard = globalThis.hareAudio = [];
  globalThis.AudioContext = class extends Native {
    constructor(options) {
      super(options);
      heard.push(this);
    }
  };
})();
