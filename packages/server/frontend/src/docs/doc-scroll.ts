import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { HEADING_ID_PREFIX } from './markdown-blocks';

// 正文滚到哪：打开时滚到锚点或回到上次看的地方，之后守住，直到用户自己动手。
//
// 为什么要守：长文是分批画出来的，屏幕外的段先按估计高度占位（markdown-blocks.ts），图片和图表也是后到的 ——
// 滚过去的那一刻，目标上面的高度还会变。

/** 看到第几段、那一段的顶端离滚动框顶端多远。按段记而不按像素记：重新打开时各段的高度还没量过。 */
interface Place { block: number; offset: number }
/** 退回上一篇时接着看：按打开它的那一步（标签里的 visit、跳转记录里的一项）记。 */
const places = new WeakMap<object, Place>();
const HOLD_MS = 3000;    // 最多守这么久（目标还没画出来时等它）
const STEADY_MS = 300;   // 连着这么久不用再挪就放开

const topIn = (box: HTMLElement, el: Element) => el.getBoundingClientRect().top - box.getBoundingClientRect().top;

function placeOf(box: HTMLElement): Place | null {
  if (box.scrollTop <= 0) return null;
  const blocks = [...box.querySelectorAll('.md-block')];
  let low = 0, high = blocks.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (topIn(box, blocks[middle]) + blocks[middle].getBoundingClientRect().height > 0) high = middle;
    else low = middle + 1;
  }
  return blocks.length ? { block: low, offset: topIn(box, blocks[low]) } : null;
}

type Goal = { anchor: string } | Place;
function locate(box: HTMLElement, goal: Goal): { el: Element; offset: number } | null {
  if ('block' in goal) {
    const el = box.querySelectorAll('.md-block')[goal.block];
    return el ? { el, offset: goal.offset } : null;
  }
  // 标题 id 带前缀（rehype-slug）；脚注这类不是标题的锚点没有前缀，两种都找
  const wanted = [HEADING_ID_PREFIX + goal.anchor, HEADING_ID_PREFIX + goal.anchor.toLowerCase(), goal.anchor];
  const el = [...box.querySelectorAll('[id]')].find(e => wanted.includes(e.id));
  return el ? { el, offset: 0 } : null;
}

interface Options {
  /** 正文画出来了 */
  ready: boolean;
  hash: string;
  /** 每次跳转都变的序号：同一个锚点再点一次也要再滚一次 */
  seq: number;
  /** 打开这篇的那一步；离开时按它记下看到哪 */
  visit?: object;
}

export default function useDocScroll(boxRef: RefObject<HTMLElement | null>, { ready, hash, seq, visit }: Options) {
  const holding = useRef<{ goal: Goal; until: number; steady: number } | null>(null);
  const frame = useRef(0);

  const settle = useCallback(function follow() {
    const box = boxRef.current, hold = holding.current;
    if (!box || !hold) return;
    const found = locate(box, hold.goal);
    const now = performance.now();
    const off = found && topIn(box, found.el) - found.offset;
    if (off === null || Math.abs(off) >= 1) hold.steady = now;
    if (off) box.scrollTop += off;
    cancelAnimationFrame(frame.current);
    if (now > hold.until || now - hold.steady > STEADY_MS) holding.current = null;
    else frame.current = requestAnimationFrame(follow);
  }, [boxRef]);
  const go = useCallback((goal: Goal) => {
    const now = performance.now();
    holding.current = { goal, until: now + HOLD_MS, steady: now };
    settle();
  }, [settle]);

  // 用户一动手就放开
  useEffect(() => {
    const box = boxRef.current;
    if (!ready || !box) return undefined;
    const release = () => { holding.current = null; };
    const events = ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const;
    for (const type of events) box.addEventListener(type, release, { passive: true });
    return () => {
      for (const type of events) box.removeEventListener(type, release);
      cancelAnimationFrame(frame.current);
    };
  }, [boxRef, ready]);

  // 离开时记下看到哪。layout effect 的清理跑在节点拆掉之前，还量得到
  const visitRef = useRef(visit);
  useLayoutEffect(() => { visitRef.current = visit; });
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!ready || !box) return undefined;
    return () => {
      const place = placeOf(box);
      if (visitRef.current && place) places.set(visitRef.current, place);
    };
  }, [boxRef, ready]);

  // 换了一篇（或又点了一次链接）：退回来的接着上次看，有锚点滚到锚点，否则回到顶上。自动刷新不经过这里。
  // 用 useLayoutEffect：新文档第一次画出来就已经在位置上；用 useEffect 的话是「先画、稍后再滚」，
  // 这中间用户（或测试）动过的滚动位置会被迟到的归零冲掉（11-29 全量跑测试时负载高，撞上过）。
  useLayoutEffect(() => {
    if (!ready || !boxRef.current) return;
    const place = visitRef.current && places.get(visitRef.current);
    if (place) {
      places.delete(visitRef.current!);
      go(place);
    } else if (hash) go({ anchor: hash });
    else {
      holding.current = null;
      boxRef.current.scrollTop = 0;
    }
  }, [boxRef, ready, hash, seq, go]);

  return { scrollToAnchor: useCallback((anchor: string) => go({ anchor }), [go]), settle };
}
