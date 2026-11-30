#!/usr/bin/env node
// 由 docs/brand/ 里的标志源文件导出应用（packages/server/frontend）与官网（website/）用的全部图标。
// 换了标志、改了 docs/brand/ 里的任何一个 SVG 之后重跑一遍（仓库根目录执行）：
//
//   node packages/server/frontend/scripts/brand-icons.mts
//
// 栅格化用无头 Chrome（website/tools/demo-screenshots/cdp.js，与官网截图共用；CHROME_PATH 可覆盖 Chrome 的路径），
// .ico 是在这里手工打包的（ICO 容器里直接放 PNG 数据，Vista 起的 Windows 与所有现代浏览器都认）。
// 各文件的用途与取舍见 docs/brand/README.md。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const ROOT = path.resolve(import.meta.dirname, '../../../..');
const BRAND = path.join(ROOT, 'docs/brand');
const PUBLIC = path.join(ROOT, 'packages/server/frontend/public');
const SRC_BRAND = path.join(ROOT, 'packages/server/frontend/src/assets/brand');
const SITE = path.join(ROOT, 'website');
const SITE_IMG = path.join(SITE, 'assets/img');

interface Page {
  s(method: string, params?: object): Promise<unknown>;
  goto(url: string, wait?: number): Promise<void>;
  shot(file: string): Promise<void>;
}
interface Browser {
  newPage(opts: { width: number; height: number; scale: number }): Promise<Page>;
  close(): Promise<void>;
}
const require = createRequire(import.meta.url);
const { launch } = require(path.join(ROOT, 'website/tools/demo-screenshots/cdp.js')) as { launch: () => Promise<Browser> };

/** 品牌色（docs/brand/README.md「配色」） */
const BRAND_COLORS = { terracotta: '#CA4D25', apricot: '#FFAB7D', ink: '#3C2923', paper: '#FAF0E8' } as const;

const readBrand = (name: string) => fs.readFileSync(path.join(BRAND, name), 'utf8');
/** 取 SVG 里第一条 path 的 d（标志的几种形态都只有一条主路径） */
function pathData(svg: string): string {
  const m = /<path[^>]*\sd="([^"]+)"/.exec(svg);
  if (!m) throw new Error('SVG 里没有 path');
  return m[1];
}

const MARK = pathData(readBrand('mark.svg'));
const MARK_32 = pathData(readBrand('mark-32.svg'));
const APP_ICON = readBrand('app-icon.svg');

const svgDoc = (viewBox: string, body: string, extra = '') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"${extra}>${body}</svg>\n`;

/** 浏览器标签页用的矢量图标：32 格像素网格版（16 / 32 像素都落在整像素上），按系统深浅色换陶橙 / 杏橙 */
const FAVICON_SVG = svgDoc('0 0 32 32',
  `<style>path{fill:${BRAND_COLORS.terracotta}}@media (prefers-color-scheme:dark){path{fill:${BRAND_COLORS.apricot}}}</style>`
  + `<path d="${MARK_32}"/>`, ' shape-rendering="crispEdges"');

/** iOS 主屏幕图标：app-icon 的圆角方块铺满整张、去掉圆角（iOS 自己裁圆角，透明角会被填成黑色） */
const APPLE_TOUCH_SVG = APP_ICON
  .replace(/viewBox="[^"]*"/, 'viewBox="4 4 120 120"')
  .replace(/ rx="[^"]*"/, '');

/**
 * 铺满陶橙底色、白色土丘居中缩小的方形版：PWA 的 maskable 图标与默认头像。
 * 土丘离画板中心最远的是两个底角（相对 128 画板中心 ±56, +43，距离 70.6）。
 * - maskable：安全区是居中、半径 40% 的圆（W3C Web App Manifest「icon masks」），缩放 0.72 后距中心 50.8 < 51.2；
 * - 默认头像：界面上裁成圆形（半径 50%），缩放 0.8 后距中心 56.5 < 64，小尺寸下土丘更大一些。
 */
const fullBleed = (scale: number) => svgDoc('0 0 128 128',
  `<rect width="128" height="128" fill="${BRAND_COLORS.terracotta}"/>`
  + `<path fill="#FFFFFF" transform="translate(64 64) scale(${scale}) translate(-64 -64)" d="${MARK}"/>`);
const MASKABLE_SVG = fullBleed(0.72);
const AVATAR_SVG = fullBleed(0.8);

/** 把多张 PNG 打成一个 .ico（ICONDIR + ICONDIRENTRY × n + PNG 数据） */
function packIco(images: { size: number; png: Buffer }[]): Buffer {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);                     // 1 = 图标
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, png }, i) => {
    const e = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, e);  // 宽、高（0 表示 256）
    head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt8(0, e + 2);                   // 调色板颜色数
    head.writeUInt8(0, e + 3);
    head.writeUInt16LE(1, e + 4);                // 色彩平面
    head.writeUInt16LE(32, e + 6);               // 每像素位数
    head.writeUInt32LE(png.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += png.length;
  });
  return Buffer.concat([head, ...images.map(i => i.png)]);
}

async function main() {
  const browser = await launch();
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR || '/tmp'), 'hare-brand-'));
  /** SVG 按给定的像素尺寸栅格化成 PNG（透明底，1 倍像素比：16 像素就是 16 个像素） */
  async function render(svg: string, width: number, height = width): Promise<Buffer> {
    const page = await browser.newPage({ width, height, scale: 1 });
    await page.s('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    const data = Buffer.from(svg).toString('base64');
    await page.goto(`data:text/html,<html><body style="margin:0"><img style="display:block;width:${width}px;height:${height}px" src="data:image/svg+xml;base64,${data}"></body></html>`, 300);
    const file = path.join(tmp, `${width}x${height}.png`);
    await page.shot(file);
    return fs.readFileSync(file);
  }
  const write = (dir: string, name: string, content: string | Buffer) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
    console.log('  ', path.relative(ROOT, path.join(dir, name)));
  };

  try {
    const ico = packIco([
      { size: 16, png: await render(readBrand('mark-16.svg'), 16) },
      { size: 32, png: await render(readBrand('mark-32.svg'), 32) },
      { size: 48, png: await render(readBrand('mark.svg'), 48) },
    ]);
    const favicon32 = await render(readBrand('mark-32.svg'), 32);
    const appleTouch = await render(APPLE_TOUCH_SVG, 180);
    const icon192 = await render(APP_ICON, 192);
    const icon512 = await render(APP_ICON, 512);

    // 应用（packages/server/frontend）：public/ 原样拷进 dist，src/assets/brand 由页面 import
    write(PUBLIC, 'favicon.svg', FAVICON_SVG);
    write(PUBLIC, 'favicon.ico', ico);
    write(PUBLIC, 'favicon-32.png', favicon32);
    write(PUBLIC, 'apple-touch-icon.png', appleTouch);
    write(PUBLIC, 'icon-192.png', icon192);
    write(PUBLIC, 'icon-512.png', icon512);
    write(PUBLIC, 'icon-maskable-512.png', await render(MASKABLE_SVG, 512));
    write(PUBLIC, 'default-avatar.png', await render(AVATAR_SVG, 256));
    for (const name of ['mark.svg', 'mark-dark.svg']) write(SRC_BRAND, name, readBrand(name));

    // 官网（website/）
    write(SITE, 'favicon.ico', ico);
    write(SITE_IMG, 'favicon.svg', FAVICON_SVG);
    write(SITE_IMG, 'favicon-32.png', favicon32);
    write(SITE_IMG, 'apple-touch-icon.png', appleTouch);
    write(SITE_IMG, 'icon-192.png', icon192);
    write(SITE_IMG, 'icon-512.png', icon512);
    write(SITE_IMG, 'logo.svg', readBrand('mark.svg'));
    write(SITE_IMG, 'logo-dark.svg', readBrand('mark-dark.svg'));
    write(SITE_IMG, 'og-image.png', await render(fs.readFileSync(path.join(SITE_IMG, 'og-image.svg'), 'utf8'), 1200, 630));
  } finally {
    await browser.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
