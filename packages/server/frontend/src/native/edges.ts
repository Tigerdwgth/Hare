// app 让页面铺满整块屏幕（状态栏收起、底部手势条透明）时，报来四边要避开多少。
// 页面各处用的是 mobile.html 里的 --safe-*，浏览器里它们来自 env()，这里换成 app 给的数。
import type { Edges } from './host';

/** 标题与摄像头之间留的空 */
const GAP = 8;

/**
 * 顶栏放在摄像头那一行：摄像头在中间时标题到它左边为止，右边的从它后面接着排（--header-after），在角上时整条顶栏让到另一侧。
 * 缺口宽过屏幕三分之一（老式刘海）时两边放不下，顶栏还在它下面。
 */
function layOut({ top, right, bottom, left, hole }: Edges) {
  // app 刚打开时第一次加载，页面排版前 innerWidth 是桌面网页的默认宽度（980），中间的摄像头会被当成在左边
  const width = Math.min(window.innerWidth, window.screen.width);
  const { style } = document.documentElement;
  const beside = !hole || hole.right - hole.left > width / 3 ? null
    : (hole.left + hole.right) / 2 < width / 3 ? { '--header-left': hole.right }
    : (hole.left + hole.right) / 2 > width * 2 / 3 ? { '--header-right': width - hole.left }
    : { '--header-title': hole.left - GAP, '--header-after': hole.right + GAP, '--header-quota': 0 };
  const values: Record<string, number | undefined> = {
    '--safe-top': top, '--safe-right': right, '--safe-bottom': bottom, '--safe-left': left,
    '--header-top': beside ? 0 : undefined, '--header-left': undefined, '--header-right': undefined,
    '--header-title': undefined, '--header-after': undefined, '--header-quota': undefined, ...beside,
  };
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) style.removeProperty(name);
    else style.setProperty(name, `${value}px`);
  }
  document.documentElement.toggleAttribute('data-camera-between', !!beside && '--header-after' in beside);
}

let latest: Edges | undefined;

/** 宽度之后还会变（第一次排版、转屏、分屏），变了按最后收到的那一份重算 */
export function applyEdges(edges: Edges) {
  if (!latest) window.addEventListener('resize', () => layOut(latest!));
  latest = edges;
  layOut(edges);
}
