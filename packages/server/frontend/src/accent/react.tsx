// React 侧：订阅当前强调色，以及把强调色铺到全页的那一小段全局样式。
import { useSyncExternalStore } from 'react';
import { useTheme } from '../theme';
import { getAccentState, subscribeAccent, type AccentState } from './store';

export function useAccentState(): AccentState {
  return useSyncExternalStore(subscribeAccent, getAccentState, getAccentState);
}

/**
 * 全页跟着强调色走、但不归哪个组件管的几处（App / MobileApp 各挂一个，登录页也在里面）：
 *   · 原生表单控件（复选框、单选框、滑块）的 accent-color；没勾的方框不归它管，深色界面里要另说一声，不然是一块白的。
 *     整页都说的话，iframe 里没说的文档会被浏览器垫一层不透明的底色；
 *   · 文字选区的底色（xterm 的选区由它自己的主题管，见 theme.js 的 xtermTheme）。
 */
export function AccentStyle() {
  const T = useTheme();
  return (
    <style data-hare-accent={T.accentChoice}>{`
:root {
  accent-color: ${T.accentFill};
  --hare-accent: ${T.accent}; --hare-fill: ${T.accentFill}; --hare-on-fill: ${T.onAccent};
  --hare-bg: ${T.bgBase}; --hare-panel: ${T.bgPanel}; --hare-hover: ${T.bgHover}; --hare-input: ${T.bgInput};
  --hare-border: ${T.border}; --hare-primary: ${T.textPrimary}; --hare-muted: ${T.textMuted}; --hare-scrim: ${T.scrim};
  --hare-danger: ${T.danger}; --hare-danger-bg: ${T.dangerDim};
  --hare-radius: ${T.radiusMd}; --hare-radius-sm: ${T.radiusSm}; --hare-radius-lg: ${T.radiusLg};
  --hare-font: ${T.fontSans}; --hare-caption: ${T.fontCaption}; --hare-body: ${T.fontBody}; --hare-title: ${T.fontTitle};
}
input:is([type=checkbox], [type=radio]):not(:checked) { color-scheme: ${T.mode}; }
::selection { background: ${T.selection}; color: ${T.textPrimary}; }
.auth-link { color: ${T.accent}; }
.auth-submit:not(:disabled), .hare-segment button[aria-checked=true] { background: ${T.accentFill}; color: ${T.onAccent}; }
`}</style>
  );
}
