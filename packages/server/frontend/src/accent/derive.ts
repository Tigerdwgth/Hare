// 从一个基准色推出整套强调色令牌（docs/appearance.md）。纯函数，深色 / 浅色主题各推一份。
//
// 令牌分两类，因为同一个颜色很难同时满足两种用法：
//   · 前景 accent / accentHover：作为文字、图标、描边、焦点环落在面板底色上 —— 对每一种面板底色（含选中态的浅色衬底）≥ 4.5:1；
//   · 填充 accentFill / accentFillHover + onAccent：主按钮、徽标的实底与上面的字 —— 字对底 ≥ 4.5:1，实底对面板 ≥ 3:1（WCAG 1.4.11 非文字对比）。
// 深色主题下，前景要比面板亮得多（≥ 4.5:1），而白字按钮要求实底不能太亮，这两条对同一个颜色基本互斥（靛蓝 #6366f1 在深色面板上只有约 3.9:1）。
//
// 不达标时不拒绝：保持色相与色度、只在 OKLCH 里沿明度往可读的方向推，推到刚好达标为止（离原色最近的那个明度）；
// 出了 sRGB 色域就压色度。推过的令牌 adjusted 为真，设置里据此提示「已为可读性微调」。
import { composite, contrast, hexToOklch, oklchToHex, rgba, type Oklch } from './color';

export type ThemeMode = 'dark' | 'light';

/** 推导的上下文：主题的深浅与强调色可能落在上面的面板底色（实色 '#rrggbb'） */
export interface AccentContext {
  mode: ThemeMode;
  surfaces: readonly string[];
}

export interface AccentTokens {
  /** 前景：文字、图标、描边、焦点环、选中页签的下划线 */
  accent: string;
  accentHover: string;
  /** 填充：主按钮、徽标、进度条 */
  accentFill: string;
  accentFillHover: string;
  /** 填充上的文字 / 图标：深色基准配白字、浅色基准配深字 */
  onAccent: string;
  /** 选中态的浅色衬底（填充色的 15%） */
  accentDim: string;
  /** 选中态的描边（前景色的 40%） */
  borderAccent: string;
  /** 文字选区的底色（实色，上面的正文字色仍 ≥ 4.5:1） */
  selection: string;
  /** 前景或填充被推过（与基准色不同） */
  adjusted: boolean;
}

/** WCAG AA：正文 4.5:1；非文字（按钮边界、纯图标、大号粗体）3:1 */
export const AA_TEXT = 4.5;
export const AA_NON_TEXT = 3;

export const INK_LIGHT = '#ffffff';
export const INK_DARK = '#0a0a0f';
const DIM_ALPHA = 0.15;
const BORDER_ALPHA = 0.4;
const STEP = 0.0025;

const minContrast = (color: string, surfaces: readonly string[]) => Math.min(...surfaces.map((s) => contrast(color, s)));

/** 两种字色里对比更高的那个 */
export function inkOn(fill: string): string {
  return contrast(fill, INK_LIGHT) >= contrast(fill, INK_DARK) ? INK_LIGHT : INK_DARK;
}

const withL = (lch: Oklch, l: number) => oklchToHex({ ...lch, l: Math.min(1, Math.max(0, l)) });

function shifted(lch: Oklch, hex: string, delta: number): string {
  const there = withL(lch, lch.l + delta);
  return there !== hex ? there : withL(lch, lch.l - delta);
}

/**
 * 从 lch 出发、在 directions 给的方向上逐步改明度，返回第一个满足 fits 的颜色（离原明度最近）。
 * 原色就满足时原样返回 base。
 */
function nearestFitting(base: string, lch: Oklch, directions: readonly (1 | -1)[], fits: (hex: string) => boolean): string {
  if (fits(base)) return base;
  for (let d = STEP; d <= 1 + STEP; d += STEP) {
    for (const dir of directions) {
      const l = lch.l + dir * d;
      if (l < -STEP || l > 1 + STEP) continue;
      const hex = withL(lch, l);
      if (fits(hex)) return hex;
    }
  }
  // 纯黑 / 纯白两端总有一个满足（下面的测试对各种输入核过），走到这里说明上下文给的面板底色本身不合理
  throw new Error(`accent derivation found no readable lightness for ${base}`);
}

function deriveFill(base: string, lch: Oklch, surfaces: readonly string[]): string {
  return nearestFitting(base, lch, [-1, 1], (hex) =>
    contrast(hex, inkOn(hex)) >= AA_TEXT && minContrast(hex, surfaces) >= AA_NON_TEXT);
}

function deriveForeground(base: string, lch: Oklch, mode: ThemeMode, surfaces: readonly string[]): string {
  // 深色面板上越亮越清楚，浅色面板上越暗越清楚：只往这一个方向推
  return nearestFitting(base, lch, [mode === 'dark' ? 1 : -1], (hex) => minContrast(hex, surfaces) >= AA_TEXT);
}

/** 文字选区：取强调色的色相，明度固定在正文字色读得清的位置，色度压低（选区大块铺开，太艳刺眼） */
function deriveSelection(lch: Oklch, mode: ThemeMode): string {
  return mode === 'dark'
    ? oklchToHex({ l: 0.4, c: Math.min(lch.c, 0.09), h: lch.h })
    : oklchToHex({ l: 0.89, c: Math.min(lch.c, 0.06), h: lch.h });
}

const cache = new Map<string, AccentTokens>();

/** base 必须是 '#rrggbb'。结果按（基准色、深浅、面板底色）缓存。 */
export function deriveAccent(base: string, ctx: AccentContext): AccentTokens {
  const key = `${base}|${ctx.mode}|${ctx.surfaces.join(',')}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const lch = hexToOklch(base);
  const fill = deriveFill(base, lch, ctx.surfaces);
  const ink = inkOn(fill);
  // 前景还会落在「选中态衬底」（填充色 15% 叠在面板上）上，一并算进要达标的底色
  const surfaces = [...ctx.surfaces, ...ctx.surfaces.map((s) => composite(fill, DIM_ALPHA, s))];
  const fg = deriveForeground(base, lch, ctx.mode, surfaces);
  const fgLch = hexToOklch(fg);
  const fillLch = hexToOklch(fill);
  // 悬停：前景再往清楚的方向走一点；填充往「字更清楚」的方向走一点（白字变暗、深字变亮）。
  // 已经到头（纯黑 / 纯白）时反过来走，悬停总得看得出变化
  const fgHover = shifted(fgLch, fg, ctx.mode === 'dark' ? 0.06 : -0.06);
  const fillHover = shifted(fillLch, fill, ink === INK_LIGHT ? -0.05 : 0.05);

  const tokens: AccentTokens = {
    accent: fg,
    accentHover: fgHover,
    accentFill: fill,
    accentFillHover: fillHover,
    onAccent: ink,
    accentDim: rgba(fill, DIM_ALPHA),
    borderAccent: rgba(fg, BORDER_ALPHA),
    selection: deriveSelection(lch, ctx.mode),
    adjusted: fg !== base || fill !== base,
  };
  cache.set(key, tokens);
  return tokens;
}
