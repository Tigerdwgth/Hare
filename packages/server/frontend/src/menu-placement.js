// 弹出菜单在视口里的落点（目录页 ▶ 启动菜单、会话 / 文件夹右键菜单用）。单独成文件：组件文件只导出组件，热更新才不失效。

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

/**
 * 右键菜单放哪儿：左上角贴着点击处；右边 / 下边放不下就往回推，推到顶也不越过视口的左 / 上边缘。
 * menu 是菜单**实际显示出来**的尺寸（已经被它自己的 max-height 截过、里面自己滚），
 * 不是「条数 × 行高」—— 那个估法在文件夹一多时会把整个菜单推到视口上方（2026-11-30 修）。
 * @param {{x:number, y:number}} point 右键处的视口坐标
 * @param {{width:number, height:number}} menu 菜单自身尺寸
 * @param {{width:number, height:number}} viewport 视口尺寸
 * @returns {{left:number, top:number}}
 */
export function placeContextMenu(point, menu, viewport) {
  const maxLeft = viewport.width - menu.width - VIEWPORT_MARGIN;
  const maxTop = viewport.height - menu.height - VIEWPORT_MARGIN;
  return {
    left: Math.max(VIEWPORT_MARGIN, Math.min(point.x, maxLeft)),
    top: Math.max(VIEWPORT_MARGIN, Math.min(point.y, maxTop)),
  };
}

/**
 * 子菜单放哪儿：默认贴在父菜单那一项的右边、顶边对齐；右边放不下就翻到那一项的左边；
 * 下边放不下就往上推，推到顶也不越过视口上边缘。
 * @param {{left:number, right:number, top:number}} anchor 父菜单里展开子菜单的那一项的视口坐标
 * @param {{width:number, height:number}} menu 子菜单自身尺寸（已经被它的 max-height 截过）
 * @param {{width:number, height:number}} viewport 视口尺寸
 * @returns {{left:number, top:number}}
 */
export function placeSubmenu(anchor, menu, viewport) {
  const right = anchor.right + MENU_GAP;
  const left = right + menu.width <= viewport.width - VIEWPORT_MARGIN ? right : anchor.left - MENU_GAP - menu.width;
  return {
    left: Math.max(VIEWPORT_MARGIN, left),
    top: Math.max(VIEWPORT_MARGIN, Math.min(anchor.top - 4, viewport.height - menu.height - VIEWPORT_MARGIN)),
  };
}
