import { createElement, lazy } from 'react';
import { pageUpdated } from './useBuildWatch';

// 懒加载分块的加载器：把 import() 失败标成 ChunkLoadError，交给 LazyPanel.jsx 的边界处理（原因见那里）。
// 分块要的文件怎么拉、没拉到怎么重来，见 load-files.ts。

/** 懒加载分块没拉到：断网，或者线上换了版本、旧分块已被删（updated）。 */
export class ChunkLoadError extends Error {
  constructor(cause, updated) {
    super(cause.message, { cause });
    this.updated = updated;
  }
}

/** 已经预取好的分块：加载器 → 模块。 */
const loaded = new WeakMap();

/** 手机会话列表的底部面板（⋯ 菜单、选文件夹、改名）：列表到了、浏览器空闲时先拉好，点开时不用等。 */
export const loadMobileSheet = () => import('./mobile/MobileSheet');

/** 桌面侧栏和标签的右键菜单（LazyMenu.tsx）。 */
export const loadContextMenu = () => import('./ContextMenu');

/** 手机上点开才看的开发机负载。桌面版在设置里，和设置一起加载。 */
export const loadMachineLoad = () => import('./MachineLoad').then(({ MachineLoadRows }) => ({ default: MachineLoadRows }));

/** 新建会话的对话框，和手机列表里的新建面板。 */
export const loadFolderLaunch = () => import('./FolderLaunch');
export const loadNewSession = () => import('./FolderLaunch').then(({ NewSessionWithFolder }) => ({ default: NewSessionWithFolder }));

/** 平板上终端顶栏多出来的按钮，和接着键盘时的那些。 */
export const loadTabletHeader = () => import('./mobile/tablet');
export const loadTabletKeys = () => loadTabletHeader().then(({ TabletKeys }) => ({ default: TabletKeys }));

/** 右侧文档面板。桌面、手机、终端（预取）用同一个加载器，预取好的才认得出来。 */
export const loadSessionDocuments = () => import('./docs/SessionDocuments');

/** 没拉到过的面板，各自怎么忘掉那次失败 */
const failed = new Set();

/**
 * 忘掉到现在为止的失败，之后渲染的面板重新拉。React.lazy 自己记住失败，再也不拉。
 * 由 LazyPanel 在打开面板时调用，不能在失败时当场忘掉：React 会接着渲染新的，没完没了地拉。
 */
export function forgetFailures() {
  for (const renew of failed) renew();
  failed.clear();
}

/**
 * 同 React.lazy，但把 import() 的失败标成 ChunkLoadError，好让边界与面板自身的渲染错误区分开。
 * 预取好的当场给出：普通的 Promise 即使早就完成，React 也会先画一次「加载中」，再过 300ms 才换上内容。
 */
export function lazyPanel(importer) {
  let Panel;
  function renew() {
    Panel = lazy(() => (loaded.has(importer) ? { then: (done) => done(loaded.get(importer)) } : importer().catch(async (cause) => {
      const updated = await pageUpdated();
      failed.add(renew);
      throw new ChunkLoadError(cause, updated);
    })));
  }
  renew();
  return (props) => createElement(Panel, props);
}

/** 拉一个分块，拉到之后 lazyPanel 当场给出它。 */
export const preloadChunk = (importer) => importer().then((module) => { loaded.set(importer, module); });

/** 收到第一份会话列表时调用（relay-reconnect.ts） */
export let sessionListArrived;
const firstList = new Promise((resolve) => { sessionListArrived = resolve; });

/**
 * 提前拉一个懒加载分块，免得用到时才开始下载。soon：马上拉，返回的 Promise 等到拉完或者拉不到；否则等会话列表到了、浏览器空闲时再拉。
 * 不等列表的话，网慢时它们和列表抢网速：页面在等 relay 的回话，浏览器看着就是空闲的。
 * 这里的失败不报：真正用到时 lazyPanel 会再 import 一次，由 LazyPanel 照常提示。
 */
export function prefetchChunk(importer, soon) {
  const load = () => preloadChunk(importer).catch(() => {});
  if (soon) return load();
  firstList.then(() => {
    if (window.requestIdleCallback) window.requestIdleCallback(load, { timeout: 5000 });
    else setTimeout(load, 2000);   // Safari 没有 requestIdleCallback
  });
}
