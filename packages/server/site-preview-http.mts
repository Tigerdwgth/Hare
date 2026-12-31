// packages/server/site-preview-http.mts
// 直接浏览 HTML 看板的 HTTP 细节（docs/project-docs.md 第 11 节），都是纯函数，不碰 relay 与开发机：
//   · 预览地址怎么拆（/preview/<凭据>/<路径>，路径逐段解码、拒绝 . / .. / 编码过的斜杠 / 空字节）；
//   · Range / If-Range / If-None-Match / If-Modified-Since 的判定；
//   · 每个预览响应（含出错页、304、预检）都带的那组隔离头；
//   · 出错页、markdown 链接的中转页。
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import type { Locale } from './i18n/catalog.mts';
import { t } from './i18n/preview.mts';

/**
 * 预览页的沙箱：页面即使被整页打开，也运行在不透明的源（origin = "null"）里 ——
 * 读不到 Dashboard 的 localStorage / Cookie，发往 Dashboard 的请求不带也拿不到登录票。
 * 给了脚本、表单、弹窗（弹出去的仍带同一套头，站外页面可以逃出沙箱正常显示）、下载；
 * 没给 allow-same-origin（给了就失去隔离）、allow-top-navigation（带不走 Dashboard）、allow-modals（不让页面弹 alert 卡住面板）。
 */
export const SANDBOX_FLAGS = 'allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads';

/** 预览响应一律带的头。CORS 给 *：不透明源里的 fetch / 模块脚本 / 字体都是跨源请求，凭据在路径里，不靠 Cookie。 */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': `sandbox ${SANDBOX_FLAGS}`,
  'X-Content-Type-Options': 'nosniff',
  // 凭据在地址里：页面去取 CDN 上的脚本、点站外链接时，Referer 不能把它带出去
  'Referrer-Policy': 'no-referrer',
  // 页面是不透明源，取同一前缀下的图片在浏览器看来是跨源的：same-origin / same-site 会把它们全挡掉
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), bluetooth=(), payment=(), display-capture=()',
  'X-Robots-Tag': 'noindex, nofollow',
};

export function applySecurityHeaders(res: ServerResponse) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
}

export type ParsedPreviewUrl =
  | { ok: true, token: string, rel: string, query: string, lastSegment: string }
  | { ok: false, redirect?: string };

/**
 * 拆 `/<凭据>/<路径>?查询`（express 挂在 /preview 下，req.url 已经去掉了这个前缀，且没有解码）。
 * rel 是解码后、用 / 分隔的相对路径；以 / 结尾表示目录。
 * 只有凭据没有斜杠时让浏览器补一个（否则页面里的相对引用按 /preview/ 去解）。
 */
export function parsePreviewUrl(rawUrl: string): ParsedPreviewUrl {
  const q = rawUrl.indexOf('?');
  const pathname = q === -1 ? rawUrl : rawUrl.slice(0, q);
  const query = q === -1 ? '' : rawUrl.slice(q);
  const m = /^\/([A-Za-z0-9_.-]+)(\/.*)?$/.exec(pathname);
  if (!m) return { ok: false };
  const token = m[1];
  if (m[2] === undefined) return { ok: false, redirect: `./${token}/${query}` };
  const rawParts = m[2].slice(1).split('/');
  const parts: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const raw = rawParts[i];
    const last = i === rawParts.length - 1;
    if (!raw && !last) return { ok: false };   // `a//b`
    let part: string;
    try { part = decodeURIComponent(raw); } catch { return { ok: false }; }
    // 解码之后再判：`%2e%2e`、`%2F`、`%5C`、`%00` 这类编码绕过在这里现形
    if (part === '.' || part === '..' || /[/\\\0]/.test(part)) return { ok: false };
    parts.push(part);
  }
  return { ok: true, token, rel: parts.join('/'), query, lastSegment: rawParts[rawParts.length - 1] };
}

/** rel（未编码）→ 地址里的路径（逐段编码）。 */
export function encodeRelPath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}

export type RangeSpec = { start: number, end?: number } | { suffix: number };

/**
 * 只认单段的 `bytes=a-b` / `bytes=a-` / `bytes=-n`；多段、格式不对的一律当没有（RFC 9110 14.2：服务端可以忽略 Range），回整份。
 * 数字后面的空白和数字写在同一个可选组里：分开写的话，一长串空白有很多种拆法，十几 KB 的头要试一百多毫秒。
 */
export function parseRange(header: string | undefined): RangeSpec | null {
  if (!header) return null;
  const m = /^\s*bytes\s*=\s*(?:(\d+)\s*)?-\s*(?:(\d+)\s*)?$/i.exec(header);
  if (!m || (!m[1] && !m[2])) return null;
  if (!m[1]) return { suffix: Number(m[2]) };
  const start = Number(m[1]);
  if (!m[2]) return { start };
  const end = Number(m[2]);
  return end < start ? null : { start, end };
}

/** Range 落到这个文件上的实际区间；不可满足（起点越过文件尾、空文件）返回 null，调用方回 416。 */
export function resolveRange(spec: RangeSpec, size: number): { start: number, end: number } | null {
  if ('suffix' in spec) {
    if (spec.suffix === 0 || size === 0) return null;
    return { start: Math.max(0, size - spec.suffix), end: size - 1 };
  }
  if (spec.start >= size) return null;
  return { start: spec.start, end: Math.min(spec.end ?? size - 1, size - 1) };
}

/** If-None-Match 里列的 etag（去掉 W/：304 的判定用弱比较）；`*` 原样保留。 */
export function parseEtagList(header: string | undefined): string[] {
  if (!header) return [];
  return header.split(',').map((s) => s.trim().replace(/^W\//, '')).filter(Boolean);
}

/** 秒级的 HTTP 日期比较：Last-Modified 只精确到秒。 */
const toSecond = (ms: number) => Math.floor(ms / 1000);

/** 条件请求：浏览器手里那份是不是还新（是就回 304）。If-None-Match 优先，有它时不看 If-Modified-Since。 */
export function isNotModified(headers: IncomingHttpHeaders, etag: string, mtime: number | undefined): boolean {
  const inm = parseEtagList(headers['if-none-match']);
  if (inm.length) return inm.includes('*') || inm.includes(etag);
  const ims = headers['if-modified-since'];
  if (!ims || mtime === undefined) return false;
  const t = Date.parse(ims);
  return Number.isFinite(t) && toSecond(mtime) <= toSecond(t);
}

/** If-Range：没有它，或它与当前版本一致（强比较 etag，或日期正好等于 Last-Modified）时才按 Range 回部分内容。 */
export function rangeStillValid(headers: IncomingHttpHeaders, etag: string, mtime: number | undefined): boolean {
  const ifRange = headers['if-range'];
  if (!ifRange) return true;
  const v = String(ifRange).trim();
  if (v.startsWith('"') || v.startsWith('W/')) return v === etag;
  const t = Date.parse(v);
  return mtime !== undefined && Number.isFinite(t) && toSecond(t) === toSecond(mtime);
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

const PAGE_STYLE = 'body{font:15px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:2.5rem auto;max-width:36rem;padding:0 1rem;'
  + 'color:#222;background:#fff}h1{font-size:1.1rem}p{color:#555}code{background:#f2f2f2;padding:0 .3em;border-radius:3px}'
  + '@media (prefers-color-scheme:dark){body{color:#ddd;background:#1b1b1f}p{color:#aaa}code{background:#2a2a30}}';

function page(locale: Locale, title: string, body: string, script = '') {
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><style>${PAGE_STYLE}</style></head>`
    + `<body>${body}${script}</body></html>`;
}

/**
 * 出错页：在面板的 iframe 里、整页打开时都读得懂。响应已经发出一半时只能断开连接。
 * 出错页同样带隔离头（applySecurityHeaders 在进处理函数时就设好了），也不缓存。
 */
export function sendErrorPage(res: ServerResponse, locale: Locale, status: number, title: string, detail = '') {
  if (res.headersSent) { res.destroy(); return; }
  const html = page(locale, title, `<h1>${escapeHtml(title)}</h1>${detail ? `<p>${escapeHtml(detail)}</p>` : ''}`);
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Length', Buffer.byteLength(html));
  res.end(res.req?.method === 'HEAD' ? undefined : html);
}

/** 中转页发给面板的消息里的 source 字段：面板只认这个 iframe 发来的、带这个标记的消息。 */
export const FRAME_MESSAGE_SOURCE = 'hare-site-preview';

/**
 * 页面里指向项目里 markdown 的链接被点开（浏览器把它当页面导航）时给的中转页：
 * 在面板的 iframe 里，它请父页面用 markdown 渲染器打开这一篇（父页面只认这个 iframe 发来的消息，路径限定在项目根里）；
 * 整页打开时没有父页面，就给一个「看原文」的链接（加 ?raw 拿到纯文本）。
 */
export function markdownStub(rel: string, locale: Locale): string {
  const name = rel.split('/').pop() || rel;
  const msg = JSON.stringify({ source: FRAME_MESSAGE_SOURCE, type: 'open-doc', path: rel }).replace(/</g, '\\u003c');
  const script = `<script>(function(){var m=${msg};m.hash=location.hash.slice(1);`
    + 'if(window.parent!==window)window.parent.postMessage(m,"*");})();</script>';
  const text = t(locale, 'markdown', { path: `<code>${escapeHtml(rel)}</code>`, link: `<a href="?raw=1">${t(locale, 'markdown.raw')}</a>` });
  return page(locale, name, `<h1>${escapeHtml(name)}</h1><p>${text}</p>`, script);
}
