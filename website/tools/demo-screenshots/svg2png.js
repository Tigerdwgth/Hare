#!/usr/bin/env node
// svg2png.js <svg> <png> <宽> <高> [底色] —— 用无头 Chrome 把 SVG 栅格化（默认透明底）。分享图 og-image.png 就是这样导出的。
const fs = require('node:fs');
const { launch } = require('./cdp');
(async () => {
  const [svg, png, w, h, bg] = process.argv.slice(2);
  if (!svg || !png || !w || !h) { console.error('usage: node svg2png.js <svg> <png> <width> <height> [background]'); process.exit(1); }
  const b = await launch();
  const p = await b.newPage({ width: Number(w), height: Number(h), scale: 1 });
  await p.s('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
  const data = fs.readFileSync(svg).toString('base64');
  await p.goto(`data:text/html,<html><body style="margin:0;background:${encodeURIComponent(bg || 'transparent')}"><img style="display:block;width:${w}px;height:${h}px" src="data:image/svg+xml;base64,${data}"></body></html>`, 500);
  await p.shot(png);
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
