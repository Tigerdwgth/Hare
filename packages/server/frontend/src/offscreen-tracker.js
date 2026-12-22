// 拖动会话 / 文件夹时，碰撞检测要量放置目标的实时位置（放置条挂出来、列表重排后，dnd-kit 缓存的位置会过时）。
// 几百个会话行每次 pointermove 都 getBoundingClientRect，布局读取就成了拖动卡顿的大头。
// 这里按滚动区记下哪些目标已确知在可视范围外（含上下各一段余量），碰撞检测跳过它们；
// 还没收到相交结果的（刚挂出来的放置条、拖动刚开始那一下）照常量。
const MARGIN = '200px 0px';

/** @param {Element} root 滚动区 */
export function createOffscreenTracker(root) {
  const offscreen = new WeakSet();
  const observed = new WeakSet();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) offscreen.delete(entry.target);
      else offscreen.add(entry.target);
    }
  }, { root, rootMargin: MARGIN });
  return {
    /** 这个节点是否确知在可视范围外；第一次见到的节点顺便开始观察 */
    isOffscreen(node) {
      if (!observed.has(node)) {
        observed.add(node);
        observer.observe(node);
        return false;
      }
      return offscreen.has(node);
    },
    disconnect: () => observer.disconnect(),
  };
}
