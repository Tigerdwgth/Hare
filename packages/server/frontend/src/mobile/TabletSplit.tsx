import { useEffect, useReducer, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { useT } from '../i18n/react';
import DropZones from '../split/DropZones';
import { LEFT, RIGHT, type Ref, type Side } from '../split/halves';
import { useSessionDrag, type OnDrop } from '../split/session-drag';
import '../split/split-tools.css';
import { notScrolling, useHeaderDrag, type Head } from './header-drag';
import { KEEP_FOCUS } from './key-press';
import { stage } from './stage';
import { isPaired, pair, part } from './pair-store';
import './tablet-split.css';

// 平板左右分屏时浮在两半上面的东西（docs/split-view.md）：正中的分隔条，拖着顶栏时的落点。平板横着才加载。

/** 手指按下后没挪出这么远是点一下 */
const TAP_PX = 10;

/**
 * 正中的分隔条。左右固定各一半：点一下，两个会话配成一对，再点拆开；拖到哪一边的边上，那一边收起；没拖到边就弹回正中。
 * sessions：左右两边的会话，有一边不是会话（null）就没有可以配的。
 */
function MiddleDivider({ sessions: [left, right], notify, onClose }: { sessions: (Ref | null)[]; notify: (text: string) => void; onClose: (side: Side) => void }) {
  const t = useT(), [, toggled] = useReducer((n: number) => n + 1, 0);
  const paired = left && right && isPaired(left, right);
  const start = useRef(0), moved = useRef(false);
  const [drag, setDrag] = useState<{ dx: number; closing: Side | null } | null>(null);
  function follow(event: PointerEvent<HTMLElement>): typeof drag {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return null;
    const dx = event.clientX - start.current, quarter = stage().width / 4;
    if (!moved.current) {
      if (Math.abs(dx) < TAP_PX) return null;
      moved.current = true;
      notScrolling(event);
    }
    return { dx, closing: dx < -quarter ? LEFT : dx > quarter ? RIGHT : null };
  }
  function toggle() {
    if (paired) part(left, right);
    else pair(left!, right!);
    notify(t(paired ? 'split.unpaired' : 'split.paired'));
    toggled();
  }
  return <>
    <button type="button" className="tablet-divider" data-paired={!!paired} data-dragging={!!drag} style={{ '--moved': `${drag?.dx ?? 0}px` } as CSSProperties}
      aria-pressed={paired ?? undefined} aria-label={t(paired === null ? 'split.tabletDivider' : paired ? 'split.unpairTitle' : 'split.pairTitle')}
      {...KEEP_FOCUS}
      onPointerDown={event => {
        KEEP_FOCUS.onPointerDown(event);
        start.current = event.clientX;
        moved.current = false;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => { const next = follow(event); if (next) setDrag(next); }}
      onPointerUp={event => {
        const last = follow(event);
        setDrag(null);
        if (last?.closing != null) onClose(last.closing);
      }}
      onPointerCancel={() => setDrag(null)}
      // 拖完松手也会来一次点击
      onClick={() => { if (!moved.current && paired !== null) toggle(); moved.current = false; }}><span /></button>
    {drag && drag.closing !== null && <div className="split-drop-zone" data-closing style={drag.closing === LEFT ? { right: '50%' } : { left: '50%' }}>
      <span>{t('split.releaseToClose')}</span>
    </div>}
  </>;
}

/** 拖着的那一半跟在手指旁边，整个名字都留在屏幕里 */
function HeldSession() {
  const held = useSessionDrag(), chip = useRef<HTMLDivElement>(null), dragging = held !== null;
  useEffect(() => {
    if (!dragging) return undefined;
    const follow = ({ clientX, clientY }: globalThis.PointerEvent) => {
      const { style, offsetWidth } = chip.current!, edge = offsetWidth / 2 + 6, { left, width } = stage();
      style.transform = `translate(${Math.min(Math.max(clientX - left, edge), width - edge)}px, ${clientY}px) translate(-50%, 24px)`;
    };
    window.addEventListener('pointermove', follow);
    return () => window.removeEventListener('pointermove', follow);
  }, [dragging]);
  return held && <div ref={chip} className="tablet-held">{held.title}</div>;
}

export default function TabletSplit({ split, heads, onDrop, ...divider }: { split: boolean; heads: Head[]; onDrop: OnDrop } & Parameters<typeof MiddleDivider>[0]) {
  useHeaderDrag(heads);
  return <div className="tablet-split">
    {split && <MiddleDivider {...divider} />}
    <DropZones middle={0.5} onDrop={onDrop} />
    <HeldSession />
  </div>;
}
