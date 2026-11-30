// 强调色推导用到的色彩学纯函数：sRGB ↔ OKLab / OKLCH、WCAG 2 相对亮度与对比度、半透明叠色、出色域时的色度压缩。
//
// 明暗调整在 OKLCH 里做：L 是感知上均匀的明度，改 L 不动 h（色相）就是「同一个颜色变亮 / 变暗」；
// 在 sRGB 里直接加减分量会让色相漂移（蓝加白变紫、黄减亮变橄榄），也不知道一步到底亮了多少。
// OKLab 的矩阵取自 Björn Ottosson 的原文（https://bottosson.github.io/posts/oklab/），CSS Color 4 的 oklch() 用的是同一套。

export interface Rgb { r: number; g: number; b: number }        // 0–1，gamma 编码的 sRGB
export interface Oklch { l: number; c: number; h: number }      // l 0–1，c ≥ 0，h 角度 0–360

const HEX6 = /^#([0-9a-f]{6})$/i;
const HEX_LOOSE = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i;

/** 把用户输入的颜色规范成 '#rrggbb'（小写）：接受带不带 # 的 3 位 / 6 位十六进制；别的写法返回 null。 */
export function normalizeHex(input: string): string | null {
  const m = HEX_LOOSE.exec(input.trim());
  if (!m) return null;
  const digits = m[1].length === 3 ? [...m[1]].map((d) => d + d).join('') : m[1];
  return `#${digits.toLowerCase()}`;
}

/** 严格的 '#rrggbb'（存库、存本机的格式） */
export function isHex6(value: unknown): value is string {
  return typeof value === 'string' && HEX6.test(value);
}

export function hexToRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255 };
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));

export function rgbToHex({ r, g, b }: Rgb): string {
  const part = (x: number) => Math.round(clamp01(x) * 255).toString(16).padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`;
}

const toLinear = (x: number) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
const toGamma = (x: number) => (x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055);

/** WCAG 2.x 相对亮度 */
export function luminance(hex: string): number {
  const { r, g, b } = hexToRgb(hex);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** WCAG 2.x 对比度（1–21） */
export function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** fg 以 alpha 的不透明度叠在 bg 上得到的实色（浏览器在 sRGB 里混合，这里一样） */
export function composite(fg: string, alpha: number, bg: string): string {
  const f = hexToRgb(fg);
  const k = hexToRgb(bg);
  return rgbToHex({ r: f.r * alpha + k.r * (1 - alpha), g: f.g * alpha + k.g * (1 - alpha), b: f.b * alpha + k.b * (1 - alpha) });
}

/** 'rgba(r,g,b,a)'：给要半透明叠在别的底色上的令牌用 */
export function rgba(hex: string, alpha: number): string {
  const { r, g, b } = hexToRgb(hex);
  return `rgba(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)},${alpha})`;
}

/** 线性 sRGB（可能出界）→ OKLab */
function linearToOklab(r: number, g: number, b: number): [number, number, number] {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  ];
}

/** OKLab → 线性 sRGB（不裁剪：调用方据此判断出没出色域） */
function oklabToLinear(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ];
}

export function hexToOklch(hex: string): Oklch {
  const { r, g, b } = hexToRgb(hex);
  const [L, a, bb] = linearToOklab(toLinear(r), toLinear(g), toLinear(b));
  const c = Math.hypot(a, bb);
  const h = c < 1e-6 ? 0 : ((Math.atan2(bb, a) * 180) / Math.PI + 360) % 360;
  return { l: L, c, h };
}

const GAMUT_EPS = 1e-6;

function linearIn(lin: [number, number, number]): boolean {
  return lin.every((x) => x >= -GAMUT_EPS && x <= 1 + GAMUT_EPS);
}

function lchToLinear(l: number, c: number, h: number): [number, number, number] {
  const rad = (h * Math.PI) / 180;
  return oklabToLinear(l, c * Math.cos(rad), c * Math.sin(rad));
}

/**
 * OKLCH → '#rrggbb'。超出 sRGB 色域时保持明度与色相、只压色度（二分），
 * 这样「往亮里推」不会因为裁剪分量而跑色相。
 */
export function oklchToHex({ l, c, h }: Oklch): string {
  const L = clamp01(l);
  let lin = lchToLinear(L, c, h);
  if (!linearIn(lin)) {
    let lo = 0;
    let hi = c;
    for (let i = 0; i < 24; i++) {
      const mid = (lo + hi) / 2;
      if (linearIn(lchToLinear(L, mid, h))) lo = mid; else hi = mid;
    }
    lin = lchToLinear(L, lo, h);
  }
  return rgbToHex({ r: toGamma(clamp01(lin[0])), g: toGamma(clamp01(lin[1])), b: toGamma(clamp01(lin[2])) });
}
