// app 让页面铺满整块屏幕（状态栏收起、底部手势条透明）时，报来四边要避开多少。
// 页面各处用的是 mobile.html 里的 --safe-*，浏览器里它们来自 env()，这里换成 app 给的数。
import { HALVES_GAP, onTablet } from '../mobile/tablet-halves';
import type { Edges } from './host';

/** 标题与摄像头之间留的空 */
const GAP = 8;

interface Hole { left: number; right: number }
/** 顶栏怎么让开摄像头，都从它自己的左右边算起。title / after：标题到哪儿为止，右边的从哪儿接着排；quota：额度图标的那一格不用再让 */
interface Beside { left?: number; right?: number; title?: number; after?: number; quota?: number }

/**
 * 从 from 起、宽 width 的一条顶栏放在摄像头那一行：摄像头在中间时标题到它左边为止，右边的从它后面接着排，
 * 在角上时整条顶栏让到另一侧；不在它上面时是空的。缺口宽过它的三分之一（老式刘海）时两边放不下，是 null：顶栏还在缺口下面。
 */
function around(hole: Hole | null | undefined, from: number, width: number): Beside | null {
  const left = Math.max((hole?.left ?? 0) - from, 0), right = Math.min((hole?.right ?? 0) - from, width);
  if (right <= left) return {};
  if (right - left > width / 3) return null;
  const middle = (left + right) / 2;
  return middle < width / 3 ? { left: right }
    : middle > width * 2 / 3 ? { right: width - left }
    : { title: left - GAP, after: right + GAP, quota: 0 };
}

function layOut({ top, right, bottom, left, hole }: Edges) {
  // app 刚打开时第一次加载，页面排版前 innerWidth 是桌面网页的默认宽度（980），中间的摄像头会被当成在左边
  const width = Math.min(window.innerWidth, window.screen.width), half = (width - HALVES_GAP) / 2;
  const beside = hole ? around(hole, 0, width) : null;
  // 平板左右分屏时两半各有一条顶栏，各自让开摄像头（mobile.html 按哪一半取用）
  const [onLeft, onRight] = onTablet() ? [around(hole, 0, half), around(hole, width - half, half)] : [];
  const values: Record<string, number | undefined> = {
    '--safe-top': top, '--safe-right': right, '--safe-bottom': bottom, '--safe-left': left,
    '--header-top': beside ? 0 : undefined,
    '--header-left': beside?.left, '--header-right': beside?.right, '--header-title': beside?.title, '--header-after': beside?.after, '--header-quota': beside?.quota,
    '--header-left-of-left': onLeft?.left, '--header-right-of-left': onLeft?.right, '--header-title-of-left': onLeft?.title,
    '--header-after-of-left': onLeft?.after, '--header-quota-of-left': onLeft?.quota,
    '--header-left-of-right': onRight?.left, '--header-right-of-right': onRight?.right, '--header-title-of-right': onRight?.title,
    '--header-after-of-right': onRight?.after, '--header-quota-of-right': onRight?.quota,
  };
  const root = document.documentElement;
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) root.style.removeProperty(name);
    else root.style.setProperty(name, `${value}px`);
  }
  root.toggleAttribute('data-camera-between', beside?.after !== undefined);
  root.toggleAttribute('data-camera-between-left', onLeft?.after !== undefined);
  root.toggleAttribute('data-camera-between-right', onRight?.after !== undefined);
}

let latest: Edges | undefined;

/** 宽度之后还会变（第一次排版、转屏、分屏），变了按最后收到的那一份重算 */
export function applyEdges(edges: Edges) {
  if (!latest) window.addEventListener('resize', () => layOut(latest!));
  latest = edges;
  layOut(edges);
}
