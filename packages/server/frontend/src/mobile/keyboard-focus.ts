// 软键盘开合时照看正在写的那个输入框。整个手机页面只装一次（MobileShell），管所有的输入框：终端、搜索、项目页。
// 收起后输入框还占着焦点；Android 会在下一次触摸结束时又把键盘弹出来，哪怕那只是滚动了一下。
// 所以键盘收起时让输入框一起失去焦点（iOS 自己就是这样做的），要接着打字就再点一下。
//
// 在 <html> 上记两件事，给样式用（mobile.html、account-quota.css）：
//   data-keyboard  软键盘开着。在终端里打字的话值是 terminal，一直到键盘收起
//   data-low       横着又矮：横过来的手机、矮窗口、横着在终端里打字的平板。在列表里搜索的平板不算：
//                  顶栏一收，搜索框就从手指底下挪走了

/** 可视高度少了这么多才算软键盘开着：地址栏收放、外接键盘时的快捷栏只有五六十像素 */
const KEYBOARD_MIN_PX = 120;
const LOW_PX = 550;

/** @returns 停止照看的函数 */
export function followKeyboard(viewport: VisualViewport | null = window.visualViewport): () => void {
  if (!viewport) return () => {};
  const root = document.documentElement;
  let { width, height: full } = viewport;   // full：键盘收着时的高度
  let open = false;
  const mark = () => {
    if (!open) root.removeAttribute('data-keyboard');
    else if (root.dataset.keyboard !== 'terminal') root.dataset.keyboard = document.activeElement!.closest('.mobile-terminal') ? 'terminal' : '';
    const height = root.dataset.keyboard === 'terminal' ? viewport.height : full;
    root.toggleAttribute('data-low', width > height && height <= LOW_PX);
  };
  const onResize = () => {
    // 双指放大时可视高度也变小；切到后台时键盘由系统收起，回来会自己还原
    if (viewport.scale > 1 || document.visibilityState === 'hidden') return;
    const focused = document.activeElement, field = (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) && focused;
    // 转了屏；没在打字时变矮的是窗口自己：拖矮了，或者系统把屏幕分给了两个应用
    if (viewport.width !== width || !(open || field || focused instanceof HTMLIFrameElement)) ({ width, height: full } = viewport);
    full = Math.max(full, viewport.height);
    const now = full - viewport.height > KEYBOARD_MIN_PX;
    if (!now && open && field) field.blur();
    open = now;
    mark();
  };
  mark();
  viewport.addEventListener('resize', onResize);
  document.addEventListener('focusin', mark);
  return () => {
    viewport.removeEventListener('resize', onResize);
    document.removeEventListener('focusin', mark);
  };
}
