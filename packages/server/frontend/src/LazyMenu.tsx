import { Suspense, type ComponentProps } from 'react';
import { lazyPanel, loadContextMenu, prefetchChunk } from './lazy-chunk';
import { LazyPanel } from './LazyPanel';

// 侧栏和标签的右键菜单：不占首屏，浏览器空闲时先拉好，点开时当场就有。
const Menu = lazyPanel(loadContextMenu);
prefetchChunk(loadContextMenu);

export default function LazyMenu(props: ComponentProps<typeof import('./ContextMenu')['default']>) {
  return <LazyPanel overlayZIndex={3000} onClose={props.onClose}><Suspense fallback={null}><Menu {...props} /></Suspense></LazyPanel>;
}
