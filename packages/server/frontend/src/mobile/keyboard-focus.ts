// 软键盘开合时照看正在写的那个输入框。整个手机页面只装一次（MobileShell），管所有的输入框：终端、搜索、项目页、回答问题。
// 收起后输入框还占着焦点；Android 会在下一次触摸结束时又把键盘弹出来，哪怕那只是滚动了一下。
// 所以键盘收起时让输入框一起失去焦点（iOS 自己就是这样做的），要接着打字就再点一下。
// 弹出后问题区变矮，正在写的回答可能被裁在外面，把它滚回来；别处的输入框不用管。

/** 可视高度少了这么多才算软键盘开着：地址栏收放只有五六十像素 */
const KEYBOARD_MIN_PX = 120;

/** @returns 停止照看的函数 */
export function followKeyboard(viewport: VisualViewport | null = window.visualViewport): () => void {
  if (!viewport) return () => {};
  let { width, height: full } = viewport;
  let open = false;
  const onResize = () => {
    // 双指放大时可视高度也变小；切到后台时键盘由系统收起，回来会自己还原
    if (viewport.scale > 1 || document.visibilityState === 'hidden') return;
    if (viewport.width !== width) ({ width, height: full } = viewport);   // 转了屏
    full = Math.max(full, viewport.height);
    const now = full - viewport.height > KEYBOARD_MIN_PX;
    document.documentElement.toggleAttribute('data-keyboard', now);   // 样式用：mobile.html
    const focused = document.activeElement;
    if (now && focused?.closest('[data-question-dock]')) focused.scrollIntoView({ block: 'nearest' });
    if (!now && open && (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement)) focused.blur();
    open = now;
  };
  viewport.addEventListener('resize', onResize);
  return () => viewport.removeEventListener('resize', onResize);
}
