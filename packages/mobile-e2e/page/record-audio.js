// 在页面自己的脚本之前运行：数页面放完了几个音。浏览器不让出声时一个也放不完。
(() => {
  const Native = globalThis.AudioContext;
  globalThis.hareTones = 0;
  globalThis.AudioContext = class extends Native {
    createOscillator() {
      const tone = super.createOscillator();
      tone.addEventListener('ended', () => { globalThis.hareTones += 1; });
      return tone;
    }
  };
})();
