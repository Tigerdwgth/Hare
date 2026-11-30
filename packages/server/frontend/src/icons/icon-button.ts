import type { CSSProperties } from 'react';

/**
 * 纯图标按钮的外框：28 × 28 的点击区、图标居中。颜色、底色、边框仍由各按钮按主题给
 * （常态 T.textMuted，悬停 / 按下 / 键盘焦点由所在页面的 .sidebar-btn / .view-pill 样式管，激活态用 T.accent）。
 * 手机上（≤ 768px）Dashboard 的全局样式把按钮撑到 44 × 44，这里不用管。
 */
export const ICON_BUTTON_BOX = {
  width: '28px', height: '28px', padding: 0,
  display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
} as const satisfies CSSProperties;
