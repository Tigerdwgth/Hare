/** 分隔条（role=separator）上按一下方向键挪多少像素 */
export const RESIZE_KEY_STEP = 16;

/**
 * 分隔条上的 ←/→：返回「变宽」方向上的像素数（负数 = 变窄），别的键返回 0。
 * widerKey：侧栏的分隔条在右边缘，→ 变宽；文档面板的在左边缘，← 变宽。带修饰键的不算（留给系统 / 快捷键）。
 */
export function resizeKeyDelta(e: { key: string; altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }, widerKey: 'ArrowLeft' | 'ArrowRight'): number {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return 0;
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return 0;
  return e.key === widerKey ? RESIZE_KEY_STEP : -RESIZE_KEY_STEP;
}
