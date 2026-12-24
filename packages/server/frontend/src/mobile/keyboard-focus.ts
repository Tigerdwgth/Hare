// 用户收起软键盘后，输入框还占着焦点；Android 会在下一次触摸结束时又把键盘弹出来，哪怕那只是滚动了一下终端。
// 所以键盘收起时让输入框一起失去焦点（iOS 自己就是这样做的），要接着打字就再点一下。

/** 可视高度少了这么多才算软键盘开着：地址栏收放只有五六十像素 */
const KEYBOARD_MIN_PX = 120;

/** @returns 停止照看的函数 */
export function blurWhenKeyboardCloses(viewport: VisualViewport | null = window.visualViewport): () => void {
  if (!viewport) return () => {};
  let { width, height: full } = viewport;
  let open = false;
  const onResize = () => {
    // 双指放大时可视高度也变小；切到后台时键盘由系统收起，回来会自己还原
    if (viewport.scale > 1 || document.visibilityState === 'hidden') return;
    if (viewport.width !== width) ({ width, height: full } = viewport);   // 转了屏
    full = Math.max(full, viewport.height);
    const now = full - viewport.height > KEYBOARD_MIN_PX;
    if (open && !now) {
      const focused = document.activeElement;
      if (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) focused.blur();
    }
    open = now;
  };
  viewport.addEventListener('resize', onResize);
  return () => viewport.removeEventListener('resize', onResize);
}
