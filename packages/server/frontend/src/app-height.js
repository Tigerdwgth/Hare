// 可视高度校准：把真实可视高度写进 CSS 变量 --app-height。
//
// 平板/手机浏览器的地址栏、底部工具栏会实时改变真实可视高度，100vh 量的是「布局视口」、
// 100dvh 在部分内核里也跟不上工具栏的收放，页面会比可视区域矮一截，底部露白条。
// visualViewport.height 是唯一跟手的量法（软键盘弹出时它也会缩，终端布局因此不会被键盘盖住）。
//
// 但它量的是「缩放之后看得见的那一块」：页面被捏合放大（触控板双指捏合、双指轻点的智能缩放、
// 手机上双指放大）到 scale 倍时，它只剩 1/scale。直接拿来当页面高度，页面就缩成原来的 1/scale，
// 而布局视口没变 —— 下面空出一截露出白底，整页还能上下拖（11-15 桌面版复现：放大 1.25 倍，
// 860 高的窗口里页面只剩 688）。乘回 scale 才是「不缩放时的可视高度」：软键盘照样算得进去，
// 缩放则只是放大镜，不改版面。
//
// 桌面版入口（src/main.jsx）与手机版入口（src/mobile/main.jsx）共用这一份，
// 两个页面的 html/body/#root 都按 var(--app-height) 撑高（见各自的 html）。

/**
 * 装上校准并立即执行一次。
 * @param {Window} [win] 注入用；默认当前窗口。
 * @returns {() => void} 卸载函数（摘掉全部监听）
 */
export function installAppHeightSync(win = window) {
  const doc = win.document;
  const sync = () => {
    const vv = win.visualViewport;
    const h = vv ? vv.height * vv.scale : win.innerHeight;
    doc.documentElement.style.setProperty('--app-height', `${h}px`);
    // 页面本来就和可视区一样高，没有可滚的内容；iPad / iPhone 的 Safari 在软键盘（或外接键盘时的快捷栏）
    // 弹出时仍会把整页往上推一截，让获焦的输入框「露出来」—— 页面已经缩到键盘上沿了，推上去的那截
    // 下面空着，露出 html 的底色，就是输入时底部冒出来的白条。没缩放时把它推回原位。
    // 缩放（scale > 1）时不碰：那时的偏移是用户在拖放大镜。
    if ((!vv || vv.scale <= 1) && (win.scrollY || win.scrollX)) win.scrollTo(0, 0);
  };
  // 旋转屏幕时 resize 先到、尺寸还是旧的，隔一帧再量一次才是转完之后的值
  const onOrientationChange = () => win.setTimeout(sync, 100);

  sync();
  win.addEventListener('resize', sync);
  win.addEventListener('orientationchange', onOrientationChange);
  win.visualViewport?.addEventListener('resize', sync);
  // 软键盘弹出后页面会被上推，visualViewport 只发 scroll 不发 resize
  win.visualViewport?.addEventListener('scroll', sync);
  win.addEventListener('scroll', sync);

  return () => {
    win.removeEventListener('resize', sync);
    win.removeEventListener('scroll', sync);
    win.removeEventListener('orientationchange', onOrientationChange);
    win.visualViewport?.removeEventListener('resize', sync);
    win.visualViewport?.removeEventListener('scroll', sync);
  };
}
