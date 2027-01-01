import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { HEADING_ID_PREFIX } from './markdown-blocks';

// 正文滚到哪：打开时滚到锚点或回到上次看的地方，之后守住，直到用户自己动手。宽度变了、上面的字改了，正在读的那一行不动。
//
// 为什么要守：长文是分批画出来的，屏幕外的段先按估计高度占位（markdown-blocks.ts），图片和图表也是后到的 ——
// 滚过去的那一刻，目标上面的高度还会变。

/** 看到第几段、那一段的顶端离滚动框顶端多远。按段记而不按像素记：重新打开时各段的高度还没量过。 */
interface Place { block: number; offset: number }
/** 退回上一篇时接着看：按打开它的那一步（标签里的 visit、跳转记录里的一项）记。停在最开头的记 null：第一段上面也许还有属性表。没画出来时量不到，也是 null */
const places = new WeakMap<object, Place | null>();
const HOLD_MS = 3000;    // 最多守这么久（目标还没画出来时等它）
const STEADY_MS = 300;   // 连着这么久不用再挪就放开
const ROLLING_MS = 150;  // 上次滚动过去这么久，才算人停下来了
const EDGE = 12;         // 顶上露出来不到半行的，不算在读

/** 当时离滚动框顶端多远、有多高 */
interface Spot { offset: number; height: number }
/** 一段、一个列表项、一行表格：mark 是它的内容（markdown-blocks.ts 的 data-p），only 是当时只有它这一份，after 是排在正在读的那一段后面第几个（前面的是负数） */
interface Unit extends Spot { el: HTMLElement; mark: string; only: boolean; after: number }
/** 正在读的那一行：最上面露出来的最里面一层。width 是量的时候正文多宽；units 先是它所在的那一段，再是上面、下面认得出的各两段 */
interface Line extends Spot { el: Element; width: number; units: Unit[] }
/** 每段内容在正文里有几份 */
type Copies = Map<string, number>;

const topIn = (box: HTMLElement, el: Element) => el.getBoundingClientRect().top - box.getBoundingClientRect().top;

/** 最上面露出来的是第几段 */
function blockAt(box: HTMLElement, blocks: Element[]): number {
  let low = 0, high = blocks.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (topIn(box, blocks[middle]) + blocks[middle].getBoundingClientRect().height > EDGE) high = middle;
    else low = middle + 1;
  }
  return low;
}

function placeOf(box: HTMLElement): Place | null {
  const blocks = [...box.querySelectorAll('.md-block')], block = blockAt(box, blocks);
  return box.clientHeight && box.scrollTop > 0 ? { block, offset: topIn(box, blocks[block]) } : null;
}

function copiesIn(box: HTMLElement): Copies {
  const copies: Copies = new Map();
  for (const { dataset } of box.querySelectorAll<HTMLElement>('[data-p]')) copies.set(dataset.p!, (copies.get(dataset.p!) ?? 0) + 1);
  return copies;
}

const PARTS = '.md-frontmatter, .md-block';
const unitsIn = (part: Element) => [...part.querySelectorAll<HTMLElement>('[data-p]')];
const measure = (box: HTMLElement, el: Element): Spot => ({ offset: topIn(box, el), height: el.getBoundingClientRect().height });
/** own，和它上面、下面认得出的各两段，近的在前 */
function unitsAround(box: HTMLElement, copies: Copies, own: HTMLElement, parts = [...box.querySelectorAll(PARTS)]): Unit[] {
  const part = parts.indexOf(own.closest(PARTS)!), near = parts.slice(Math.max(0, part - 1), part + 2).flatMap(unitsIn), at = near.indexOf(own);
  const units = near.map((el, i) => ({ el, mark: el.dataset.p!, only: copies.get(el.dataset.p!) === 1, after: i - at }));
  return [units[at], ...units.slice(0, at).reverse().filter(unit => unit.only).slice(0, 2), ...units.slice(at + 1).filter(unit => unit.only).slice(0, 2)]
    .map(unit => ({ ...unit, ...measure(box, unit.el) }));
}

/** 停在开头时没有要守的：上面新写的正好看到，重新折行后也还在开头 */
function lineAt(box: HTMLElement, copies: Copies): Line | null {
  if (box.scrollTop <= 0) return null;
  const parts = [...box.querySelectorAll(PARTS)], top = box.getBoundingClientRect().top + EDGE, part = parts[blockAt(box, parts)];
  let el = part;
  if (!el) return null;
  const below = () => [...el.children].find(child => child.getBoundingClientRect().bottom > top && !getComputedStyle(child).display.startsWith('inline'));
  // 列表项自己的字外面没有包着一层：套在它里面的列表还没到顶端，读的就是它自己的字
  for (let next = below(); next && !((el as HTMLElement).dataset.p && next.getBoundingClientRect().top > top); next = below()) el = next;
  const own = el.closest<HTMLElement>('[data-p]') ?? unitsIn(el).at(-1);   // 在一节末尾的空白里、宽表格自己的滚动条上：它的最后一段
  return { el, ...measure(box, el), width: box.clientWidth, units: own ? unitsAround(box, copies, own, parts) : [] };
}

interface Target { el: Element; offset: number }
/** 认出来的一段：unit 是它当时的样子，part 是它现在的节点；el、offset 是要放回原处的，moved 是还差多远 */
interface Known extends Target { unit: Unit; part: HTMLElement; moved: number }
const isSame = ({ el, mark }: Unit) => el.isConnected && el.dataset.p === mark;
/** 折行变了，段的高度也变了：读到它的几成，还是几成 */
const rewrapped = (el: Element, { offset, height }: Spot) => (offset < 0 && height ? offset * el.getBoundingClientRect().height / height : offset);
/**
 * 内容改过以后，正在读的那一段到哪儿去了。一节改过的话，节点整个换掉，或者挪给了别的内容用，只能按内容找；一样的有几份时
 * （每个功能下面都有一条「更新文档」）找到的可能是别处那份，改之前、改之后都只有一份才算数。
 *
 * 只有它一个挪走了就不跟过去（做完了移到「已完成」里的；节点给了别处一样的内容的）：得有另一段跟它一起挪，还在同一屏里。
 * 它自己改了、挪走了、删了，就看上面、下面认得出的两段之间：段数没变，排在同一个位置的就是它，开头不动，短得看不见了就让下面的不动；
 * 少了，也让下面的不动，屏幕上的差不多都在下面；多了，让上面的不动。
 */
function whereNow(box: HTMLElement, line: Line): Known | undefined {
  const [own] = line.units, screen = box.clientHeight, refit = line.width !== box.clientWidth;
  const place = (unit: Unit, part: HTMLElement, spot: Spot = unit, el: Element = part): Known => {
    const offset = refit ? rewrapped(el, spot) : spot.offset;
    return { unit, part, el, offset, moved: topIn(box, el) - offset };
  };
  const known = line.units.flatMap(unit => {
    const same = isSame(unit) ? [unit.el] : unit.only ? [...box.querySelectorAll<HTMLElement>(`[data-p="${unit.mark}"]`)] : [];
    if (same.length !== 1) return [];
    return unit === own && isSame(unit) && line.el.isConnected ? place(unit, unit.el, line, line.el) : place(unit, same[0]);
  });
  const together = (one: Known) => known.some(other => other !== one && other.unit.only && Math.abs(one.moved - other.moved) < screen);
  if (known[0]?.unit === own && together(known[0])) return known[0];
  const above = known.find(({ unit }) => unit.after < 0), below = known.find(({ unit }) => unit.after > 0), next = [...known];
  if (above && below) {
    const all = unitsIn(box), from = all.indexOf(above.part), more = all.indexOf(below.part) - from - (below.unit.after - above.unit.after);
    if (more < 0) next.unshift(below);
    else if (!more) {
      const now = all[from - above.unit.after], { height } = now.getBoundingClientRect();
      next.unshift(refit || own.offset + height > EDGE ? place(own, now) : below);
    }
  }
  return next.find(together)
    ?? (refit ? known : known.filter(({ unit, moved }) => unit.only || Math.abs(moved) < screen).sort((a, b) => Math.abs(a.moved) - Math.abs(b.moved)))[0];
}
/** 还是那一段，也回到了原处：旁边的重新记。位置按该在哪儿记，不按量到的：每次差一点，改得多了越走越偏 */
function renewed(box: HTMLElement, copies: Copies, line: Line, { unit, part, el, offset }: Known): Line | null {
  const rest = topIn(box, el) - offset;
  if (unit !== line.units[0] || Math.abs(rest) >= 1) return null;
  return { el, ...measure(box, el), offset, width: box.clientWidth, units: unitsAround(box, copies, part).map(near => ({ ...near, offset: near.offset - rest })) };
}

type Goal = { anchor: string } | Place | Line;
function locate(box: HTMLElement, goal: Goal): Known | Target | null {
  if ('el' in goal) {
    const { el } = goal;   // 属性表里没有段，只能看节点
    return whereNow(box, goal) ?? (el.isConnected ? { el, offset: rewrapped(el, goal) } : null);
  }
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
  const line = useRef<Line | null>(null), copies = useRef<Copies>(new Map()), width = useRef(0);
  /** 人上次滚动是什么时候；页面自己刚把它挪到哪儿 */
  const rolled = useRef(-Infinity), put = useRef(-1);
  /** 记下正在读的那一行。守着的时候不记：那时的位置是页面自己挪的。宽度刚变、还没回到原处的也不记 */
  const read = useCallback(() => {
    const box = boxRef.current;
    if (box?.clientWidth && box.clientWidth === width.current && !holding.current) line.current = lineAt(box, copies.current);
  }, [boxRef]);

  const settle = useCallback(function follow() {
    const box = boxRef.current, hold = holding.current;
    if (!box || !hold) return;
    const found = locate(box, hold.goal), off = found ? topIn(box, found.el) - found.offset : 0, was = box.scrollTop;
    const now = performance.now();
    if (off) box.scrollTop += off;
    if ('el' in hold.goal && found && 'unit' in found) hold.goal = renewed(box, copies.current, hold.goal, found) ?? hold.goal;
    // 锚点要等：它自己、它下面的可能还没画出来。正在读的那一行不在了，或者滚到头了也够不着，就不用再等
    if ('el' in hold.goal ? Math.abs(off) >= 1 && box.scrollTop !== was : !found || Math.abs(off) >= 1) hold.steady = now;
    cancelAnimationFrame(frame.current);
    if (now > hold.until || now - hold.steady > STEADY_MS) {
      holding.current = null;
      read();
    } else frame.current = requestAnimationFrame(follow);
  }, [boxRef, read]);
  const go = useCallback((goal: Goal) => {
    const now = performance.now();
    holding.current = { goal, until: now + HOLD_MS, steady: now };
    line.current = 'el' in goal ? goal : null;
    settle();
  }, [settle]);

  /** 守着目标就接着守，不然把正在读的那一段挪回原处。Chrome 一量就先自己挪好（滚动锚定），Safari 26 还不会。人还在滚时不挪：iPad 会把惯性掐断 */
  const check = useCallback(() => {
    const box = boxRef.current, was = line.current;
    if (!box?.clientWidth) return;
    if (holding.current) return settle();
    if (was && performance.now() - rolled.current > ROLLING_MS) {
      const found = whereNow(box, was);
      if (found && Math.abs(found.moved) >= 0.5) {
        box.scrollTop = Math.round(box.scrollTop + found.moved);   // Safari 只留整数部分
        put.current = box.scrollTop;
      }
      line.current = found ? renewed(box, copies.current, was, found) : null;
      if (line.current) return;
    }
    read();
  }, [boxRef, settle, read]);
  /** 正文变了一截：长文分批画、文件改了 */
  const grown = useCallback(() => {
    if (!boxRef.current) return;
    copies.current = copiesIn(boxRef.current);
    check();
  }, [boxRef, check]);

  // 用户一动手就放开
  useEffect(() => {
    const box = boxRef.current;
    if (!ready || !box) return undefined;
    const release = () => {
      holding.current = null;
      rolled.current = performance.now();
      read();
    };
    const events = ['wheel', 'pointerdown', 'touchstart', 'keydown'] as const;
    for (const type of events) box.addEventListener(type, release, { passive: true });
    return () => {
      for (const type of events) box.removeEventListener(type, release);
      cancelAnimationFrame(frame.current);
    };
  }, [boxRef, ready, read]);

  // 转屏、分屏、收起旁边的列表、拖分界线：宽度一变正文重新折行，浏览器只认滚了多少像素，会停在隔着几屏的地方，
  // 有滚动锚定的也差出半屏。藏起来的时候宽度是 0，露出来再回到原处。图片和图表后到，只有正文的高度知道
  useEffect(() => {
    const box = boxRef.current;
    if (!ready || !box) return undefined;
    width.current = box.clientWidth;
    copies.current = copiesIn(box);
    read();
    const observer = new ResizeObserver(() => {
      if (box.clientWidth === width.current) return check();
      width.current = box.clientWidth;
      const goal = holding.current?.goal ?? line.current;
      if (width.current && goal) go(goal);
    });
    observer.observe(box);
    observer.observe(box.querySelector('.md-body')!);
    const scrolled = () => {
      if (box.scrollTop === put.current) return;   // 挪的时候记过了。现在再量，同一帧里到的图已经把它推走了
      put.current = -1;
      rolled.current = performance.now();
      read();
    };
    box.addEventListener('scroll', scrolled, { passive: true });
    return () => {
      observer.disconnect();
      box.removeEventListener('scroll', scrolled);
    };
  }, [boxRef, ready, read, go, check]);

  // 离开时记下看到哪。layout effect 的清理跑在节点拆掉之前，还量得到
  const visitRef = useRef(visit);
  useLayoutEffect(() => { visitRef.current = visit; });
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!ready || !box) return undefined;
    return () => {
      if (visitRef.current) places.set(visitRef.current, placeOf(box));
    };
  }, [boxRef, ready]);

  // 换了一篇（或又点了一次链接）：退回来的接着上次看，有锚点滚到锚点，否则回到顶上。自动刷新不经过这里。
  // 用 useLayoutEffect：新文档第一次画出来就已经在位置上；用 useEffect 的话是「先画、稍后再滚」，
  // 这中间用户（或测试）动过的滚动位置会被迟到的归零冲掉（11-29 全量跑测试时负载高，撞上过）。
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!ready || !box) return;
    const place = visitRef.current && places.get(visitRef.current);
    if (visitRef.current) places.delete(visitRef.current);
    // 只是收起来过：正在读的那一行还认得出。place 不如它准：转屏收起时，量的是新的宽度、旧的滚动位置
    const goal = place === undefined ? hash && { anchor: hash } : line.current && locate(box, line.current) ? line.current : place;
    if (goal) go(goal);
    else {
      holding.current = line.current = null;
      box.scrollTop = 0;
    }
  }, [boxRef, ready, hash, seq, go]);

  return { scrollToAnchor: useCallback((anchor: string) => go({ anchor }), [go]), grown };
}
