// 品牌图标（docs/brand/README.md）：入口页、PWA 清单、Service Worker 与官网引用的图标文件都真实存在、尺寸对得上；
// 旧吉祥物图删干净了。图标由 scripts/brand-icons.mts 从 docs/brand/ 导出，这里只核对产物。
import { describe, test, expect } from 'vitest';
import { DEFAULT_AVATAR } from '../src/profile.js';
import { readText, readBytes, exists, listDir, trackedFiles, resolveFrom } from './support/repo-files.js';

const FE = 'packages/server/frontend';
const PUBLIC = `${FE}/public`;

const u32 = (b: Uint8Array, at: number) => ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
const u16le = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u32le = (b: Uint8Array, at: number) => (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const isPng = (b: Uint8Array, at = 0) => b[at] === 0x89 && b[at + 1] === 0x50 && b[at + 2] === 0x4e && b[at + 3] === 0x47;

/** PNG 的宽、高、颜色类型（IHDR 紧跟在 8 字节签名之后；颜色类型 2 = RGB 无 alpha，6 = RGBA） */
function pngInfo(rel: string) {
  const b = readBytes(rel);
  expect(isPng(b), rel).toBe(true);
  return { width: u32(b, 16), height: u32(b, 20), colorType: b[25] };
}

/** 入口页里 <link rel="icon|apple-touch-icon|manifest"> 的 href */
function linkHrefs(html: string): string[] {
  return [...html.matchAll(/<link\s+rel="(?:icon|apple-touch-icon|manifest)"[^>]*\shref="([^"]+)"/g)].map(m => m[1]);
}

describe('应用的图标引用', () => {
  test.each(['index.html', 'mobile.html'])('%s 引用的图标都在 public/ 下', (page) => {
    const hrefs = linkHrefs(readText(`${FE}/${page}`));
    expect(hrefs).toEqual(expect.arrayContaining(['/favicon.ico', '/favicon.svg', '/apple-touch-icon.png']));
    for (const href of hrefs) expect(exists(PUBLIC + href), href).toBe(true);
  });

  test('mobile.webmanifest：192 / 512 / maskable 512，文件在、尺寸与声明一致', () => {
    const manifest = JSON.parse(readText(`${PUBLIC}/mobile.webmanifest`)) as { icons: { src: string; sizes: string; purpose: string }[] };
    expect(manifest.icons.map(i => i.purpose)).toEqual(['any', 'any', 'maskable']);
    for (const icon of manifest.icons) {
      const { width, height } = pngInfo(PUBLIC + icon.src);
      expect(`${width}x${height}`).toBe(icon.sizes);
    }
  });

  test('sw.js 通知用的图标存在', () => {
    const icons = [...readText(`${PUBLIC}/sw.js`).matchAll(/icon:\s*'([^']+)'/g)].map(m => m[1]);
    expect(icons.length).toBeGreaterThan(0);
    for (const icon of icons) expect(exists(PUBLIC + icon), icon).toBe(true);
  });

  test('apple-touch-icon：180 见方、不透明（RGB，没有 alpha 通道）', () => {
    expect(pngInfo(`${PUBLIC}/apple-touch-icon.png`)).toEqual({ width: 180, height: 180, colorType: 2 });
  });

  test('favicon.ico 里有 16 / 32 / 48 三张 PNG，目录里写的尺寸与 PNG 一致', () => {
    const b = readBytes(`${PUBLIC}/favicon.ico`);
    expect([u16le(b, 0), u16le(b, 2)]).toEqual([0, 1]);
    const sizes = Array.from({ length: u16le(b, 4) }, (_, i) => {
      const e = 6 + 16 * i;
      const offset = u32le(b, e + 12);
      expect(isPng(b, offset)).toBe(true);
      expect(u32(b, offset + 16)).toBe(b[e]);
      return b[e];
    });
    expect(sizes).toEqual([16, 32, 48]);
  });

  test('favicon.svg 按系统深浅色换陶橙 / 杏橙', () => {
    const svg = readText(`${PUBLIC}/favicon.svg`);
    expect(svg).toContain('#CA4D25');
    expect(svg).toMatch(/@media \(prefers-color-scheme:\s*dark\)\{path\{fill:#FFAB7D\}\}/);
  });

  test('favicon-alert.svg 是同一只兔子加一个圆点（有会话等你处理时换上）', () => {
    const plain = readText(`${PUBLIC}/favicon.svg`);
    const alert = readText(`${PUBLIC}/favicon-alert.svg`);
    const rabbit = (svg: string) => svg.match(/<path d="[^"]+"\/>/)?.[0];
    expect(rabbit(alert)).toBe(rabbit(plain));
    expect(alert).toMatch(/<circle [^>]*r="[\d.]+"/);
    expect(alert).toMatch(/@media \(prefers-color-scheme:\s*dark\)\{path\{fill:#FFAB7D\}/);
  });

  test('默认头像是 public/ 下 256 见方的 PNG', () => {
    expect(pngInfo(PUBLIC + DEFAULT_AVATAR)).toMatchObject({ width: 256, height: 256 });
  });
});

describe('旧吉祥物图删干净了', () => {
  const OLD = ['usa', 'gi'].join('');   // 拼出来，免得本文件自己被搜到
  // 只查进了 git 的文本文件（本地被忽略的笔记、构建缓存不算）；dist 是构建产物，下次构建自然换掉
  const TEXT = /\.(jsx?|tsx?|mjs|mts|cjs|html|css|json|webmanifest|md|txt|svg|xml|sh|swift|plist)$/;

  test('仓库里（构建产物 dist 之外）没有文件提到它，public/ 里也没有这张图', () => {
    const files = trackedFiles().filter(f => TEXT.test(f) && !f.startsWith(`${FE}/dist/`));
    expect(files.length).toBeGreaterThan(300);
    expect(files.filter(f => readText(f).toLowerCase().includes(OLD))).toEqual([]);
    expect(listDir(PUBLIC).filter(f => f.toLowerCase().includes(OLD))).toEqual([]);
  });
});

describe('官网的图标与图片引用', () => {
  const PAGES = ['website/index.html', 'website/en/index.html', 'website/404.html'];

  test.each(PAGES)('%s 引用的本地图片 / 图标都存在', (page) => {
    const refs = [...readText(page).matchAll(/\s(?:src|href)="([^"#:]+\.(?:svg|png|ico|webp))"/g)].map(m => m[1]);
    for (const ref of refs) expect(exists(resolveFrom(page, ref)), `${page} → ${ref}`).toBe(true);
  });

  test.each(PAGES)('%s：站点基址下的绝对图片地址对应到真实文件', (page) => {
    const abs = [...readText(page).matchAll(/https:\/\/tigerdwgth\.github\.io\/Hare\/([^"\s]+\.(?:png|svg|ico|webp))/g)].map(m => m[1]);
    expect(abs.length).toBeGreaterThan(0);
    for (const rel of abs) expect(exists(`website/${rel}`), rel).toBe(true);
  });

  test.each(['website/index.html', 'website/en/index.html'])('%s：JSON-LD 是合法 JSON', (page) => {
    const blocks = [...readText(page).matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m => m[1]);
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) expect(() => JSON.parse(block)).not.toThrow();
  });

  test('分享图 1200 × 630', () => {
    expect(pngInfo('website/assets/img/og-image.png')).toMatchObject({ width: 1200, height: 630 });
  });
});
