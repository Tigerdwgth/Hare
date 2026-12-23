// 页面开在 Hare app 里时，这是与 app 握过手的那一头；浏览器里始终是 null（docs/mobile-apps.md 第 3 节）。
// 首屏只有这个空位：main.jsx 看见桥才去拉 start.tsx，等握完手才渲染，所以渲染之后它不会再变。
import type { NativeApp } from './start';

export let nativeApp: NativeApp | null = null;

export function setNativeApp(app: NativeApp | null) {
  nativeApp = app;
}
