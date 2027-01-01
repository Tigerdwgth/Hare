import { useEffect, type FocusEvent, type PointerEvent } from 'react';
import { useCommittedCallback } from '../useCommittedCallback';
import { sideOf, type SideName } from './side';

/** 挪动不超过这么多才算点了一下：手指滑动是在翻着看，鼠标拖着是在选文字 */
export const TAP_PX = 10;
/** 焦点在网页里时，隔这么久看一眼它有没有换到另一个网页 */
const FRAME_LOOK_MS = 300;

/**
 * 左右分屏时哪一半是当前的：鼠标按在哪一半、焦点到了哪一半就是哪一半；手指点一下才算，滑动不换。
 * 网页和 HTML 文档在 iframe 里，点在里面外面收不到：窗口失去焦点时看焦点落在哪个 iframe 上。
 * 从一个网页点进另一个网页连这个事件都没有，只能在这期间隔一会儿看一眼。
 *
 * 换过去之后，留在另一半的焦点由页面收走（Dashboard.jsx、mobile/useTabletSplit.ts）。
 * takeKeyboard：鼠标点了这一半里拿不住焦点的地方（标题行），焦点被浏览器放掉了，接过来就能接着打字。
 */
export function useHalfActivation(enabled: boolean, on: { activate: (side: SideName) => void; takeKeyboard?: () => void }) {
  // 手指还按着，另一半就没了（会话在别处停了、平板转成了竖着）：松手时已经没有哪一半可换
  const activate = useCommittedCallback((side: SideName) => { if (enabled) on.activate(side); }), takeKeyboard = useCommittedCallback(() => on.takeKeyboard?.());
  useEffect(() => {
    if (!enabled) return undefined;
    let frame: Element | null = null, timer: ReturnType<typeof setTimeout>;
    /** last：再看不到网页就停。从一个网页点进另一个，中间有几毫秒谁都没有焦点，正好看在那一刻的话还要再看一眼 */
    function look(last = false) {
      const focused = document.activeElement, inFrame = focused instanceof HTMLIFrameElement, side = inFrame && focused !== frame && sideOf(focused);
      if (side) activate(side);
      frame = focused;
      if (inFrame || !last) timer = setTimeout(look, FRAME_LOOK_MS, !inFrame);
    }
    const onBlur = () => { clearTimeout(timer); timer = setTimeout(look); };
    window.addEventListener('blur', onBlur);
    return () => { clearTimeout(timer); window.removeEventListener('blur', onBlur); };
  }, [enabled, activate]);
  if (!enabled) return {};
  return {
    onPointerDownCapture({ target, pointerId, pointerType, clientX, clientY }: PointerEvent) {
      const side = sideOf(target);
      if (!side) return;
      const touch = pointerType === 'touch';
      if (!touch) activate(side);
      const stop = new AbortController();
      const options = { capture: true, signal: stop.signal };
      window.addEventListener('pointercancel', event => { if (event.pointerId === pointerId) stop.abort(); }, options);
      window.addEventListener('pointerup', event => {
        if (event.pointerId !== pointerId) return;
        stop.abort();
        if (Math.hypot(event.clientX - clientX, event.clientY - clientY) > TAP_PX) return;
        if (touch) activate(side);
        else if (document.activeElement === document.body) takeKeyboard();
      }, options);
    },
    onFocusCapture({ target }: FocusEvent) {
      const side = sideOf(target);
      if (side) activate(side);
    },
  };
}
