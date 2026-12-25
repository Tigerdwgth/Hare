import { createElement, lazy } from 'react';
import { newBuild } from './useBuildWatch';

// 懒加载分块的加载器：把 import() 失败标成 ChunkLoadError，交给 LazyPanel.jsx 的边界处理（原因见那里）。

/** 懒加载分块没拉到：断网，或者线上换了版本、旧分块已被删（updated）。 */
export class ChunkLoadError extends Error {
  constructor(cause, updated, renew) {
    super(cause.message, { cause });
    this.updated = updated;
    /** 忘掉这次失败，下次渲染这个面板时重新拉 */
    this.renew = renew;
  }
}

/**
 * 没拉到的样式表。Vite 的加载器一个样式表只拉一次，失败了也算拉过，再打开的面板就没有样式：下次拉分块前由这里补上。
 * 浏览器不记 import() 的失败（Chrome 159 实测），脚本再 import 一次就行。
 */
const failedStyles = new Set();
window.addEventListener('error', ({ target }) => { if (target.rel === 'stylesheet') failedStyles.add(target); }, true);

const loadStyle = (failed) => new Promise((resolve, reject) => {
  failedStyles.delete(failed);
  const link = failed.cloneNode();
  link.onload = resolve;
  link.onerror = () => reject(new Error(link.href));
  document.head.append(link);
});

const importChunk = (importer) => Promise.all([...failedStyles].map(loadStyle)).then(importer);

/** 已经预取好的分块：加载器 → 模块。 */
const loaded = new WeakMap();

/** 手机会话列表的底部面板（⋯ 菜单、选文件夹、改名）：列表到了、浏览器空闲时先拉好，点开时不用等。 */
export const loadMobileSheet = () => import('./mobile/MobileSheet');

/** 桌面侧栏和标签的右键菜单（LazyMenu.tsx）。 */
export const loadContextMenu = () => import('./ContextMenu');

/** 手机上点开才看的开发机负载。桌面版在设置里，和设置一起加载。 */
export const loadMachineLoad = () => import('./MachineLoad').then(({ MachineLoadRow }) => ({ default: MachineLoadRow }));

/** 右侧文档面板。桌面、手机、终端（预取）用同一个加载器，预取好的才认得出来。 */
export const loadSessionDocuments = () => import('./docs/SessionDocuments');

/**
 * 同 React.lazy，但把 import() 的失败标成 ChunkLoadError，好让边界与面板自身的渲染错误区分开。
 * React.lazy 记住失败，再也不拉；边界接住失败后调 renew 换一个新的。不能在失败时当场换：React 会接着渲染新的，没完没了地拉。
 * 预取好的当场给出：普通的 Promise 即使早就完成，React 也会先画一次「加载中」，再过 300ms 才换上内容。
 */
export function lazyPanel(importer) {
  let Panel;
  function renew() {
    Panel = lazy(() => (loaded.has(importer) ? { then: (done) => done(loaded.get(importer)) }
      : importChunk(importer).catch(async (cause) => { throw new ChunkLoadError(cause, await newBuild(), renew); })));
  }
  renew();
  return (props) => createElement(Panel, props);
}

/** 拉一个分块，拉到之后 lazyPanel 当场给出它。 */
export const preloadChunk = (importer) => importChunk(importer).then((module) => { loaded.set(importer, module); });

/** 收到第一份会话列表时调用（relay-reconnect.ts） */
export let sessionListArrived;
const firstList = new Promise((resolve) => { sessionListArrived = resolve; });

/**
 * 提前拉一个懒加载分块，免得用到时才开始下载。soon：马上拉；否则等会话列表到了、浏览器空闲时再拉。
 * 不等列表的话，网慢时它们和列表抢网速：页面在等 relay 的回话，浏览器看着就是空闲的。
 * 这里的失败不报：真正用到时 lazyPanel 会再 import 一次，由 LazyPanel 照常提示。
 */
export function prefetchChunk(importer, soon) {
  const load = () => { preloadChunk(importer).catch(() => {}); };
  if (soon) load();
  else firstList.then(() => {
    if (window.requestIdleCallback) window.requestIdleCallback(load, { timeout: 5000 });
    else setTimeout(load, 2000);   // Safari 没有 requestIdleCallback
  });
}
