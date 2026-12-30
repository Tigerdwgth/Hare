import type { ComponentProps } from 'react';
import { lazyPanel, prefetchChunk } from '../lazy-chunk';
import { LazyPanel } from '../LazyPanel';
import './divider-hold';   // 终端和分隔条两个分块都用它：放在首屏里，不然它自己又成一个小文件
import { useSessionDrag } from './session-drag';
import type Tools from './SplitTools';

const loadTools = () => import('./SplitTools');
prefetchChunk(loadTools);
const SplitTools = lazyPanel(loadTools);
/** 还没拉到、拉不到：不占地方，也不说什么。没有它也能用，下次再拉 */
const nothing = () => null;

export default function LazySplitTools(props: ComponentProps<typeof Tools>) {
  const dragging = useSessionDrag() !== null;
  return (props.divider || (props.drop && dragging)) && <LazyPanel frame={nothing}><SplitTools {...props} /></LazyPanel>;
}
