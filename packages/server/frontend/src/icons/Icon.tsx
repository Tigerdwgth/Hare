import type { CSSProperties } from 'react';
import { ICON_PATHS, type IconName } from './icon-paths';

/** 统一线宽（24 画板上的单位；16 像素显示时约 1.2 像素） */
export const ICON_STROKE = 1.75;

export interface IconProps {
  name: IconName;
  /** 边长，像素或任意 CSS 长度（如 '1em'），默认 16 */
  size?: number | string;
  /** 少数需要加粗的地方（如很小的徽标）才改 */
  strokeWidth?: number;
  className?: string;
  style?: CSSProperties;
}

/**
 * 线性图标：内联 SVG，颜色跟随文字（stroke="currentColor"），所以按钮的 color 决定图标颜色。
 * 永远是装饰：aria-hidden，名字由所在按钮的 aria-label / title / 旁边的文字给。
 */
export function Icon({ name, size = 16, strokeWidth = ICON_STROKE, className, style }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24" width={size} height={size}
      fill="none" stroke="currentColor" strokeWidth={strokeWidth}
      strokeLinecap="round" strokeLinejoin="round"
      aria-hidden="true" focusable="false" data-icon={name}
      className={className}
      style={{ display: 'block', flexShrink: 0, ...style }}
    >
      {ICON_PATHS[name].map((d, i) => <path key={i} d={d} />)}
    </svg>
  );
}
