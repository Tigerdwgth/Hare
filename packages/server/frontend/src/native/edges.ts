// app 让页面铺满整块屏幕（状态栏收起、底部手势条透明）时，报来四边要避开多少。
// 页面各处用的是 mobile.html 里的 --safe-*，浏览器里它们来自 env()，这里换成 app 给的数。
import { COLUMN_PX, HALVES_GAP, onTablet } from '../mobile/tablet-halves';
import type { Edges } from './host';

const LIST_COLUMN = 'data-list-column';   // mobile/list-column.ts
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
  const root = document.documentElement, column = root.hasAttribute(LIST_COLUMN);
  // app 刚打开时第一次加载，页面排版前 innerWidth 是桌面网页的默认宽度（980），中间的摄像头会被当成在左边
  const beside = hole ? around(hole, 0, Math.min(window.innerWidth, window.screen.width)) : null;
  // 大平板左边站着会话列表时，它右边那一块里的顶栏从那一块的边算起；盖满整个窗口的设置、迁移不在那一块里
  const from = column ? left + COLUMN_PX : 0, width = (column ? window.innerWidth : Math.min(window.innerWidth, window.screen.width)) - from, half = (width - HALVES_GAP) / 2;
  const inStage = column && hole ? around(hole, from, width) : undefined;
  // 平板左右分屏时两半各有一条顶栏，各自让开摄像头（mobile.html 按哪一半取用）
  const [onLeft, onRight] = onTablet() ? [around(hole, from, half), around(hole, from + width - half, half)] : [];
  const values: Record<string, number | undefined> = {
    '--safe-top': top, '--safe-right': right, '--safe-bottom': bottom, '--safe-left': left,
    '--header-top': beside ? 0 : undefined, '--header-top-of-stage': inStage ? 0 : undefined,
    '--column-top': column && hole && hole.left >= from ? 0 : undefined,   // 摄像头不在列表上面：列表和右边的顶栏一样，从最上面开始
    '--header-left': beside?.left, '--header-right': beside?.right, '--header-title': beside?.title, '--header-after': beside?.after, '--header-quota': beside?.quota,
    '--header-left-of-stage': inStage?.left, '--header-right-of-stage': inStage?.right, '--header-title-of-stage': inStage?.title, '--header-after-of-stage': inStage?.after, '--header-quota-of-stage': inStage?.quota,
    '--header-left-of-left': onLeft?.left, '--header-right-of-left': onLeft?.right, '--header-title-of-left': onLeft?.title, '--header-after-of-left': onLeft?.after, '--header-quota-of-left': onLeft?.quota,
    '--header-left-of-right': onRight?.left, '--header-right-of-right': onRight?.right, '--header-title-of-right': onRight?.title, '--header-after-of-right': onRight?.after, '--header-quota-of-right': onRight?.quota,
  };
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) root.style.removeProperty(name);
    else root.style.setProperty(name, `${value}px`);
  }
  root.toggleAttribute('data-camera-between', (column ? inStage : beside)?.after !== undefined);
  root.toggleAttribute('data-camera-between-left', onLeft?.after !== undefined);
  root.toggleAttribute('data-camera-between-right', onRight?.after !== undefined);
}

let latest: Edges | undefined;

/** 宽度之后还会变（第一次排版、转屏、分屏，左边那一列站出来、收起来），变了按最后收到的那一份重算 */
export function applyEdges(edges: Edges) {
  if (!latest) {
    window.addEventListener('resize', () => layOut(latest!));
    new MutationObserver(() => layOut(latest!)).observe(document.documentElement, { attributeFilter: [LIST_COLUMN] });
  }
  latest = edges;
  layOut(edges);
}
