// 放大看一张图：单指照常滚（外面那个框自己滚，有惯性），双指捏着缩放，点两下放大那一处、再点两下回到开头的大小。
// 放大是把图真的画宽，不是用 transform 拉大：矢量图一直清楚，框也知道能滚多远。捏着的时候才用 transform，松手换成真的宽度。

interface Point { x: number; y: number }
export interface Picture {
  /** 它在文档里的位置和大小 */
  from: DOMRect;
  /** 它自己有多宽 */
  natural: number;
  /** 宽是高的几倍 */
  ratio: number;
  /** 放得再大也清楚 */
  vector: boolean;
  /** 手指点在图上的哪一处（左上角是 0，右下角是 1），那时手指在窗口的哪里 */
  spot: Point;
  at: Point;
}
export interface Opened extends Picture { copy: HTMLImageElement | SVGSVGElement; label: string }

/** 所在的链接，没写地址的不算。流程图里的（mermaid 画的）地址在 xlink:href 上 */
export function linkAt(el: Element): string | null {
  for (let link = el.closest('a'); link; link = link.parentElement!.closest('a')) {
    const href = link.getAttribute('href') || link.getAttribute('xlink:href');
    if (href) return href;
  }
  return null;
}

/** 比这还矮、又没占到半行的是跟着文字走的小图（徽章、表情），点了不放大。扁长的图在手机上也会缩得很矮，它占满一行 */
const IN_THE_LINE_PX = 40;

/** 点中的是哪张图。链接里的归链接，折叠块标题里的归折叠；流程图里插着的小图算流程图的 */
export function pictureAt({ target, clientX: x, clientY: y }: MouseEvent): Opened | null {
  if (!(target instanceof Element) || linkAt(target) || target.closest('summary')) return null;
  const shown = target.closest<SVGSVGElement>('.md-mermaid[data-mermaid=ok] > svg') ?? target.closest<HTMLImageElement>('.md-body img');
  if (!shown) return null;
  const from = shown.getBoundingClientRect(), image = shown instanceof HTMLImageElement ? shown : null;
  if (image && !image.naturalWidth) return null;   // 还没下载好，或者坏了
  if (from.height < IN_THE_LINE_PX && from.width < shown.closest('.md-body')!.clientWidth / 2) return null;
  return {
    from, natural: image?.naturalWidth ?? ((shown as SVGSVGElement).viewBox.baseVal.width || from.width),
    ratio: image ? image.naturalWidth / image.naturalHeight : from.width / from.height,
    vector: !image || /^data:image\/svg|\.svg(\?|$)/i.test(image.src),
    at: { x, y }, spot: { x: (x - from.left) / from.width, y: (y - from.top) / from.height },
    copy: shown.cloneNode(true) as typeof shown, label: image?.alt ?? '',
  };
}

const LARGER = 2.5;   // 点两下放大几倍

/**
 * 开头、最小、最大各多宽。开头整张看得见，又不把图撑糊（矢量图最多到一倍半）。
 * 流程图整张放进去字比文档里还小、别的图成了长长的一条（不到文档里的一半），就改成撑满窄的那一边，滑着看。
 * 最大的只看图自己：转屏以后已经放大的不用变
 */
export function widthsFor({ from, natural, ratio, vector }: Omit<Picture, 'spot' | 'at'>, room: { width: number; height: number }) {
  const clear = vector ? natural * 1.5 : natural;
  const whole = Math.min(room.width, room.height * ratio), filled = Math.max(room.width, room.height * ratio);
  const opening = whole < from.width * (vector ? 1 : .5) ? Math.max(from.width, Math.min(filled, clear)) : Math.min(whole, Math.max(from.width, clear));
  return { opening, least: Math.min(whole, opening), most: LARGER * Math.max(from.width, clear) };
}

const DOUBLE_MS = 350, DOUBLE_PX = 30, STILL_PX = 10;
const near = (a: Point, b: Point, far: number) => Math.hypot(a.x - b.x, a.y - b.y) < far;
const centre = ({ left, top, width, height }: DOMRect): Point => ({ x: left + width / 2, y: top + height / 2 });
const sameSize = (a: DOMRect, b: DOMRect) => a.width === b.width && a.height === b.height;
/** 最后落下的两个手指：也许有个大拇指一直搁在边上 */
const fingers = (touches: TouchList) => {
  const [a, b] = [...touches].slice(-2) as [Touch, Touch];
  return { at: { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 }, distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) };
};

/**
 * box 是能滚的框，holder 是里面占地方的那一格，图在它里面。返回撤掉的函数。
 * 挪、缩、动画都只动图，不动 holder：旧的 iOS（26.2 以前）按变形以后的大小算能滚多远，动 holder 会把滚好的位置收回去
 */
export function enlarge(box: HTMLElement, holder: HTMLElement, picture: Opened): () => void {
  const { copy: image, ratio } = picture;
  const room = () => {
    const { paddingTop, paddingRight, paddingBottom, paddingLeft } = getComputedStyle(box);
    return { width: box.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight), height: box.clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom) };
  };
  let widths = widthsFor(picture, room()), width = widths.opening;
  const openedWhole = widths.opening === widths.least;
  const within = (wanted: number) => Math.min(widths.most, Math.max(widths.least, wanted));
  const spotAt = ({ x, y }: Point, { left, top, width, height } = holder.getBoundingClientRect()): Point => ({ x: (x - left) / width, y: (y - top) / height });
  /** 让图看上去在这个地方、这么宽 */
  const shownAt = (left: number, top: number, wide: number, place = holder.getBoundingClientRect()) => `translate(${left - place.left}px, ${top - place.top}px) scale(${wide / place.width})`;

  let view = box.getBoundingClientRect(), middle: Point, moving: Animation | undefined;
  /** 记着正中是图上的哪一处。窗口变了再量就晚了，浏览器已经把滚动收回到新的范围里 */
  const look = () => { middle = spotAt(centre(view)); };
  const onScroll = () => { if (sameSize(box.getBoundingClientRect(), view)) look(); };

  /** 画成这么宽，图上的 spot 落在窗口的 at（滚不到那么远就到边为止）。from：从现在看得见的样子过去 */
  function draw(wanted: number, spot: Point, at: Point, from?: DOMRect) {
    moving?.cancel();
    width = within(wanted);
    Object.assign(holder.style, { width: `${width}px`, height: `${width / ratio}px` });
    image.style.transform = '';
    const now = holder.getBoundingClientRect();
    box.scrollLeft += now.left + spot.x * now.width - at.x;
    box.scrollTop += now.top + spot.y * now.height - at.y;
    look();
    if (!from || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    moving = image.animate([{ transform: shownAt(from.left, from.top, from.width) }, { transform: 'none' }], { duration: 200, easing: 'ease-out' });
  }

  /** 捏着：图上的 spot 跟着两指中间走，每像素的指距是多宽（scale） */
  let pinch: { spot: Point; scale: number; at: Point; wanted: number; place: DOMRect } | null = null;
  let finger: Point | null = null;   // 捏完先松开一个，剩下那个接着拖：浏览器从这几个手指里已经不滚了
  /** 多了、少了一个手指，都从现在的样子接着捏 */
  function hold(touches: TouchList) {
    const { at, distance } = fingers(touches), now = image.getBoundingClientRect();
    image.style.transform = shownAt(now.left, now.top, now.width);
    moving?.cancel();
    pinch = { spot: spotAt(at, now), scale: now.width / distance, at, wanted: now.width, place: holder.getBoundingClientRect() };
    finger = null;
  }
  const onTouchStart = (e: TouchEvent) => {
    if (e.touches.length < 2 || !e.cancelable) return;   // 已经在滚了，浏览器不让接手
    e.preventDefault();
    hold(e.touches);
  };
  const onTouchMove = (e: TouchEvent) => {
    if (!pinch && !finger) return;
    e.preventDefault();
    if (pinch) {
      const { spot, scale, place } = pinch, { at, distance } = fingers(e.touches), wide = within(scale * distance);
      Object.assign(pinch, { at, wanted: wide });
      image.style.transform = shownAt(at.x - spot.x * wide, at.y - spot.y * wide / ratio, wide, place);
    } else if (finger) {
      const { clientX: x, clientY: y } = e.touches[0]!;
      box.scrollBy(finger.x - x, finger.y - y);
      finger = { x, y };
    }
  };
  const onTouchEnd = (e: TouchEvent) => {
    const [left] = e.touches;
    if (!pinch) { if (!left) finger = null; return; }
    if (e.touches.length > 1) { hold(e.touches); return; }
    const { wanted, spot, at } = pinch;
    pinch = null;
    draw(wanted, spot, at, image.getBoundingClientRect());
    finger = left ? { x: left.clientX, y: left.clientY } : null;
  };

  // 点两下数的是手指（鼠标）抬起来几次，不数 click：iOS 要等页面闲下来才把 click 发过来，只记得住一个，点得快时前一个就没了
  let down: Point | null = null, last = { time: -DOUBLE_MS, x: 0, y: 0 };
  const onPointerDown = (e: PointerEvent) => { down = e.isPrimary && e.button === 0 ? { x: e.clientX, y: e.clientY } : null; };
  const onPointerUp = (e: PointerEvent) => {
    const at = { x: e.clientX, y: e.clientY }, tapped = down && near(at, down, STILL_PX);
    down = null;
    if (!tapped) return;
    const again = e.timeStamp - last.time < DOUBLE_MS && near(at, last, DOUBLE_PX);
    last = { ...at, time: again ? -DOUBLE_MS : e.timeStamp };
    if (!again) return;
    const now = image.getBoundingClientRect(), { x, y } = spotAt(at, now), inside = (part: number) => Math.min(1, Math.max(0, part));
    draw(width > widths.opening + 1 ? widths.opening : widths.opening * LARGER, { x: inside(x), y: inside(y) }, at, now);
  };

  draw(width, picture.spot, picture.at, picture.from);
  // 转屏、分屏窗口变了大小：整张看着的还是整张，已经放大的不变，正中看着的还在正中
  const resized = new ResizeObserver(() => {
    const now = box.getBoundingClientRect();
    if (sameSize(now, view)) return;   // 刚打开也会来一次
    view = now;
    const follows = (['opening', 'least'] as const).find(size => width === widths[size]);
    widths = widthsFor(picture, room());
    if (openedWhole) widths.opening = widths.least;
    if (!pinch) draw(follows ? widths[follows] : width, middle, centre(view));
  });
  resized.observe(box);
  const active = { passive: false };
  box.addEventListener('scroll', onScroll);
  box.addEventListener('touchstart', onTouchStart, active);
  box.addEventListener('touchmove', onTouchMove, active);
  box.addEventListener('touchend', onTouchEnd);
  box.addEventListener('touchcancel', onTouchEnd);
  box.addEventListener('pointerdown', onPointerDown);
  box.addEventListener('pointerup', onPointerUp);
  return () => {
    resized.disconnect();
    box.removeEventListener('scroll', onScroll);
    box.removeEventListener('touchstart', onTouchStart);
    box.removeEventListener('touchmove', onTouchMove);
    box.removeEventListener('touchend', onTouchEnd);
    box.removeEventListener('touchcancel', onTouchEnd);
    box.removeEventListener('pointerdown', onPointerDown);
    box.removeEventListener('pointerup', onPointerUp);
  };
}
