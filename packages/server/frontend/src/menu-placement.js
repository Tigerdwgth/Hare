// 弹出菜单在视口里的落点（目录页 ▶ 启动菜单用）。单独成文件：组件文件只导出组件，热更新才不失效。

// 菜单与视口边缘、与 ▶ 按钮之间留的空隙（px）
const MENU_GAP = 4;
const VIEWPORT_MARGIN = 8;

/**
 * 启动菜单放哪儿：默认贴在 ▶ 按钮下方、左边与按钮对齐；横向超出视口就往回推，
 * 下方放不下就翻到按钮上方。纯函数，便于单测。
 * @param {{left:number, right:number, top:number, bottom:number}} anchor ▶ 按钮的视口坐标
 * @param {{width:number, height:number}} menu 菜单自身尺寸
 * @param {{width:number, height:number}} viewport 视口尺寸
 * @returns {{left:number, top:number}} 菜单左上角的视口坐标（position: fixed 用）
 */
export function placeLaunchMenu(anchor, menu, viewport) {
  const maxLeft = viewport.width - menu.width - VIEWPORT_MARGIN;
  const left = Math.max(VIEWPORT_MARGIN, Math.min(anchor.left, maxLeft));
  const below = anchor.bottom + MENU_GAP;
  const fitsBelow = below + menu.height <= viewport.height - VIEWPORT_MARGIN;
  const above = anchor.top - MENU_GAP - menu.height;
  const top = fitsBelow || above < VIEWPORT_MARGIN ? Math.max(VIEWPORT_MARGIN, Math.min(below, viewport.height - menu.height - VIEWPORT_MARGIN)) : above;
  return { left, top };
}
