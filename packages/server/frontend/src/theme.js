import { createContext, useContext } from 'react';
import { deriveAccent } from './accent/derive';
import { accentBase, DEFAULT_ACCENT } from './accent/presets';

// 主题 = 深浅两套底色 + 一个强调色（docs/appearance.md）。
// 强调色那几个令牌（accent / accentHover / accentFill / accentFillHover / onAccent / accentDim / borderAccent / selection）
// 不写死：由用户选的强调色（预设名或 '#rrggbb'）按当前深浅推出来（src/accent/derive.ts），保证落在面板上读得清。
//   accent       前景：文字、图标、描边、焦点环、选中页签的下划线
//   accentFill   填充：主按钮、徽标、进度条；上面的字用 onAccent（白或深，看填充色多亮）
// 语义色（成功 / 危险 / 警告 / 工作中）不跟着强调色变。

const BASE = {
  success:      '#10b981',
  successDim:   'rgba(16,185,129,0.15)',
  danger:       '#ef4444',
  dangerDim:    'rgba(239,68,68,0.15)',
  warning:      '#f59e0b',
  radiusSm:     '6px',
  radiusMd:     '8px',
  radiusLg:     '12px',
  radiusPill:   '9999px',
  fontSans:     '"Plus Jakarta Sans", system-ui, sans-serif',
  fontMono:     '"JetBrains Mono", monospace',
};

const DARK_PALETTE = {
  ...BASE,
  mode:          'dark',   // 给需要整套另配色的地方用（代码高亮、mermaid 图表）
  bgBase:        '#0a0a0f',
  bgPanel:       '#0f0f17',
  bgCard:        '#16161f',
  bgHover:       '#1e1e2e',
  bgInput:       '#0d0d14',
  border:        'rgba(255,255,255,0.07)',
  borderHover:   'rgba(255,255,255,0.14)',
  textPrimary:   '#f1f5f9',
  textSecondary: '#94a3b8',
  textMuted:     '#475569',
  working:       '#facc15',
};

const LIGHT_PALETTE = {
  ...BASE,
  mode:          'light',
  bgBase:        '#f4f4f5',
  bgPanel:       '#ffffff',
  bgCard:        '#ffffff',
  bgHover:       '#f0f0f2',
  bgInput:       '#f9f9fb',
  border:        'rgba(0,0,0,0.08)',
  borderHover:   'rgba(0,0,0,0.15)',
  textPrimary:   '#111118',
  textSecondary: '#4b5563',
  textMuted:     '#9ca3af',
  working:       '#ca8a04',
};

// 终端区（xterm 与它下面的输入框、键盘条）和注册页不跟随深浅主题，永远是这套 GitHub 深色底；
// 那里的强调色按深色单独推一份（term* 令牌），否则浅色主题的深强调色落在深底上看不清。
export const TERMINAL_SURFACES = ['#0d1117', '#161b22', '#1b1f25', '#21262d'];

const surfacesOf = (p) => [p.bgBase, p.bgPanel, p.bgCard, p.bgHover, p.bgInput];

const themes = new Map();

/**
 * 某个深浅 + 强调色下的完整主题对象。同一组参数返回同一个对象（Context 的值不变，消费方不白白重渲染）。
 * @param {boolean} isDark
 * @param {string} [accent] 强调色选择：预设名或 '#rrggbb'（src/accent/presets.ts）
 */
export function getTheme(isDark, accent = DEFAULT_ACCENT) {
  const key = `${isDark ? 'dark' : 'light'}|${accent}`;
  const hit = themes.get(key);
  if (hit) return hit;
  const palette = isDark ? DARK_PALETTE : LIGHT_PALETTE;
  const { adjusted, ...tokens } = deriveAccent(accentBase(accent, palette.mode), { mode: palette.mode, surfaces: surfacesOf(palette) });
  const term = deriveAccent(accentBase(accent, 'dark'), { mode: 'dark', surfaces: TERMINAL_SURFACES });
  const theme = {
    ...palette,
    ...tokens,
    accentChoice:     accent,
    accentAdjusted:   adjusted,
    termAccent:       term.accent,
    termAccentFill:   term.accentFill,
    termOnAccent:     term.onAccent,
    termAccentDim:    term.accentDim,
    termBorderAccent: term.borderAccent,
    termSelection:    term.selection,
  };
  themes.set(key, theme);
  return theme;
}

/** xterm 的配色：底色与字色固定（终端区永远是深底），光标与选区跟强调色走 */
export const xtermTheme = (T) => ({
  background: TERMINAL_SURFACES[0],
  foreground: '#e6edf3',
  cursor: T.termAccent,
  selectionBackground: T.termSelection,
});

export const DARK = getTheme(true);
export const LIGHT = getTheme(false);

// 向后兼容
export const T = DARK;

// React Context
export const ThemeContext = createContext(DARK);
export const useTheme = () => useContext(ThemeContext);

export const makeInputBase = (T) => ({
  display: 'block',
  width: '100%',
  padding: '0.55rem 0.85rem',
  borderRadius: T.radiusSm,
  border: `1px solid ${T.border}`,
  background: T.bgInput,
  color: T.textPrimary,
  boxSizing: 'border-box',
  outline: 'none',
  fontSize: '0.875rem',
  fontFamily: T.fontSans,
  transition: 'border-color 0.15s',
});

// 向后兼容
export const inputBase = makeInputBase(DARK);
