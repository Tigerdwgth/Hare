import { useLayoutEffect, useRef } from 'react';
import { useCommittedCallback } from '../useCommittedCallback';
import { useT } from '../i18n/react';
import { LEFT, type Ref, type Side } from './halves';
import { setDropArea, useSessionDrag } from './session-drag';

/** 拖着会话时盖在终端区上面：标出松手会放在哪一半；下面的 iframe、终端程序也收不到这次拖动。 */
export default function DropZones({ middle, onDrop }: { middle: number; onDrop: (ref: Ref, side: Side) => void }) {
  const held = useSessionDrag(), t = useT();
  const cover = useRef<HTMLDivElement>(null);
  const place = useCommittedCallback(onDrop), dragging = held !== null;
  useLayoutEffect(() => {
    if (!dragging) return undefined;
    setDropArea({ el: cover.current!, middle, onDrop: place });
    return () => setDropArea(null);
  }, [dragging, middle, place]);
  if (!held) return null;
  const edge = `${(1 - middle) * 100}%`;
  return <div ref={cover} className="split-drop">
    {held.side !== null && <div className="split-drop-zone" style={held.side === LEFT ? { right: edge } : { left: `${middle * 100}%` }}>
      <span>{t(held.side === LEFT ? 'split.dropLeft' : 'split.dropRight', { title: held.title })}</span>
    </div>}
  </div>;
}
