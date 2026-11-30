// 强调色推导（src/accent）：色彩空间换算、WCAG 对比度、从一个颜色推出整套令牌，以及接进主题后的样子。
// 判据就是 docs/appearance.md 写的那几条：前景落在每种面板底色（含选中态衬底）上 ≥ 4.5:1，按钮字对实底 ≥ 4.5:1，
// 实底对面板 ≥ 3:1；推的时候只动明度、色相不变；语义色不跟着强调色变。
import { describe, test, expect } from 'vitest';
import { composite, contrast, hexToOklch, normalizeHex, oklchToHex, luminance, isHex6 } from '../src/accent/color';
import { deriveAccent, AA_TEXT, AA_NON_TEXT, INK_DARK, INK_LIGHT, type AccentContext } from '../src/accent/derive';
import { ACCENT_PRESETS, ACCENT_PRESET_IDS, DEFAULT_ACCENT, accentBase, isAccentChoice } from '../src/accent/presets';
import { getTheme, DARK, LIGHT, TERMINAL_SURFACES } from '../src/theme.js';

type Theme = ReturnType<typeof getTheme>;

const surfacesOf = (T: Theme) => [T.bgBase, T.bgPanel, T.bgCard, T.bgHover, T.bgInput];
/** 前景要达标的所有底色：面板底色，以及选中态衬底（填充色 15%）叠在它们上面之后的颜色 */
const fgSurfaces = (surfaces: readonly string[], fill: string) => [...surfaces, ...surfaces.map((s) => composite(fill, 0.15, s))];
const minContrast = (c: string, surfaces: readonly string[]) => Math.min(...surfaces.map((s) => contrast(c, s)));

/** 色相差（角度，0–180） */
const hueDistance = (a: number, b: number) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

function expectReadable(T: Theme, label: string) {
  const surfaces = surfacesOf(T);
  expect(minContrast(T.accent, fgSurfaces(surfaces, T.accentFill)), `${label} 前景对面板`).toBeGreaterThanOrEqual(AA_TEXT);
  expect(minContrast(T.accentHover, surfaces), `${label} 前景悬停对面板`).toBeGreaterThanOrEqual(AA_TEXT);
  expect(contrast(T.accentFill, T.onAccent), `${label} 按钮字对实底`).toBeGreaterThanOrEqual(AA_TEXT);
  expect(contrast(T.accentFillHover, T.onAccent), `${label} 悬停的按钮字对实底`).toBeGreaterThanOrEqual(AA_TEXT);
  expect(minContrast(T.accentFill, surfaces), `${label} 实底对面板`).toBeGreaterThanOrEqual(AA_NON_TEXT);
  expect(contrast(T.selection, T.textPrimary), `${label} 选区上的正文`).toBeGreaterThanOrEqual(AA_TEXT);
  // 终端区（永远深底）那一份
  expect(minContrast(T.termAccent, fgSurfaces(TERMINAL_SURFACES, T.termAccentFill)), `${label} 终端区前景`).toBeGreaterThanOrEqual(AA_TEXT);
  expect(contrast(T.termAccentFill, T.termOnAccent), `${label} 终端区按钮字`).toBeGreaterThanOrEqual(AA_TEXT);
  expect(contrast(T.termSelection, '#e6edf3'), `${label} 终端选区上的字`).toBeGreaterThanOrEqual(AA_TEXT);
  for (const key of ['accent', 'accentHover', 'accentFill', 'accentFillHover', 'onAccent', 'selection', 'termAccent', 'termAccentFill', 'termSelection'] as const) {
    expect(isHex6(T[key]), `${label} ${key} = ${T[key]}`).toBe(true);
  }
}

describe('色彩空间与对比度', () => {
  test('WCAG 对比度：黑白 21:1，同色 1:1，与顺序无关', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(contrast('#6366f1', '#6366f1')).toBe(1);
    expect(luminance('#ffffff')).toBeCloseTo(1, 6);
  });

  test('OKLCH：白 L=1、黑 L=0、灰没有色度；sRGB → OKLCH → sRGB 往返不变', () => {
    expect(hexToOklch('#ffffff').l).toBeCloseTo(1, 4);
    expect(hexToOklch('#000000').l).toBeCloseTo(0, 4);
    expect(hexToOklch('#808080').c).toBeLessThan(1e-4);
    // 参考值：CSS Color 4 的 oklch()（#ff0000 ≈ oklch(0.628 0.258 29.2)）
    const red = hexToOklch('#ff0000');
    expect(red.l).toBeCloseTo(0.628, 2);
    expect(red.c).toBeCloseTo(0.258, 2);
    expect(red.h).toBeCloseTo(29.2, 0);
    for (const hex of ['#6366f1', '#ca4d25', '#ffab7d', '#14b8a6', '#ffff00', '#123456', '#fefefe']) {
      expect(oklchToHex(hexToOklch(hex))).toBe(hex);
    }
  });

  test('出了 sRGB 色域只压色度：明度、色相保持', () => {
    const wild = { l: 0.85, c: 0.4, h: 265 };
    const hex = oklchToHex(wild);
    const back = hexToOklch(hex);
    expect(back.l).toBeCloseTo(0.85, 2);
    expect(hueDistance(back.h, 265)).toBeLessThan(2);
    expect(back.c).toBeLessThan(0.4);
  });

  test('十六进制输入规范成小写 #rrggbb；别的写法不认', () => {
    expect(normalizeHex('#CA4D25')).toBe('#ca4d25');
    expect(normalizeHex('ca4d25')).toBe('#ca4d25');
    expect(normalizeHex(' #abc ')).toBe('#aabbcc');
    for (const bad of ['', '#12345', '#1234567', 'red', 'rgb(1,2,3)', '#ggg000']) expect(normalizeHex(bad), bad).toBeNull();
  });
});

describe('预设', () => {
  test('默认仍是靛蓝 #6366f1；品牌橙排第一，深浅两版与标志一致', () => {
    expect(DEFAULT_ACCENT).toBe('indigo');
    expect(accentBase('indigo', 'dark')).toBe('#6366f1');
    expect(accentBase('indigo', 'light')).toBe('#6366f1');
    expect(ACCENT_PRESET_IDS[0]).toBe('brand');
    expect(accentBase('brand', 'light')).toBe('#ca4d25');
    expect(accentBase('brand', 'dark')).toBe('#ffab7d');
    expect(ACCENT_PRESETS.length).toBeGreaterThanOrEqual(6);
    expect(ACCENT_PRESETS.length).toBeLessThanOrEqual(8);
    expect(new Set(ACCENT_PRESET_IDS).size).toBe(ACCENT_PRESET_IDS.length);
  });

  test('合法的选择：预设名或小写 #rrggbb', () => {
    expect(isAccentChoice('brand')).toBe(true);
    expect(isAccentChoice('#00aa77')).toBe(true);
    for (const bad of ['#00AA77', 'Brand', 'purple', '#0a7', '', null, 42]) expect(isAccentChoice(bad), String(bad)).toBe(false);
  });

  test.each(ACCENT_PRESET_IDS.flatMap((id) => [[id, true], [id, false]] as const))('%s（深色 = %s）：前景、按钮、选区都达到 AA', (id, dark) => {
    expectReadable(getTheme(dark, id), `${id}/${dark ? 'dark' : 'light'}`);
  });
});

describe('刁钻的自定义色也推得出可读的一套', () => {
  const tricky = ['#000000', '#ffffff', '#808080', '#ffff00', '#00ff00', '#0000ff', '#ff00ff', '#111118', '#f4f4f5', '#3c2923'];
  test.each(tricky.flatMap((hex) => [[hex, true], [hex, false]] as const))('%s（深色 = %s）', (hex, dark) => {
    expectReadable(getTheme(dark, hex), `${hex}/${dark ? 'dark' : 'light'}`);
  });

  test('推的时候色相不变（有色度的颜色）', () => {
    for (const hex of ['#ffff00', '#0000ff', '#ca4d25', '#e11d48', '#14b8a6']) {
      for (const dark of [true, false]) {
        const T = getTheme(dark, hex);
        const h = hexToOklch(hex).h;
        for (const key of ['accent', 'accentFill'] as const) {
          expect(hueDistance(hexToOklch(T[key]).h, h), `${hex} ${key} ${T[key]}`).toBeLessThan(6);
        }
      }
    }
  });

  test('本来就读得清的颜色原样用、不标「已微调」；读不清的推过并标出来', () => {
    // 纯黑在浅色主题上：字、按钮都够清楚
    const blackLight = getTheme(false, '#000000');
    expect(blackLight.accent).toBe('#000000');
    expect(blackLight.accentAdjusted).toBe(false);
    // 纯黑在深色主题上看不见：往亮里推
    const blackDark = getTheme(true, '#000000');
    expect(blackDark.accentAdjusted).toBe(true);
    expect(hexToOklch(blackDark.accent).l).toBeGreaterThan(0.5);
    // 纯黄在浅色主题上：推暗，按钮配深字
    const yellowLight = getTheme(false, '#ffff00');
    expect(yellowLight.accentAdjusted).toBe(true);
    expect(hexToOklch(yellowLight.accent).l).toBeLessThan(hexToOklch('#ffff00').l);
    expect(yellowLight.onAccent).toBe(INK_DARK);
  });

  test('按钮字：深色实底配白字、浅色实底配深字', () => {
    expect(getTheme(false, '#1e3a8a').onAccent).toBe(INK_LIGHT);
    expect(getTheme(true, '#fde68a').onAccent).toBe(INK_DARK);
  });

  test('推导只取决于输入（同样的输入同样的结果，按上下文缓存）', () => {
    const ctx: AccentContext = { mode: 'dark', surfaces: ['#0f0f17'] };
    expect(deriveAccent('#336699', ctx)).toBe(deriveAccent('#336699', ctx));
    expect(deriveAccent('#336699', ctx)).toEqual(deriveAccent('#336699', { mode: 'dark', surfaces: ['#0f0f17'] }));
  });
});

describe('接进主题', () => {
  test('同一组参数拿到同一个主题对象；默认就是靛蓝', () => {
    expect(getTheme(true, 'rose')).toBe(getTheme(true, 'rose'));
    expect(getTheme(true)).toBe(DARK);
    expect(getTheme(false)).toBe(LIGHT);
    expect(DARK.accentChoice).toBe('indigo');
  });

  test('语义色、底色、字色不跟着强调色变', () => {
    for (const dark of [true, false]) {
      const base = getTheme(dark);
      for (const id of [...ACCENT_PRESET_IDS, '#ff0000', '#00ff00']) {
        const T = getTheme(dark, id);
        for (const key of ['success', 'successDim', 'danger', 'dangerDim', 'warning', 'working', 'bgBase', 'bgPanel', 'bgCard', 'textPrimary', 'textSecondary', 'textMuted', 'border'] as const) {
          expect(T[key], `${id} ${key}`).toBe(base[key]);
        }
      }
    }
  });

  test('换了强调色，强调色令牌确实换了', () => {
    const a = getTheme(true, 'indigo');
    const b = getTheme(true, 'brand');
    for (const key of ['accent', 'accentHover', 'accentFill', 'accentDim', 'borderAccent', 'selection', 'termAccent'] as const) {
      expect(b[key], key).not.toBe(a[key]);
    }
  });
});
