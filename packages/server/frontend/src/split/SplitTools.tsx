import type { ComponentProps } from 'react';
import DropZones from './DropZones';
import SplitDivider from './SplitDivider';
import './split-tools.css';

/** 终端那一行上，分屏、开着文档、拖着会话时才有的：左右两边之间的分隔条，会话拖过来时的落点。单独成块，用到才拉（LazySplitTools.tsx）。 */
export default function SplitTools({ divider, drop }: { divider?: ComponentProps<typeof SplitDivider>; drop?: ComponentProps<typeof DropZones> }) {
  return <>{divider && <SplitDivider {...divider} />}{drop && <DropZones {...drop} />}</>;
}
