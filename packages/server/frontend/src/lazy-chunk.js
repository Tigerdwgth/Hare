import { lazy } from 'react';
import { t } from './i18n';

// 懒加载分块的加载器：把 import() 失败标成 ChunkLoadError，交给 LazyPanel.jsx 的边界处理（原因见那里）。

/** 懒加载分块拉取失败（多半是线上换了版本、旧分块已被删）。 */
export class ChunkLoadError extends Error {
  constructor(cause) {
    super(t('dashboard.chunkLoadFailed', { reason: String(cause?.message || cause) }), { cause });
    this.name = 'ChunkLoadError';
  }
}

/** 已经预取好的分块：加载器 → 模块。 */
const loaded = new WeakMap();

/** 手机会话列表的底部面板（⋯ 菜单、选文件夹、改名）：列表画完、浏览器空闲时先拉好，点开时不用等。 */
export const loadMobileSheet = () => import('./mobile/MobileSheet');

/** 桌面侧栏和标签的右键菜单（LazyMenu.tsx）。 */
export const loadContextMenu = () => import('./ContextMenu');

/** 手机上点开才看的开发机负载。桌面版在设置里，和设置一起加载。 */
export const loadMachineLoad = () => import('./MachineLoad').then(({ MachineLoadRow }) => ({ default: MachineLoadRow }));

/** 右侧文档面板。桌面、手机、终端（预取）用同一个加载器，预取好的才认得出来。 */
export const loadSessionDocuments = () => import('./docs/SessionDocuments');

/**
 * 同 React.lazy，但把 import() 的失败标成 ChunkLoadError，好让边界与面板自身的渲染错误区分开。
 * 预取好的当场给出：普通的 Promise 即使早就完成，React 也会先画一次「加载中」，再过 300ms 才换上内容。
 */
export function lazyPanel(importer) {
  return lazy(() => (loaded.has(importer) ? { then: (done) => done(loaded.get(importer)) }
    : importer().catch((cause) => { throw new ChunkLoadError(cause); })));
}

/** 拉一个分块，拉到之后 lazyPanel 当场给出它。 */
export const preloadChunk = (importer) => importer().then((module) => { loaded.set(importer, module); });

/**
 * 提前拉一个懒加载分块，免得用到时才开始下载。soon：马上拉；否则等浏览器空闲。
 * 这里的失败不报：真正用到时 lazyPanel 会再 import 一次，由 LazyPanel 照常提示刷新。
 */
export function prefetchChunk(importer, soon) {
  const load = () => { preloadChunk(importer).catch(() => {}); };
  if (soon) load();
  else if (window.requestIdleCallback) window.requestIdleCallback(load, { timeout: 5000 });
  else setTimeout(load, 2000);   // Safari 没有 requestIdleCallback
}
