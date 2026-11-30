// React 侧：订阅当前强调色，以及把强调色铺到全页的那一小段全局样式。
import { useSyncExternalStore } from 'react';
import { useTheme } from '../theme';
import { getAccentState, subscribeAccent, type AccentState } from './store';

export function useAccentState(): AccentState {
  return useSyncExternalStore(subscribeAccent, getAccentState, getAccentState);
}

/**
 * 全页跟着强调色走、但不归哪个组件管的几处（App / MobileApp 各挂一个，登录页也在里面）：
 *   · 原生表单控件（复选框、单选框、滑块）的 accent-color；
 *   · 文字选区的底色（xterm 的选区由它自己的主题管，见 theme.js 的 xtermTheme）。
 */
export function AccentStyle() {
  const T = useTheme();
  return (
    <style data-hare-accent={T.accentChoice}>{`
:root { accent-color: ${T.accentFill}; }
::selection { background: ${T.selection}; color: ${T.textPrimary}; }
`}</style>
  );
}
