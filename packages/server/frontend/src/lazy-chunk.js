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

/** 同 React.lazy，但把 import() 的失败标成 ChunkLoadError，好让边界与面板自身的渲染错误区分开。 */
export function lazyPanel(importer) {
  return lazy(() => importer().catch((cause) => { throw new ChunkLoadError(cause); }));
}
