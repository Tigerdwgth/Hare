// app 让页面铺满整块屏幕（状态栏收起、底部手势条透明）时，报来四边要避开多少。
// 页面各处用的是 mobile.html 里的 --safe-*，浏览器里它们来自 env()，这里换成 app 给的数。
import type { Edges } from './host';

/** 标题与摄像头之间留的空 */
const GAP = 8;

/**
 * 顶栏放在摄像头那一行：摄像头在中间时标题到它左边为止，在角上时整条顶栏让到另一侧。
 * 缺口宽过屏幕三分之一（老式刘海）时两边放不下，顶栏还在它下面。
 */
export function applyEdges({ top, right, bottom, left, hole }: Edges, width = window.innerWidth) {
  const { style } = document.documentElement;
  const beside = !hole || hole.right - hole.left > width / 3 ? null
    : (hole.left + hole.right) / 2 < width / 3 ? { '--header-left': hole.right }
    : (hole.left + hole.right) / 2 > width * 2 / 3 ? { '--header-right': width - hole.left }
    : { '--header-title': hole.left - GAP, '--header-quota': 0 };
  const values: Record<string, number | undefined> = {
    '--safe-top': top, '--safe-right': right, '--safe-bottom': bottom, '--safe-left': left,
    '--header-top': beside ? 0 : undefined, '--header-left': undefined, '--header-right': undefined,
    '--header-title': undefined, '--header-quota': undefined, ...beside,
  };
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) style.removeProperty(name);
    else style.setProperty(name, `${value}px`);
  }
}
