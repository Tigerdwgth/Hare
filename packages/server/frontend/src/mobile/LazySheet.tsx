import type { ComponentProps } from 'react';
import { lazyPanel, loadMobileSheet, preloadChunk, prefetchChunk } from '../lazy-chunk';
import { LazyPanel } from '../LazyPanel';
import InHalf from '../split/InHalf';
import { loadListSheet } from './list-sheet-chunk';

// 列表和顶栏的底部面板（⋯ 菜单、选文件夹、改名）：不占首屏，浏览器空闲时先拉好，点开时当场就有。
// 还没拉到时提示盖满整屏，不挤它所在的顶栏和列表。
const Sheet = lazyPanel(loadMobileSheet);
const ListSheet = lazyPanel(loadListSheet);
prefetchChunk(() => Promise.all([loadMobileSheet, loadListSheet].map(preloadChunk)));

/** 给了 items 是动作列表，否则是输入面板（MobileSheet.jsx）。 */
export default function LazySheet(props: ComponentProps<typeof import('./MobileSheet')['default']>) {
  return <InHalf><LazyPanel overlayZIndex={60} onClose={props.onClose}><Sheet {...props} /></LazyPanel></InHalf>;
}

/** 会话列表的 ⋯ 菜单和它打开的面板（ListSheet.jsx）。 */
export function LazyListSheet(props: ComponentProps<typeof import('./ListSheet')['default']>) {
  return <InHalf><LazyPanel overlayZIndex={60} onClose={() => props.setSheet(null)}><ListSheet {...props} /></LazyPanel></InHalf>;
}
