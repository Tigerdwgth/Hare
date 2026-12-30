import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { resizeKeyDelta } from '../resize-keys';
import { useT } from '../i18n/react';
import { holdLayout } from './divider-hold';
import { clampShare, LEFT, MIN_SIDE_PX, RIGHT, type Side } from './halves';

/** 离正中这么近就停在正中 */
const SNAP = 0.015;
/** 没挪出这么远不算拖：双击时手会抖一下 */
const STILL_PX = 3;

const paint = (row: HTMLElement, place: string) => row.style.setProperty('--split', place);
const percent = (share: number) => Math.round(share * 100);

/**
 * 左右两边之间的分隔条：左右分屏的两半之间、终端和旁边的文档面板之间用的是同一个。
 * 它是那一行的直接子元素，位置就是那一行的 --split，两边的宽度也都从 --split 来。拖动时直接改它，两边跟着动，不经 React；
 * 终端等松手才重排一次（divider-hold.ts）。拖到边上松手 = 收起那一边。
 */
export default function SplitDivider({ share, width: rowWidth, onResize, onClose }: {
  /** 左边占几分之几：键盘从这里挪起，也念给读屏的 */
  share: number;
  /** 那一行有多宽：两头最多挪到哪儿 */
  width: number;
  onResize: (share: number) => void; onClose: (side: Side) => void;
}) {
  const t = useT();
  const start = useRef({ x: 0, share: 0, width: 0, place: '' });
  /** 正拖着。closing：现在松手会收起哪一边 */
  const [drag, setDrag] = useState<{ closing: Side | null } | null>(null), dragging = !!drag;
  // 拖到一半，会话自己结束了、窗口变窄了，分隔条没了：也算松手
  useEffect(() => dragging ? holdLayout() : undefined, [dragging]);
  /** 指针在这里时，分隔条该停在哪、是不是到了边上。还没怎么挪过是 null */
  function aim({ clientX }: PointerEvent): { to: number; closing: Side | null } | null {
    const { x, share: from, width } = start.current;
    if (!drag && Math.abs(clientX - x) < STILL_PX) return null;
    const at = from + (clientX - x) / width, to = clampShare(at, width), edge = MIN_SIDE_PX / 2 / width;
    return { to: Math.abs(to - 0.5) < SNAP ? 0.5 : to, closing: at < edge ? LEFT : at > 1 - edge ? RIGHT : null };
  }
  function end(row: HTMLElement) {
    paint(row, start.current.place);   // 松手后在哪由新的 --split 说了算，和这次更新在同一帧里
    setDrag(null);
  }

  return <>
    <div className="split-divider" data-dragging={dragging} role="separator" aria-orientation="vertical" tabIndex={0}
      aria-label={t('split.divider')} title={t('split.dividerTitle')}
      aria-valuenow={percent(share)} aria-valuemin={percent(clampShare(0, rowWidth))} aria-valuemax={percent(clampShare(1, rowWidth))}
      onPointerDown={event => {
        if (event.button !== 0) return;
        event.preventDefault();
        const bar = event.currentTarget, row = bar.parentElement!, { left, width } = row.getBoundingClientRect();
        // 它抓得到的范围比那条线宽，两边不一样多（split-tools.css）：线在哪，由它自己的左外边距说
        const line = bar.getBoundingClientRect().left - parseFloat(getComputedStyle(bar).marginLeft);
        start.current = { x: event.clientX, share: (line - left) / width, width, place: row.style.getPropertyValue('--split') };
        bar.setPointerCapture(event.pointerId);   // 划过终端、网页的 iframe 时事件也还是它的
      }}
      onPointerMove={event => {
        const next = event.currentTarget.hasPointerCapture(event.pointerId) && aim(event);
        if (!next) return;
        paint(event.currentTarget.parentElement!, `${next.to * 100}%`);
        if (drag?.closing !== next.closing) setDrag({ closing: next.closing });
      }}
      onPointerUp={event => {
        const last = event.currentTarget.hasPointerCapture(event.pointerId) && aim(event);
        end(event.currentTarget.parentElement!);
        if (last) { if (last.closing === null) onResize(last.to); else onClose(last.closing); }
      }}
      onPointerCancel={event => end(event.currentTarget.parentElement!)}
      onDoubleClick={() => onResize(0.5)}
      onKeyDown={event => {
        const delta = resizeKeyDelta(event, 'ArrowRight'), { width } = event.currentTarget.parentElement!.getBoundingClientRect();
        if (delta) { event.preventDefault(); onResize(clampShare(share + delta / width, width)); }
      }} />
    {drag && drag.closing !== null && <div className="split-drop-zone" data-closing style={drag.closing === LEFT ? { right: 'calc(100% - var(--split))' } : { left: 'var(--split)' }}>
      <span>{t('split.releaseToClose')}</span>
    </div>}
  </>;
}
