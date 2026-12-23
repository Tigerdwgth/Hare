// 跟在 bridge-probe.js 后面：页面一打开就试桥。整页打开时结果放进 window.hareProbeResult，嵌在 iframe 里时发给外层。
hareBridgeProbe().then((result) => {
  globalThis.hareProbeResult = result;
  if (parent !== globalThis) parent.postMessage({ hareBridgeProbe: result }, '*');
});
