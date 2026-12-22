// packages/server/static-assets.js
// 前端静态资源：预压缩文件协商 + 缓存策略。
//
// 以前是一句 express.static：567KB 明文传输、`Cache-Control: public, max-age=0`，
// 手机在慢网络下每次打开都要重新验证、整包下载。这里不加任何 npm 依赖（运行 relay 的机器上不一定能装包）：
// - 压缩：构建时由 frontend/scripts/precompress.mjs 用 Node 自带 zlib 生成 .br / .gz，
//   请求时按 Accept-Encoding 挑一个存在的版本，把 req.url 指过去，仍交给 express.static
//   （serve-static → send）发送 —— HEAD、Range、ETag / If-None-Match、Last-Modified 全部沿用它的实现。
//   ETag 与 Range 都对应实际发送的压缩字节，不同编码的 ETag 自然不同，缓存不会串。
// - 缓存：/assets/ 下是带内容哈希的文件，一年 + immutable；其余（index.html、mobile.html、图标、
//   manifest）一律 no-cache —— 部署只是 rsync 一份新 dist，入口页必须每次都向服务器确认。

const path = require('node:path');
const fs = require('node:fs');
const express = require('express');

// 与 precompress.mjs 的 COMPRESSIBLE_EXTS 一致：只有这些后缀可能有预压缩版本，
// 也只有它们的响应需要 Vary: Accept-Encoding
const COMPRESSIBLE_EXTS = new Set(['.js', '.mjs', '.css', '.html', '.svg', '.json', '.webmanifest', '.txt', '.map']);
const IMMUTABLE = 'public, max-age=31536000, immutable';
const NO_CACHE = 'no-cache';

/**
 * 从 Accept-Encoding 里挑预压缩编码：br 优先于 gzip；q=0 表示明确不接受。
 * `*` 覆盖没有单独列出的编码。
 * @param {string|undefined} header
 * @returns {('br'|'gzip')[]} 按偏好排好的候选
 */
function acceptedEncodings(header) {
  if (!header) return [];
  const q = new Map();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    let weight = 1;
    for (const p of params) {
      const m = p.trim().match(/^q=([0-9.]+)$/);
      if (m) weight = Number(m[1]);
    }
    q.set(name, weight);
  }
  const weightOf = (enc) => (q.has(enc) ? q.get(enc) : (q.get('*') ?? 0));
  return ['br', 'gzip']
    .filter((enc) => weightOf(enc) > 0)
    .sort((a, b) => weightOf(b) - weightOf(a));   // 同权重保持 br 在前（sort 是稳定的）
}

const ENCODING_EXT = { br: '.br', gzip: '.gz' };

/** 与 send 发原文件时设的 Content-Type 完全一致（同一张 mime 表、同样的 charset 规则）。 */
function contentTypeOf(filePath) {
  const { mime } = express.static;
  const type = mime.lookup(filePath);
  const charset = mime.charsets.lookup(type);
  return type + (charset ? `; charset=${charset}` : '');
}

/** 请求路径 → dist 里的绝对路径；路径越界或解码失败返回 null（交给 express.static 按它的规则拒绝）。 */
function resolveInRoot(root, urlPath) {
  let decoded;
  try { decoded = decodeURIComponent(urlPath); } catch { return null; }
  if (decoded.includes('\0')) return null;
  const full = path.resolve(root, `.${decoded}`);
  return full.startsWith(root + path.sep) ? full : null;
}

/**
 * Dashboard 页面、静态资源与 /api 应答一律带的头（/preview 有自己的一套，见 site-preview-http.mts，不经这里）。
 *   - nosniff：资源只按声明的类型用，上传 / 读出来的文本不会被浏览器当脚本跑；
 *   - 只许同源嵌入（XFO 给老浏览器，frame-ancestors 给新的）：防点击劫持。Dashboard 自己嵌别人（飞书组件、外部页面）不受影响；
 *   - Referrer-Policy 用 strict-origin-when-cross-origin（现代浏览器的默认值，这里钉死给老浏览器）：
 *     跨源只带源、不带地址（地址里有 ?open=机器::会话）。不用 no-referrer：它会让同源 POST 的 Origin 变成 "null"，
 *     /api/feishu/connect、/api/feishu/embed 靠 Origin 认页面的源，会被拒。
 * 不给完整的 default-src CSP：直连终端要连 ws://<任意 tailnet 地址>:<随机端口>，飞书组件从它的 CDN 加载脚本与 iframe，
 * 能放行这些的策略挡不住什么，写窄了又会悄悄打坏功能。
 */
const PAGE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy': "frame-ancestors 'self'",
});

/** @param {import('node:http').ServerResponse} res */
function applyPageSecurityHeaders(res) {
  for (const [k, v] of Object.entries(PAGE_SECURITY_HEADERS)) res.setHeader(k, v);
}

/**
 * @param {string} distDir 前端构建产物目录
 * @returns {import('express').RequestHandler}
 */
function createStaticHandler(distDir) {
  const root = path.resolve(distDir);
  const serve = express.static(root, {
    cacheControl: false,
    setHeaders(res, filePath) {
      const rel = path.relative(root, filePath);
      res.setHeader('Cache-Control', rel.startsWith(`assets${path.sep}`) ? IMMUTABLE : NO_CACHE);
    },
  });

  return function staticAssets(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    // 跟随者本机出 /assets/* 时不经过 index.js 的全局中间件，头在这里也要带上
    applyPageSecurityHeaders(res);
    const ext = path.extname(req.path);
    if (!COMPRESSIBLE_EXTS.has(ext)) return serve(req, res, next);

    res.vary('Accept-Encoding');
    const full = resolveInRoot(root, req.path);
    const candidates = full ? acceptedEncodings(req.headers['accept-encoding']) : [];
    if (candidates.length === 0) return serve(req, res, next);

    // dist 是在线 rsync 替换的，不缓存「有没有 .br」，每次现查（资源本身被浏览器长缓存，请求不多）
    (async () => {
      for (const enc of candidates) {
        const variant = full + ENCODING_EXT[enc];
        let st;
        try { st = await fs.promises.stat(variant); } catch { continue; }
        if (!st.isFile()) continue;
        const originalUrl = req.url;
        const qs = originalUrl.indexOf('?');
        req.url = qs === -1
          ? originalUrl + ENCODING_EXT[enc]
          : originalUrl.slice(0, qs) + ENCODING_EXT[enc] + originalUrl.slice(qs);
        // send 只在 Content-Type 还没设时按后缀推断，先按原文件后缀设好，否则 .br 会被当成二进制
        res.setHeader('Content-Type', contentTypeOf(full));
        res.setHeader('Content-Encoding', enc);
        return serve(req, res, (err) => {
          // 没发出去（刚好被 rsync 删掉之类）：恢复原样再往下走，后面的路由不能带着 br 头回 index.html
          req.url = originalUrl;
          res.removeHeader('Content-Encoding');
          res.removeHeader('Content-Type');
          next(err);
        });
      }
      serve(req, res, next);
    })().catch(next);
  };
}

module.exports = { createStaticHandler, acceptedEncodings, applyPageSecurityHeaders, PAGE_SECURITY_HEADERS, IMMUTABLE, NO_CACHE };
